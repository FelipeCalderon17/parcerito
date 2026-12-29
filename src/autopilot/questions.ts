import type { Ehr } from "./jobs.js";

/** What the Mac worker sends back after running understand-issue. */
export interface Understanding {
  /** Short topic for the opening line, e.g. "A1255 Transportation answers". */
  topic: string;
  /** What's asked, what Lime does today, what needs to be done. For Felipe, never posted to the channel. */
  summary: string;
  /** The summary in at most 6 short lines, for the board. */
  brief?: string;
  /** Questions for the reporter before a fix; empty when none are needed. At most 5. */
  questions: Question[];
  /** The form fields the issue is about (form.key + field.key), so field feedback on them joins this job. */
  fields?: { formKey: string; fieldKey: string }[];
  /** Set when the issue isn't real on prod or main already fixes it: no fix runs. */
  stop?: { kind: StopKind; why: string; fixedBy?: string };
}

export interface Question {
  /** Context and question in one paragraph. */
  text: string;
  options: { text: string; suggested?: boolean; reason?: string }[];
}

export const MAX_QUESTIONS = 5;
const LETTERS = "abcdefgh";

/** Slack IDs of who gets an FYI on the questions, by EHR (Felipe's rule: Axxess → Megan, Netsmart → Abi, Kantime → Midge). */
export const FYI_BY_EHR: Partial<Record<Ehr, string>> = {
  axxess: "U0BPDCRQGMA",
  netsmart: "U0AGD7E7NKD",
  kantime: "U0B01BNADQV",
};

/** Who answers questions about form review feedback, by EHR (Felipe's rule). WellSky is skipped for now. */
export const OWNERS_BY_EHR: Partial<Record<Ehr, string[]>> = {
  axxess: ["U0BPDCRQGMA"], // Megan
  netsmart: ["U0AGD7E7NKD", "U0AC8JW9HQ9"], // Abi, Collins
  kantime: ["U0B01BNADQV"], // Midge
};

/** One form review feedback (field_feedback, source form_review): ids and names only, never its text or values. */
export interface FeedbackItem {
  id: string;
  createdAt: string;
  /** reject | missing_value | comment */
  action: string;
  ehr: Ehr;
  formId: string;
  formKey: string;
  formName: string;
  fieldId: string;
  fieldKey: string;
  fieldLabel: string;
  taskId: string;
  caseId?: string;
  orgId?: string;
}

/** The chart in the Lime web app, on the task's tab. */
export function chartUrl(item: Pick<FeedbackItem, "taskId" | "caseId" | "orgId">): string | undefined {
  if (!item.caseId) return undefined;
  const params = new URLSearchParams({ tab: "tasks", taskId: item.taskId, ...(item.orgId ? { orgId: item.orgId } : {}) });
  return `https://app.getlimeai.com/cases/${item.caseId}?${params}`;
}

/** "3 reviewers gave feedback on <field> in <form> (chart 1, chart 2)", for the channel message's opening line. */
export function feedbackHeadline(items: FeedbackItem[]): string {
  const first = items[0]!;
  const charts = [...new Set(items.map((i) => chartUrl(i)).filter((u): u is string => Boolean(u)))].slice(0, 5);
  const links = charts.map((url, i) => `<${url}|chart ${i + 1}>`).join(", ");
  const n = items.length;
  return `${n === 1 ? "A reviewer" : `${n} reviewers`} gave feedback on *${first.fieldLabel || first.fieldKey}* in *${first.formName}*${links ? ` (${links})` : ""}`;
}

/** The owners' tags for an EHR: `<@U1> <@U2> `. */
export function ownerTags(ehr: Ehr | undefined): string {
  return (ehr ? (OWNERS_BY_EHR[ehr] ?? []) : []).map((id) => `<@${id}> `).join("");
}

/**
 * The thread message in Felipe's question format: a topic line tagging the reporter, questions numbered 1 to n
 * with a), b), c) options and the suggestion marked, an FYI line, then "Thanks!". Plain text, no code block.
 */
