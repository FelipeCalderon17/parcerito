import path from "node:path";
import { z } from "zod";

const list = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

const schema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-"),
  SLACK_APP_TOKEN: z.string().startsWith("xapp-"),
  // Only these Slack user IDs can talk to the bot. It runs on your personal subscriptions.
  ALLOWED_SLACK_USER_IDS: list.refine((ids) => ids.length > 0, "Set at least one Slack user ID"),

  // Repos the bot may work on, e.g. "acme/api,acme/web".
  GITHUB_REPOS: list.refine((repos) => repos.length > 0, "Set at least one owner/repo"),
  GH_TOKEN: z.string().min(1),
  GIT_AUTHOR_NAME: z.string().default("parcerito"),
  GIT_AUTHOR_EMAIL: z.string().default("parcerito@users.noreply.github.com"),

  CLAUDE_MODEL: z.string().default("claude-opus-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  CODEX_MODEL: z.string().default("gpt-6.1-sol"),
  CODEX_EFFORT: z
    .enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
    .default("medium"),
  // The container is the sandbox, so Codex gets full access inside it by default.
  CODEX_SANDBOX: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .default("danger-full-access"),

  LINEAR_API_KEY: z.string().optional(),
  SENTRY_ACCESS_TOKEN: z.string().optional(),
  SENTRY_HOST: z.string().optional(),

  // Daily meeting agenda: scans these channels (names, no #) for messages from people outside the team,
  // makes sure each one is tracked in Linear, and DMs an HTML agenda. Off when no channels are set.
  AGENDA_CHANNELS: list,
  // Slack user IDs of the internal team. Their messages (and bots') are context, not agenda items.
  AGENDA_INTERNAL_USER_IDS: list,
  // Who gets the agenda. Defaults to the first allowed user.
  AGENDA_RECIPIENT_ID: z.string().optional(),
  AGENDA_TIME: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "Use HH:MM")
    .default("10:00"),
  AGENDA_TIMEZONE: z.string().default("America/Bogota"),
  // Start of the very first window (ISO date-time). Later runs pick up where the previous one ended.
  AGENDA_BACKFILL_SINCE: z.string().datetime({ offset: true }).optional(),
  // Where `npm run agenda` saves the agenda on your machine; only used to print its file:// link.
  AGENDA_LOCAL_DIR: z.string().optional(),
  // Linear team whose Triage receives issues created on Dotterino's behalf.
  LINEAR_TEAM_KEY: z.string().default("ENG"),

  // Prompt-issue autopilot: picks up prompt/form issues reported in any channel the bot is in, acks the thread,
  // links or creates the Linear issue, asks the questions, fixes, opens the PR and closes the loop (see README).
  // dry-run: nothing is posted to channels or written to Linear (DMed to you instead); fixes still open real PRs.
  AUTOPILOT_MODE: z.enum(["off", "dry-run", "live"]).default("off"),
  // "on": no new form-feedback (DB) work starts; Slack reports and PRs (review, Greptile, merge) keep going.
  AUTOPILOT_PAUSE_NEW: z.enum(["on", "off"]).default("off"),
  // Most autopilot PRs open at once (fixes running count too); more wait their turn, so PRs don't conflict and need
  // approving again.
  AUTOPILOT_MAX_OPEN_PRS: z.coerce.number().int().positive().default(6),
  // Channel names (no #) the autopilot ignores, e.g. internal team channels.
  AUTOPILOT_EXCLUDE_CHANNELS: list,
  // Job keys (<channel id>-<thread ts>) to send live at startup while the rest stays in dry-run.
  AUTOPILOT_LIVE_JOBS: list,
  // Live job keys whose question drafts Felipe approved outside Slack: posted at startup.
  AUTOPILOT_APPROVED_JOBS: list,
  // Form review feedback (prod field_feedback): the Mac worker reads it from this date, and questions and closing
  // messages go to this channel, tagging the EHR's owners. "off" stops reading it.
  AUTOPILOT_FEEDBACK_SINCE: z.string().default("2026-11-30T00:00:00Z"),
  AUTOPILOT_FEEDBACK_CHANNEL: z.string().default("C0BPEHSTSBW"),
  AUTOPILOT_FEEDBACK_CHANNEL_NAME: z.string().default("clinican-team-and-product-feedback"),
  // The autopilot board (src/autopilot/dashboard.ts): served on PORT when the token is set.
  DASHBOARD_TOKEN: z.string().min(24).optional(),
  PORT: z.coerce.number().default(8080),

  LIME_REVIEW_API_URL: z.string().url().optional(),
  LIME_REVIEW_INGEST_KEY: z.string().min(32).optional(),
  LIME_REVIEW_TOPICS_FILE: z.string().optional(),
  LIME_REVIEW_WEB_URL: z.string().url().optional(),

  DATA_DIR: z.string().default(path.resolve("data")),
  BOT_NAME: z.string().default("Parcerito"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}\nSee .env.example.`);
  }
  return parsed.data;
}
