import type { Ehr } from "./jobs.js";

/** What the Mac worker sends back after running understand-issue. */
export interface Understanding {
  /** Short topic for the opening line, e.g. "A1255 Transportation answers". */
  topic: string;
  /** What's asked, what Lime does today, what needs to be done. For Felipe, never posted to the channel. */
  summary: string;
  /** Questions for the reporter before a fix; empty when none are needed. At most 5. */
  questions: Question[];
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

/**
 * The thread message in Felipe's question format: a topic line tagging the reporter, questions numbered 1 to n
 * with a), b), c) options and the suggestion marked, an FYI line, then "Thanks!". Plain text, no code block.
 */
export function renderQuestions(u: Understanding, opts: { reporterId?: string; ehr?: Ehr }): string {
  const tag = opts.reporterId ? `<@${opts.reporterId}> ` : "";
  const lines = [`${tag}on the ${u.topic}:`, ""];
  u.questions.slice(0, MAX_QUESTIONS).forEach((q, i) => {
    lines.push(`${i + 1}. ${q.text.trim()}`);
    q.options.forEach((o, j) => {
      const reason = o.reason?.trim().replace(/^\p{Lu}(?!\p{Lu})/u, (c) => c.toLowerCase());
      const mark = o.suggested ? ` ← my suggestion${reason ? `, because ${reason}` : ""}` : "";
      lines.push(`${LETTERS[j]}) ${o.text.trim()}${mark}`);
    });
    lines.push("");
  });
  const fyi = opts.ehr ? FYI_BY_EHR[opts.ehr] : undefined;
  if (fyi) lines.push(`FYI <@${fyi}>`, "");
  lines.push("Thanks!");
  return lines.join("\n");
}

/** JSON schema the worker asks the model for (structured output). */
export const UNDERSTANDING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["topic", "summary", "questions"],
  properties: {
    topic: { type: "string", description: 'Short topic, e.g. "A1255 Transportation answers"' },
    summary: { type: "string", description: "What is asked, what Lime does today, what needs to be done. Short." },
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
  },
} as const;

/** The DM message that hands a step to the Mac worker; the worker answers in its thread with RESULT_FILE. */
export const JOB_EVENT = "parcerito_autopilot_job";
export const RESULT_FILE = "autopilot-result.json";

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
  /** The open PR and its worktree (greptile step). */
  prUrl?: string;
  worktree?: string;
  greptileScore?: number;
  /** Who left the unresolved review feedback (review step). */
  reviewers?: string;
}

export interface FixOutcome {
  /**
   * pr_opened: all green, PR open and Greptile asked. ready_no_pr: all green in a dry run, nothing pushed.
   * not_reproduced / check_failed / blocked: stopped, `summary` says why.
   */
  outcome: "pr_opened" | "ready_no_pr" | "not_reproduced" | "check_failed" | "blocked";
  summary: string;
  /** Eval proof: x of 5 → y of 5 per visit and role, Needs review / Other fields / Filled fields lines. */
  evidence: string;
  prUrl?: string;
  branch?: string;
  worktree?: string;
}

export interface GreptileOutcome {
  /** pushed: comments handled, pushed and Greptile asked again. blocked: needs Felipe, `summary` says why. */
  outcome: "pushed" | "blocked";
  summary: string;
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
  required: ["outcome", "summary", "evidence"],
  properties: {
    outcome: { type: "string", enum: ["pr_opened", "ready_no_pr", "not_reproduced", "check_failed", "blocked"] },
    summary: { type: "string" },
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
  properties: { outcome: { type: "string", enum: ["pushed", "blocked"] }, summary: { type: "string" } },
} as const;

/** Greptile's score from its summary comment ("Confidence Score: 4/5"), or undefined. */
export function greptileScore(body: string): number | undefined {
  const match = body.match(/Confidence Score:\s*(\d)\s*\/\s*5/i);
  return match ? Number(match[1]) : undefined;
}
