import type { PromptJob } from "./jobs.js";
import type { FeedbackItem } from "./questions.js";

/** Feedback older than this when it reaches Railway is backlog: it waits until the Mac has room. */
export const BACKLOG_AFTER_MS = 24 * 60 * 60_000;
/** Backlog jobs start only while fewer steps than this are queued for the Mac (Slack reports don't wait). */
export const MAX_QUEUED_FOR_BACKLOG = 4;

const FINISHED = new Set(["closed", "pr_closed", "stopped", "failed"]);

export const isActive = (job: PromptJob): boolean => !FINISHED.has(job.state);

/** The job key base for one form field. */
export const fieldKey = (item: Pick<FeedbackItem, "formId" | "fieldId">): string => `fb-${item.formId}-${item.fieldId}`;

/**
 * The active job already working on this item's form field: a feedback job on it, or any job whose understand-issue
 * named it. One field is never worked twice at the same time.
 */
export function jobForField(item: FeedbackItem, jobs: PromptJob[]): PromptJob | undefined {
  const active = jobs.filter(isActive);
  return (
    active.find((j) => j.feedback?.items.some((i) => i.formId === item.formId && i.fieldId === item.fieldId)) ??
    active.find((j) => j.understanding?.fields?.some((f) => f.formKey === item.formKey && f.fieldKey === item.fieldKey))
  );
}

export interface FeedbackPlan {
  /** Items to add to a job that's already on the field. */
  joins: { key: string; items: FeedbackItem[] }[];
  /** New jobs, one per form field. */
  creates: { items: FeedbackItem[]; priority: "new" | "backlog" }[];
}

/** Sorts new feedback into existing jobs or new per-field jobs; items already in a job are skipped. */
export function planFeedback(items: FeedbackItem[], jobs: PromptJob[], now: number): FeedbackPlan {
  const known = new Set(jobs.flatMap((j) => j.feedback?.items.map((i) => i.id) ?? []));
  const joins = new Map<string, FeedbackItem[]>();
  const creates = new Map<string, FeedbackItem[]>();
  for (const item of items) {
    if (known.has(item.id)) continue;
    known.add(item.id);
    const job = jobForField(item, jobs);
    const bucket = job ? joins : creates;
    const key = job ? job.key : fieldKey(item);
    bucket.set(key, [...(bucket.get(key) ?? []), item]);
  }
  return {
    joins: [...joins].map(([key, list]) => ({ key, items: list })),
    creates: [...creates.values()].map((list) => ({
      items: list,
      priority: list.some((i) => now - Date.parse(i.createdAt) < BACKLOG_AFTER_MS) ? "new" : "backlog",
    })),
  };
}

/**
 * The next waiting feedback job to start, or none while the Mac is busy: new feedback first (oldest first), then the
 * backlog with the most feedback first.
 */
export function nextFeedbackJob(jobs: PromptJob[]): PromptJob | undefined {
  const queued = jobs.filter((j) => j.state.startsWith("queued_")).length;
  if (queued >= MAX_QUEUED_FOR_BACKLOG) return undefined;
  const oldest = (j: PromptJob) => Math.min(...(j.feedback?.items ?? []).map((i) => Date.parse(i.createdAt)));
  return jobs
    .filter((j) => j.state === "backlog")
    .sort((a, b) => {
      const pa = a.feedback?.priority === "new" ? 0 : 1;
      const pb = b.feedback?.priority === "new" ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (pa === 0) return oldest(a) - oldest(b);
      return (b.feedback?.items.length ?? 0) - (a.feedback?.items.length ?? 0) || oldest(a) - oldest(b);
    })[0];
}