export function renderQuestions(
  u: Understanding,
  opts: { reporterId?: string; ehr?: Ehr; feedback?: FeedbackItem[] },
): string {
  const tag = opts.reporterId ? `<@${opts.reporterId}> ` : "";
  // Feedback questions open a new channel message: tag the EHR's owners and say what the feedback was on.
  const lines = opts.feedback?.length
    ? [`${ownerTags(opts.ehr)}${feedbackHeadline(opts.feedback)}. A few questions before I fix it:`, ""]
    : [`${tag}on the ${u.topic}:`, ""];
  u.questions.slice(0, MAX_QUESTIONS).forEach((q, i) => {
    lines.push(`${i + 1}. ${q.text.trim()}`);
    q.options.forEach((o, j) => {
      const reason = o.reason?.trim().replace(/^\p{Lu}(?!\p{Lu})/u, (c) => c.toLowerCase());
      const mark = o.suggested ? ` ← my suggestion${reason ? `, because ${reason}` : ""}` : "";
      lines.push(`${LETTERS[j]}) ${o.text.trim()}${mark}`);
    });
    lines.push("");
  });
  const fyi = opts.ehr && !opts.feedback?.length ? FYI_BY_EHR[opts.ehr] : undefined;
  if (fyi) lines.push(`FYI <@${fyi}>`, "");
  lines.push("Thanks!");
  return lines.join("\n");
}

/** JSON schema the worker asks the model for (structured output). */
export const UNDERSTANDING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["topic", "summary", "brief", "questions"],
  properties: {
    topic: { type: "string", description: 'Short topic, e.g. "A1255 Transportation answers"' },
    summary: { type: "string", description: "What is asked, what Lime does today, what needs to be done. Short." },
    brief: { type: "string", description: "The summary in at most 6 short lines, plain words, for the board." },
    stop: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "why"],
      description: "Only when the issue isn't real on prod, or main or another PR already fixes it.",
      properties: {
        kind: { type: "string", enum: ["already_fixed", "duplicate", "ai_right", "other"] },
        why: { type: "string", description: "One short sentence, at most 15 words." },
        fixedBy: { type: "string", description: 'already_fixed / duplicate: e.g. "ENG-4330 (PR #1744, merged Dec 10)"' },
      },
    },
    questions: {
      type: "array",
      maxItems: MAX_QUESTIONS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "options"],
        properties: {
          text: { type: "string" },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["text"],
              properties: { text: { type: "string" }, suggested: { type: "boolean" }, reason: { type: "string" } },
            },
          },
        },
      },
    },
    fields: {
      type: "array",
      description: "The form fields the issue is about: form.key (e.g. axxess_soc_rn) and field.key, as in prod.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["formKey", "fieldKey"],
        properties: { formKey: { type: "string" }, fieldKey: { type: "string" } },
      },
    },
  },
} as const;

/** The DM message that hands a step to the Mac worker; the worker answers in its thread with RESULT_FILE. */
export const JOB_EVENT = "parcerito_autopilot_job";
export const RESULT_FILE = "autopilot-result.json";
/** The fix step's context, as a file in the request's thread: Slack drops message metadata that is too large. */
export const CONTEXT_FILE = "autopilot-context.txt";
/** The DM message the Mac worker posts with new form review feedback (FEEDBACK_FILE in it); Railway turns it into jobs. */
export const FEEDBACK_EVENT = "parcerito_feedback_batch";
export const FEEDBACK_FILE = "feedback-batch.json";

export type Step = "understand" | "fix" | "greptile" | "review";
/** Worker requests: the job steps plus "cleanup", which deletes a finished job's local prod data and has no result. */
export type WorkerStep = Step | "cleanup";

