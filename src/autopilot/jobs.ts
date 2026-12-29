import fs from "node:fs";
import path from "node:path";
import type { FeedbackItem, StopKind, Understanding } from "./questions.js";

export type Ehr = "axxess" | "netsmart" | "kantime" | "wellsky";

/**
 * Where a job stands: picked_up → linked → queued_understand (the Mac worker runs understand-issue) →
 * awaiting_approval (Felipe reviews the questions) → questions_posted → ready_to_fix, or straight to ready_to_fix
 * when there are no questions. Then queued_fix (the Mac worker runs prod-issue-debug and opens the PR) → pr_open ⇄
 * queued_greptile (fixing Greptile's comments) → ready_for_review at 5/5 → merged → closed once the merge is live in
 * prod (the reporter is told in the thread and the Linear issue goes to Done), or pr_closed when closed unmerged.
 */
export type JobState =
  | "backlog"
  | "picked_up"
  | "linked"
  | "queued_understand"
  | "awaiting_approval"
  | "questions_posted"
  | "questions_previewed"
  | "answered"
  | "ready_to_fix"
  | "queued_fix"
  | "fix_previewed"
  | "fix_blocked"
  | "pr_open"
  | "queued_greptile"
  | "greptile_blocked"
  | "queued_review"
  | "review_blocked"
  | "ready_for_review"
  | "merged"
  | "pr_closed"
  | "closed"
  | "stopped"
  | "failed";

export interface PromptJob {
  /** `<channel>-<root ts>`, one job per Slack thread; `fb-<form id>-<field id>[-n]` for form review feedback. */
  key: string;
  channel: string;
  channelName: string;
  rootTs: string;
  permalink: string;
  /** The service-team member who reported it; questions and the closing message tag them. */
  reporterId?: string;
  ehr?: Ehr;
  title: string;
  /** The classifier's one-line reason. */
  reason: string;
  mode: "dry-run" | "live";
  state: JobState;
  linear?: { identifier: string; url: string; action: "created" | "moved" | "linked" };
  error?: string;
  /** The DM message that queued the current step for the Mac worker. */
  requestTs?: string;
  /** When the Mac worker claimed the queued step (its ⚙️ on the request); unset while it's still in line. */
  startedAt?: string;
  understanding?: Understanding;
  /** The DM message with the question draft Felipe approves. */
  approvalTs?: string;
  /** The latest DM notice that takes a reply (retry / stop). */
  noticeTs?: string;
  /** The questions as posted (Felipe's edit when he pasted one). */
  questionsText?: string;
  questionsTs?: string;
  questionsPostedAt?: string;
  remindedAt?: string;
  escalatedAt?: string;
  answers?: { user: string; ts: string; text: string }[];
  /** Linear's branch name for the issue. */
  branch?: string;
  fix?: {
    summary: string;
    brief?: string;
    evidence: string;
    worktree?: string;
    stopKind?: StopKind;
    fixedBy?: string;
    /** The "should already be fixed" message in the reporter's thread. */
    toldFixedTs?: string;
  };
  /** Why it's blocked or failed, in one short sentence, for the board's card. */
  blocked?: string;
  /** Ready to fix, but the open-PR cap is full: the fix starts when a PR merges or closes. */
  waitingForPrSlot?: boolean;
  pr?: {
    url: string;
    number: number;
    repo: string;
    mergeSha?: string;
    mergedAt?: string;
    checkedAt?: string;
    /** Set once Felipe was told the deploy failed or can't be seen, so he's told once. */
    deployWarnedAt?: string;
    /** When the bot last asked GitHub to update the branch with main (auto-merge). */
    branchUpdatedAt?: string;
    /** Set once Felipe was told why an approved PR can't be merged, so he's told once per reason. */
    mergeWarned?: string;
    /** The head commit a conflict round was queued for, so one conflict gets one round. */
    conflictHead?: string;
    /** A push (review round, conflict fix) dismissed the approval: the board shows it under "Needs re-review". */
    needsReapproval?: boolean;
  };
  /** Reviewer feedback rounds: feedback newer than handledAt queues a /pr-code-review round on the Mac. */
  review?: { rounds: number; handledAt?: string; polledAt?: string; resumeState?: JobState };
  greptile?: { rounds: number; requestedAt: string; score?: number; scoredAt?: string; polledAt?: string };
  /**
   * Form review feedback this job covers, one form field per job. A feedback job has no thread until its questions
   * (or the closing message) open one in the feedback channel; `priority` says whether it came in new or from the
   * Nov 30 backlog, which only starts when the Mac has room.
   */
  feedback?: { items: FeedbackItem[]; priority: "new" | "backlog" };
  createdAt: string;
  updatedAt: string;
  log: { at: string; event: string }[];
}