export interface JobRequest {
  key: string;
  step: WorkerStep;
  /** "dry-run" never commits, pushes or opens a PR (understand-issue always runs this way). Missing means dry-run. */
  mode?: "dry-run" | "live";
  channel: string;
  channelName: string;
  rootTs: string;
  linear?: string;
  /** Linear's branch name for the issue (fix and greptile steps). */
  branch?: string;
  /** What understand-issue found, the questions posted and the reporter's answers (fix step). */
  context?: string;
  /** The context is in CONTEXT_FILE in the request's thread, not in the metadata. */
  contextInThread?: boolean;
  /** The open PR and its worktree (greptile step). */
  prUrl?: string;
  worktree?: string;
  greptileScore?: number;
  /** Who left the unresolved review feedback (review step). */
  reviewers?: string;
  /** Review step for a PR that conflicts with main: merge main in and resolve, nothing else. */
  conflict?: boolean;
  /** field_feedback ids when the job comes from form review feedback: the worker reads their text from prod. */
  feedbackIds?: string[];
}

/**
 * Why a fix stopped. already_fixed: main already fixes it. duplicate: another issue or PR covers it. ai_right: the AI's
 * answer was right or the AI wasn't involved. needs_answer: waiting on a clinical or agency ruling. other: anything else
 * (evals failed, conflicts with another PR, a failure a prompt can't fix).
 */
export const STOP_KINDS = ["already_fixed", "duplicate", "ai_right", "needs_answer", "other"] as const;
export type StopKind = (typeof STOP_KINDS)[number];

export interface FixOutcome {
  /**
   * pr_opened: all green, PR open and Greptile asked. ready_no_pr: all green in a dry run, nothing pushed.
   * not_reproduced / check_failed / blocked: stopped, `summary` says why.
   */
  outcome: "pr_opened" | "ready_no_pr" | "not_reproduced" | "check_failed" | "blocked";
  summary: string;
  /** The summary in at most 6 short lines, for the board. */
  brief?: string;
  /** When it stopped: why, in one short sentence. */
  why?: string;
  /** When it stopped: what kind of stop, so the board can sort it (see STOP_KINDS). */
  stopKind?: StopKind;
  /** already_fixed / duplicate: the issue and PR that fix it, and when it merged, e.g. "ENG-4330 (PR #1744, Dec 10)". */
  fixedBy?: string;
  /** Eval proof: x of 5 → y of 5 per visit and role, Needs review / Other fields / Filled fields lines. */
  evidence: string;
  prUrl?: string;
  branch?: string;
  worktree?: string;
}

export interface GreptileOutcome {
  /**
   * pushed: comments handled, pushed and Greptile asked again. blocked: needs Felipe, `summary` says why.
   * skipped (review step): nothing left to answer, nothing pushed.
   */
  outcome: "pushed" | "blocked" | "skipped";
  summary: string;
  /** When blocked: why, in one short sentence. */
  why?: string;
}

export type JobResult =
  | { ok: true; step?: "understand"; understanding: Understanding }
  | { ok: true; step: "fix"; fix: FixOutcome }
  | { ok: true; step: "greptile"; greptile: GreptileOutcome }
  | { ok: true; step: "review"; review: GreptileOutcome }
  | { ok: false; error: string };

export const FIX_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "summary", "brief", "evidence"],
  properties: {
    outcome: { type: "string", enum: ["pr_opened", "ready_no_pr", "not_reproduced", "check_failed", "blocked"] },
    summary: { type: "string" },
    brief: { type: "string", description: "The summary in at most 6 short lines, plain words, for the board." },
    why: { type: "string", description: "Only when it stopped: why, in one short sentence (at most 15 words)." },
    stopKind: { type: "string", enum: [...STOP_KINDS] },
    fixedBy: { type: "string" },
    evidence: { type: "string" },
    prUrl: { type: "string" },
    branch: { type: "string" },
    worktree: { type: "string" },
  },
} as const;

export const GREPTILE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "summary"],
  properties: {
    outcome: { type: "string", enum: ["pushed", "blocked", "skipped"] },
    summary: { type: "string" },
    why: { type: "string", description: "Only when blocked: why, in one short sentence (at most 15 words)." },
  },
} as const;

/** Greptile's score from its summary comment ("Confidence Score: 4/5"), or undefined. */
export function greptileScore(body: string): number | undefined {
  const match = body.match(/Confidence Score:\s*(\d)\s*\/\s*5/i);
  return match ? Number(match[1]) : undefined;
}