/** One JSON file per job under `<DATA_DIR>/prompt-jobs`, so a restart picks up where it left off. */
export class JobStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "prompt-jobs");
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private file(key: string): string {
    return path.join(this.dir, `${key.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);
  }

  get(key: string): PromptJob | undefined {
    const file = this.file(key);
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as PromptJob) : undefined;
  }

  list(): PromptJob[] {
    return fs
      .readdirSync(this.dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as PromptJob);
  }

  save(job: PromptJob, event?: string): PromptJob {
    const now = new Date().toISOString();
    job.updatedAt = now;
    if (event) job.log.push({ at: now, event });
    fs.writeFileSync(this.file(job.key), JSON.stringify(job, null, 2));
    return job;
  }

  delete(key: string): void {
    fs.rmSync(this.file(key), { force: true });
  }
}

/** The EHR named in a channel like `absolute-hhh-netsmart-chat`. */
export function ehrFromChannel(channelName: string): Ehr | undefined {
  return channelName.match(/axxess|netsmart|kantime|wellsky/i)?.[0].toLowerCase() as Ehr | undefined;
}

/** `https://x.slack.com/archives/C123/p1797338865552309?thread_ts=1797338000.000100` → channel + thread root. */
export function parsePermalink(link: string): { channel: string; rootTs: string; messageTs: string } | undefined {
  const match = link.match(/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?[^\s>|]*?thread_ts=(\d{10}\.\d{6}))?/);
  if (!match) return undefined;
  const messageTs = `${match[2]}.${match[3]}`;
  return { channel: match[1]!, rootTs: match[4] ?? messageTs, messageTs };
}

/**
 * "autopilot today" → midnight today in `timeZone`; "autopilot since 2026-12-14" → that midnight. Else undefined.
 */
export function autopilotSince(text: string, timeZone: string, now = new Date()): Date | undefined {
  const match = text.trim().match(/^autopilot\s+(today|hoy|since\s+(\d{4}-\d{2}-\d{2}))\s*$/i);
  if (!match) return undefined;
  const day = match[2] ?? now.toLocaleDateString("en-CA", { timeZone });
  // The zone's UTC offset that day, e.g. "GMT-05:00".
  const noon = new Date(`${day}T12:00:00Z`);
  const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(noon)
    .find((p) => p.type === "timeZoneName")!
    .value.replace("GMT", "");
  return new Date(`${day}T00:00:00${offset || "Z"}`);
}

/** The card's short reason when a fix run stops without its own `why`. */
export const STOPPED_WHY: Record<string, string> = {
  not_reproduced: "Couldn't reproduce it: the AI's answers weren't the problem.",
  check_failed: "The prompt change didn't pass the evals.",
  blocked: "Needs a ruling or your call before it can go on.",
};

/** Why a job is blocked or failed, in one short sentence; older jobs fall back on their last log line. */
export function blockedReason(job: PromptJob): string | undefined {
  if (!["fix_blocked", "greptile_blocked", "review_blocked", "failed"].includes(job.state)) return undefined;
  if (job.blocked) return job.blocked;
  if (job.state === "failed") return job.error ? firstSentence(job.error) : undefined;
  const stopped = job.log.at(-1)?.event.match(/^fix stopped: (\w+)/)?.[1];
  return stopped ? STOPPED_WHY[stopped] : undefined;
}

/** The first sentence of a write-up (without a leading "Blocked:"), at most 160 characters. */
export function firstSentence(text: string): string {
  const line = text.split("\n")[0]!.trim().replace(/^blocked:\s*/i, "");
  const sentence = line.match(/^.{1,160}?[.!?](\s|$)/)?.[0]?.trim() ?? line;
  return sentence.length > 160 ? `${sentence.slice(0, 157)}…` : sentence;
}
