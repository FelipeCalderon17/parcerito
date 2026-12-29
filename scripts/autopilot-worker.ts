/**
 * Prompt-issue autopilot, Mac side. Railway can't reach prod (AWS SSO) or Felipe's skills and backend checkout, so
 * it queues those steps as DM messages (metadata event JOB_EVENT) and this worker runs them here:
 *   ⚙️ reaction = claimed, ✅ = result uploaded, ❌ = failed (the result file says why), 🔑 = waiting for AWS SSO.
 * The result goes back as RESULT_FILE in the request's thread, where Railway picks it up.
 *
 *   npm run autopilot:worker            # loop (launchd keeps it running, see README)
 *   npm run autopilot:worker -- --once  # one pass, for testing
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { WebClient } from "@slack/web-api";
import { saveAttachments, slackFiles } from "../src/attachments.js";
import {
  FEEDBACK_EVENT,
  FEEDBACK_FILE,
  type FeedbackItem,
  FIX_SCHEMA,
  type FixOutcome,
  GREPTILE_SCHEMA,
  type GreptileOutcome,
  JOB_EVENT,
  type JobRequest,
  type JobResult,
  type Step,
  RESULT_FILE,
  CONTEXT_FILE,
  UNDERSTANDING_SCHEMA,
  type Understanding,
} from "../src/autopilot/questions.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig();
const slack = new WebClient(config.SLACK_BOT_TOKEN);
const LIME_DIR = process.env.AUTOPILOT_LIME_DIR ?? path.join(os.homedir(), "Desktop/Lime");
const WORK_DIR = path.join(LIME_DIR, "UTILS/autopilot");
const POLL_MS = 60_000;
const STEP_TIMEOUT_MS = { understand: 2 * 60 * 60_000, fix: 3 * 60 * 60_000, greptile: 3 * 60 * 60_000, review: 3 * 60 * 60_000 } as const;
const once = process.argv.includes("--once");
const FEEDBACK_POLL_MS = 10 * 60_000;
const PROD_PSQL = path.join(LIME_DIR, ".claude/skills/prod-issue-debug/scripts/prod-psql.sh");
// Jobs run in parallel; only their prod queries queue. felipe_readonly allows 3 prod connections, and the skill's
// prod-psql.sh / evals.sh repro wait for one of the Mac's 3 slots (prod-slot.sh) instead of failing.
const CONCURRENCY = Math.max(1, Number(process.env.AUTOPILOT_WORKER_CONCURRENCY ?? 4));
const run = promisify(execFile);

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

/**
 * A read-only prod query. The SSM tunnel drops now and then (or SSO lapses overnight): a refused or closed
 * connection waits and tries again for about 20 minutes instead of failing the job.
 */
async function prodQuery(sql: string, timeoutMs: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await run(PROD_PSQL, ["-At", "-c", sql], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })).stdout;
    } catch (error) {
      const text = error instanceof Error ? `${error.message} ${(error as { stderr?: string }).stderr ?? ""}` : String(error);
      const connection = /connection refused|closed the connection|could not connect|timeout expired|tunnel|sso|token/i.test(text);
      if (!connection || attempt >= 8) throw error;
      log(`prod connection failed (attempt ${attempt}), retrying`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(attempt * 30_000, 5 * 60_000)));
    }
  }
}

interface DmMessage {
  ts: string;
  bot_id?: string;
  metadata?: { event_type?: string; event_payload?: Record<string, unknown> };
  reactions?: { name: string }[];
}

async function main(): Promise<void> {
  const recipient = config.AGENDA_RECIPIENT_ID ?? config.ALLOWED_SLACK_USER_IDS[0]!;
  const dm = (await slack.conversations.open({ users: recipient })).channel!.id!;
  log(`autopilot worker up, watching DM ${dm}, up to ${CONCURRENCY} jobs at a time`);
  do {
    try {
      await pass(dm);
    } catch (error) {
      log(`pass failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // In the background: its prod query can wait for a connection, and jobs shouldn't wait on it.
    if (!feedbackPolling) {
      feedbackPolling = pollFeedback(dm)
        .catch((error) => log(`feedback poll failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          feedbackPolling = undefined;
        });
      if (once) await feedbackPolling;
    }
    if (!once) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  } while (!once);
}

/** Requests being worked on right now, by DM message ts. */
const running = new Map<string, Promise<void>>();

async function pass(dm: string): Promise<void> {
  // Requests from the last two weeks; older ones are stale.
  const messages: DmMessage[] = [];
  let cursor: string | undefined;
  do {
    const page = await slack.conversations.history({
      channel: dm,
      oldest: String(Date.now() / 1000 - 14 * 24 * 3600),
      limit: 200,
      include_all_metadata: true,
      cursor,
    });
    messages.push(...((page.messages ?? []) as DmMessage[]));
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
  const requests = messages
    .filter((m) => m.metadata?.event_type === JOB_EVENT)
    .filter((m) => !m.reactions?.some((r) => ["white_check_mark", "x"].includes(r.name)))
    .filter((m) => !running.has(m.ts))
    .reverse(); // oldest first
  // Cleanups need neither SSO nor prod: run them right away.
  for (const request of requests.filter(isCleanup)) await cleanup(dm, request);
  // PRs closest to merging go first (review and Greptile rounds, conflicts), then fixes, then new issues.
  const rank = (m: DmMessage) => ({ review: 0, greptile: 1, fix: 2 } as Record<string, number>)[(m.metadata!.event_payload as unknown as JobRequest).step] ?? 3;
  // Paused (the file exists): form-feedback (DB) understand and fix requests wait in the DM; Slack reports and PR steps run.
  const paused = fs.existsSync(path.join(WORK_DIR, "paused"));
  // In-app jobs only: a Slack report that took over in-app feedback still runs. Keys listed in WORK_DIR/allow (one per
  // line) run anyway: in-app jobs Felipe wants finished during the pause.
  const allowFile = path.join(WORK_DIR, "allow");
  const allowed = new Set(fs.existsSync(allowFile) ? fs.readFileSync(allowFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : []);
  const fromFeedback = (m: DmMessage) => {
    const key = (m.metadata!.event_payload as unknown as JobRequest).key;
    return key.startsWith("fb-") && !allowed.has(key);
  };
  const steps = requests
    .filter((m) => !isCleanup(m))
    .filter((m) => !paused || rank(m) < 2 || !fromFeedback(m))
    .sort((a, b) => rank(a) - rank(b));
  if (steps.length === 0) return;

  if (!(await ssoValid())) {
    for (const request of steps.filter((m) => !m.reactions?.some((r) => r.name === "key"))) {
      await react(dm, request.ts, "key");
      await slack.chat.postMessage({
        channel: dm,
        thread_ts: request.ts,
        text: "🔑 Waiting for AWS SSO on your Mac: run `aws sso login --profile limeai-data` and I'll pick this up.",
      });
    }
    return;
  }

  // Up to CONCURRENCY at a time, oldest first: each job has its own worktree; prod queries queue for a slot.
  for (const request of steps.slice(0, Math.max(0, CONCURRENCY - running.size))) {
    const work = runRequest(dm, request)
      .catch((error) => log(`${request.ts} couldn't report its result: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => running.delete(request.ts));
    running.set(request.ts, work);
  }
  if (once) await Promise.all(running.values());
}

async function runRequest(dm: string, request: DmMessage): Promise<void> {
  const payload = request.metadata!.event_payload as unknown as JobRequest;
  log(`claiming ${payload.step} for ${payload.key} (${payload.linear ?? "no Linear issue"}), ${running.size} running`);
  await react(dm, request.ts, "gear");
  let result: JobResult;
  try {
    if (payload.contextInThread) payload.context = await contextFor(dm, request.ts);
    result =
      payload.step === "fix"
        ? { ok: true, step: "fix", fix: await fix(payload) }
        : payload.step === "greptile"
          ? { ok: true, step: "greptile", greptile: await greptile(payload) }
          : payload.step === "review"
            ? { ok: true, step: "review", review: await review(payload) }
          : { ok: true, step: "understand", understanding: await understand(payload) };
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  await slack.files.uploadV2({
    channel_id: dm,
    thread_ts: request.ts,
    filename: RESULT_FILE,
    content: JSON.stringify(result, null, 2),
    initial_comment: result.ok ? `✅ ${payload.step} done on your Mac: ${headline(result)}` : `❌ ${payload.step} failed on your Mac: \`${result.error}\``,
  });
  await slack.reactions.remove({ channel: dm, timestamp: request.ts, name: "gear" }).catch(() => {});
  await react(dm, request.ts, result.ok ? "white_check_mark" : "x");
  log(`${payload.key} ${payload.step}: ${result.ok ? headline(result) : `failed: ${result.error}`}`);
}

/** The fix step's context from CONTEXT_FILE in the request's thread; Railway uploads it right after the request. */
async function contextFor(dm: string, ts: string): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const replies = await slack.conversations.replies({ channel: dm, ts, limit: 50 });
    const file = (replies.messages ?? []).flatMap((m) => (m.files ?? []) as { name?: string; url_private_download?: string }[]).find((f) => f.name === CONTEXT_FILE);
    if (file?.url_private_download) {
      const res = await fetch(file.url_private_download, { headers: { Authorization: `Bearer ${config.SLACK_BOT_TOKEN}` } });
      if (!res.ok) throw new Error(`couldn't download ${CONTEXT_FILE} (HTTP ${res.status})`);
      return await res.text();
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(`${CONTEXT_FILE} never showed up in the request's thread`);
}

function headline(result: Exclude<JobResult, { ok: false }>): string {
  if ("understanding" in result) return `${result.understanding.questions.length} questions`;
  if ("fix" in result) return `${result.fix.outcome}${result.fix.prUrl ? ` ${result.fix.prUrl}` : ""}`;
  if ("review" in result) return result.review.outcome;
  return result.greptile.outcome;
}

const isCleanup = (m: DmMessage) => (m.metadata?.event_payload as { step?: string } | undefined)?.step === "cleanup";

/** Where a job's prod pulls go: inside its job folder, so cleanup deletes them with it. */
const pullsDir = (key: string) => path.join(WORK_DIR, key, "prod-pulls");

/**
 * Deletes what a finished job pulled from prod: its job folder (prod pulls, Slack attachments, scratch files) and
 * the eval cases and results in its worktree. The worktree itself and its branch stay.
 */
async function cleanup(dm: string, request: DmMessage): Promise<void> {
  const payload = request.metadata!.event_payload as unknown as JobRequest;
  const removed: string[] = [];
  const jobDir = path.join(WORK_DIR, payload.key);
  if (payload.key && path.dirname(jobDir) === WORK_DIR && fs.existsSync(jobDir)) {
    fs.rmSync(jobDir, { recursive: true, force: true });
    removed.push("job folder");
  }
  const evalsDir = payload.worktree && path.join(payload.worktree, "apps/ai/evals");
  // Only a backend worktree next to the main checkout; everything in apps/ai/evals but the tracked README and
  // manifests is local eval data.
  if (evalsDir && payload.worktree!.startsWith(path.join(LIME_DIR, "backend") + path.sep) && fs.existsSync(evalsDir)) {
    for (const entry of fs.readdirSync(evalsDir)) {
      if (entry === "README.md" || entry === "manifests") continue;
      fs.rmSync(path.join(evalsDir, entry), { recursive: true, force: true });
      removed.push(`evals/${entry}`);
    }
  }
  await slack.chat.postMessage({
    channel: dm,
    thread_ts: request.ts,
    text: removed.length ? `🧹 Deleted: ${removed.join(", ")}` : "🧹 Nothing left to delete.",
  });
  await react(dm, request.ts, "white_check_mark");
  log(`${payload.key} cleanup: ${removed.join(", ") || "nothing"}`);
}

async function ssoValid(): Promise<boolean> {
  try {
    await run("aws", ["sts", "get-caller-identity", "--profile", "limeai-data"], { timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

async function react(channel: string, timestamp: string, name: string): Promise<void> {
  await slack.reactions.add({ channel, timestamp, name }).catch(() => {});
}

/** Runs the understand-issue skill unattended in the Lime folder and returns its structured result. */
async function understand(request: JobRequest): Promise<Understanding> {
  const dir = path.join(WORK_DIR, request.key);
  fs.mkdirSync(dir, { recursive: true });
  const thread = await reportFor(request, dir);

  const prompt = `/understand-issue ${request.linear ?? "(no Linear issue yet; work from the Slack thread)"}

This is an unattended run for parcerito's prompt-issue autopilot: nobody answers follow-up questions while it runs.
Read-only: no code changes, commits, pushes, PRs, Linear writes or Slack posts. Prod reads through the skill's
read-only scripts are fine. Put any files you write under ${dir}.
${FORMER_CUSTOMERS}
${PROD_ONCE}

${thread}

${EVIDENCE_RULES(dir)}

When you're done, return:
- topic: a short topic for the issue, e.g. "A1255 Transportation answers".
- summary: what is asked, what Lime does today, what needs to be done and the decisions with their evidence, in a few
  short sentences for Felipe.
- brief: the summary in at most 6 short lines, plain words, for the board.
- fields: the form fields the issue is about, as form.key and field.key from prod (for example axxess_soc_rn and
  lime.primary_caregiver_...). Empty when it isn't about specific fields.
- questions: always an empty list. There is no questions round any more.`;

  const result = await runAgent<Understanding>(request, prompt, UNDERSTANDING_SCHEMA);
  return { ...result, questions: [] };
}

/** What the agent reads as the report: the form review feedback (from prod) and/or the Slack thread. */
async function reportFor(request: JobRequest, dir: string): Promise<string> {
  const parts: string[] = [];
  if (request.feedbackIds?.length) parts.push(await feedbackFor(request.feedbackIds, dir));
  if (request.rootTs) parts.push(`Reported in Slack #${request.channelName}:\n${await threadFor(request, dir)}`);
  return parts.join("\n\n");
}

/**
 * The form review feedback behind a job, read from prod once and kept in the job folder: what each reviewer did
 * (rejected the AI value, flagged a missing value, or commented), their words, and the AI's value. It stays on this
 * Mac: it can hold patient details, so it never goes to Slack, Linear or the PR.
 */
async function feedbackFor(ids: string[], dir: string): Promise<string> {
  const file = path.join(dir, "feedback.json");
  if (!fs.existsSync(file)) {
    const list = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id)).map((id) => `'${id}'`).join(",");
    const sql = `select coalesce(json_agg(x order by x.created_at), '[]') from (
      select f.id, f.created_at, f.action, f.message, f.survey, fo.key as form_key, fo.name as form_name,
        fi.key as field_key, fi.label as field_label, t.id as task_id, v.id as visit_id, o.name as org,
        r.value as ai_value, r.decision as ai_decision, r.basis as ai_basis
      from field_feedback f
      join form_field ff on ff.id = f.form_field_id join form fo on fo.id = ff.form_id join field fi on fi.id = ff.field_id
      join task t on t.id = f.task_id left join visit v on v.task_id = t.id
      left join patient p on p.id = t.patient_id left join organization o on o.id = p.owner_organization_id
      left join ai_recommendation r on r.id = f.ai_recommendation_id
      where f.id in (${list})) x`;
    const stdout = await prodQuery(sql, 60 * 60_000);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, stdout.trim() || "[]");
  }
  return `Form review feedback: clinicians reviewing charts in Lime flagged this field (prod table field_feedback,
source form_review). Each entry has the action (reject = the AI value was wrong, missing_value = the AI left it
blank, comment = a note), the reviewer's words, the task and visit, and the AI's value. The full list is in ${file}.
Treat it like a report from the service team: find the pattern across the entries, not just one chart. The reviewer's
words and values can hold patient details: never copy them into questions, Linear, commits or the PR.
${fs.readFileSync(file, "utf8").slice(0, 20_000)}`;
}

/**
 * Every 10 minutes: new form review feedback (Axxess, Netsmart, Kantime; WellSky is skipped for now) since the
 * cursor goes to Railway as a DM batch with ids and names only. Railway groups it into one job per form field.
 */
let lastFeedbackPoll = 0;
let feedbackPolling: Promise<void> | undefined;
async function pollFeedback(dm: string): Promise<void> {
  const since0 = process.env.AUTOPILOT_FEEDBACK_SINCE ?? config.AUTOPILOT_FEEDBACK_SINCE;
  if (since0 === "off" || Date.now() - lastFeedbackPoll < FEEDBACK_POLL_MS) return;
  lastFeedbackPoll = Date.now();
  if (!(await ssoValid())) return;
  const cursorFile = path.join(WORK_DIR, "feedback-cursor.json");
  const since = fs.existsSync(cursorFile) ? (JSON.parse(fs.readFileSync(cursorFile, "utf8")) as { since: string }).since : since0;
  if (Number.isNaN(Date.parse(since))) throw new Error(`bad feedback cursor: ${since}`);
  const sql = `select coalesce(json_agg(x order by x."createdAt"), '[]') from (
    select f.id, to_char(f.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt", f.action,
      fo.source as ehr, fo.id as "formId", fo.key as "formKey", fo.name as "formName",
      fi.id as "fieldId", fi.key as "fieldKey", coalesce(fi.label, '') as "fieldLabel",
      t.id as "taskId", t.certification_period_id as "caseId", p.owner_organization_id as "orgId"
    from field_feedback f
    join form_field ff on ff.id = f.form_field_id join form fo on fo.id = ff.form_id join field fi on fi.id = ff.field_id
    join task t on t.id = f.task_id left join patient p on p.id = t.patient_id
    left join organization o on o.id = p.owner_organization_id
    where f.source = 'form_review' and fo.source in ('axxess', 'netsmart', 'kantime')
      -- Former customers (Astra Health West): their feedback doesn't start jobs.
      and coalesce(o.name, '') not ilike '%astra%'
      and f.created_at > '${new Date(since).toISOString()}'::timestamptz) x`;
  const stdout = await prodQuery(sql, 30 * 60_000);
  const items = JSON.parse(stdout.trim() || "[]") as FeedbackItem[];
  if (items.length === 0) return;
  const res = await slack.chat.postMessage({
    channel: dm,
    text: `📥 ${items.length} new form review feedback from prod, for Railway to sort into field jobs`,
    metadata: { event_type: FEEDBACK_EVENT, event_payload: { count: items.length } },
  });
  await slack.files.uploadV2({ channel_id: dm, thread_ts: res.ts!, filename: FEEDBACK_FILE, content: JSON.stringify(items) });
  fs.mkdirSync(WORK_DIR, { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({ since: items.at(-1)!.createdAt }));
  log(`feedback: sent ${items.length} new form review feedback (since ${since})`);
}

/** Thread text plus saved attachments, as the agent sees the report. */
async function threadFor(request: JobRequest, dir: string): Promise<string> {
  const replies = await slack.conversations.replies({ channel: request.channel, ts: request.rootTs, limit: 100 });
  const messages = replies.messages ?? [];
  const text = messages.map((m) => `${m.user ? `<@${m.user}>` : (m.bot_profile?.name ?? "bot")}: ${m.text ?? ""}`).join("\n");
  const attachments = await saveAttachments(
    messages.flatMap((m) => slackFiles(m.files)),
    path.join(dir, "attachments"),
    config.SLACK_BOT_TOKEN,
  );
  return text + attachments;
}

const PROD_ONCE = `Prod: pull the task once with the skill's pull-task.sh (it writes under $PROD_PULLS_DIR, which is this job's
folder) and read those files afterwards. Check that folder first: an earlier step may have pulled it already. Save
the output of any ad-hoc prod query there and reuse it instead of running it again. Prod connections are shared and
queued, so keep queries few. Use the skill's scripts as they are: never set PROD_DB_SLOT_HELD or PROD_DB_SLOTS_ALL,
and never call lockf on the slot files yourself. evals.sh repro/check/suggest wait on their own until they hold all of
the Mac's prod connections ("prod-slot: waiting for all 3…"): that wait is normal and can take 30 minutes or more while
other sessions finish. This run ends the moment you end your turn, so never end it to wait: start the command with
its output going to a file, then wait in the foreground with Bash calls like
\`until grep -qE '<a line the command prints when done>' <file>; do sleep 30; done\` (timeout 600000), repeating the call
until it's done. Never stop or report "not finished" or blocked just because prod is busy; you have up to 3 hours. If a query fails, read the error before retrying,
and never retry in a loop more than 3 times. Don't name shell variables HOME, PATH or USER.`;

const FORMER_CUSTOMERS = `Astra Health (Astra Health West) is no longer a Lime customer. Don't do Astra-only work: no
Astra org prompts, Astra defaults or seeds, and no questions for Kim or Astra. Feedback or charts from Astra count only
as evidence for a change that helps Axxess for every agency. If the issue only matters to Astra, stop: no fix, say
why in one line.`;

/**
 * No questions round: open points are settled from evidence, and the evidence goes in evidence.md in the job folder
 * so the fix step works from the same decisions. The person who approves the PR is the check on them.
 */
const EVIDENCE_RULES = (dir: string) => `There is no questions round: nobody is asked anything before the fix. Settle every open
point yourself from evidence, in this order, and skip the skill's step 6 messages:
1. Reviewed charts with similar cases. In prod (read-only), find 20 to 50 recent charts on the same form and field (or
   the same kind of problem) that a clinician or reviewer already finished: answers changed by a clinician after the
   AI, answers pushed to the EHR, signed or exported charts. Compare the AI's value with the final value. The gap is
   where the finals differ from the AI, and the pattern the finals follow is the rule they use. Count it ("final
   answer was X in 37 of 41 reviewed charts"), split by agency when agencies differ.
2. What reviewers wrote: field_feedback messages and review rejection reasons for these fields, across agencies.
3. Rulings we already have: agency preference docs, earlier Linear tickets and their comments, memory.
4. Public sources: search the web for the CMS OASIS-E2 manual, CMS OASIS Q&As and the EHR's own docs, and cite the
   URL. Search only with general clinical words: never patient details, agency names or chart text.
For each open point write the decision, the evidence with counts and sources, and a confidence (high, medium, low).
When evidence is thin or conflicts, pick the narrowest safe behavior (leave the field blank and warn the clinician
rather than add a default; change one agency or form rather than all) and mark it "check in review". When the
reviewed finals mostly match the AI, say so: the AI is probably right. Save all of it as ${dir}/evidence.md (counts,
ids and rules only, no patient names or chart text).`;

const SHIP_RULES = (live: boolean) =>
  live
    ? `Felipe authorized this autopilot run to commit, push and open the PR. That overrides the "never commit / push /
open PRs" memory rule for this run only. Every other rule still holds: branch from origin/main, never bump
*_PROMPTS_VERSION, \`pnpm typecheck\` before every push, never --no-verify, lowercase commitlint subject, re-read the
full staged diff before committing, PR body from the pr skill (Summary / Evidence / Merge Danger, visit ids only, no
patient data), comment "@greptile please review." right after opening the PR. No Linear or Slack writes: the
autopilot does those. Run \`evals.sh\`, jest and \`pnpm typecheck\` in the foreground (Bash timeout up to 7200000 ms) and wait
for them, even when evals take an hour: never start them in the background, and never end the run while one is still going.`
    : `DRY RUN: do not commit, push or open a PR, and no Linear or Slack writes. Stop once everything is green and leave
the worktree in place for Felipe to look at.`;

/** Felipe's notes for this job (felipe-notes.md in its folder): rulings or directions he added by hand. */
function felipeNotes(dir: string): string {
  const evidence = path.join(dir, "evidence.md");
  const decided = fs.existsSync(evidence)
    ? `\nThe decisions understand-issue settled from evidence (${evidence}):\n${fs.readFileSync(evidence, "utf8").slice(0, 15_000)}\n`
    : "";
  const file = path.join(dir, "felipe-notes.md");
  if (!fs.existsSync(file)) return decided;
  return `${decided}\nFelipe's notes for this run. They come after the answers above and win where they differ:\n${fs.readFileSync(file, "utf8")}\n`;
}

/** Runs prod-issue-debug end to end: worktree, evals red → green, tests, then (live) the PR. */
async function fix(request: JobRequest): Promise<FixOutcome> {
  const live = request.mode === "live";
  const dir = path.join(WORK_DIR, request.key);
  fs.mkdirSync(dir, { recursive: true });
  const prompt = `/prod-issue-debug ${request.linear ?? "(no Linear issue yet; work from the Slack thread)"}

Unattended run for parcerito's prompt-issue autopilot: nobody answers follow-up questions while it runs, and there
is no questions round. Work from the decisions in evidence.md (below) and any answers below. Where a decision is
marked "check in review", ship the narrow version and list it under "Assumptions to check" in the PR body.
${FORMER_CUSTOMERS}
${SHIP_RULES(live)}

Branch: ${request.branch ?? "use the Linear issue's branch name (gitBranchName); never autopilot/<slug>"}. Make the worktree
from origin/main next to the backend checkout (the skill's step 6 setup). Put scratch files under ${dir}.
${PROD_ONCE}

${await reportFor(request, dir)}

${request.context ?? ""}
${felipeNotes(dir)}
Do the skill's steps: pull the reported task, check whether main already fixes it, evals repro (must be REPRODUCED),
the prompt fix under the layer and ratchet rules, evals check (must PASS: reported visit FIXED, no control
REGRESSION), the relevant jest suites, biome on the changed files and \`pnpm typecheck\`. Record the eval trace.
Stop and report instead of guessing when: repro is NOT REPRODUCED (outcome not_reproduced), check still fails after
two prompt attempts (check_failed), or the evidence contradicts itself and no narrow, safe version exists (blocked).
A missing ruling alone is not a reason to stop: settle it from evidence as described in evidence.md.

Return:
- outcome: pr_opened (live, PR open, Greptile asked) | ready_no_pr (dry run, all green) | not_reproduced | check_failed | blocked
- summary: what was wrong, the fix, and its reach, in a few sentences for Felipe
- brief: the summary in at most 6 short lines, plain words, for the board
- why: only when it stopped, why in one short sentence (at most 15 words)
- stopKind: only when it stopped. already_fixed (main already fixes it: the charts predate the fix), duplicate
  (another issue or open PR covers it), ai_right (the AI's answer was right, or the AI never wrote the value),
  needs_answer (waiting on a clinical or agency ruling: unanswered, unclear or contradicting answers), other
- fixedBy: for already_fixed or duplicate, the issue and PR that fix it and when it merged, e.g. "ENG-4330 (PR #1744,
  merged Dec 10)"
- evidence: the eval proof (x of 5 → y of 5 per visit and role, Needs review / Other fields / Filled fields), tests, typecheck
- prUrl, branch, worktree when you have them`;
  return runAgent<FixOutcome>(request, prompt, FIX_SCHEMA);
}

/** One Greptile round: handle its comments on the PR, re-prove, push, ask again. */
async function greptile(request: JobRequest): Promise<GreptileOutcome> {
  const prompt = `/pr-code-review ${request.prUrl}

Unattended run for parcerito's prompt-issue autopilot. This is my own PR (Felipe's); Greptile scored it
${request.greptileScore ?? "below 5"}/5. Work in the existing worktree ${request.worktree ?? `for branch ${request.branch}`}.
Read the PR's review bodies (pulls/N/reviews) and Greptile's summary and inline comments. Fix what's right; for what's
wrong, reply on the thread with the evidence. Check Greptile's suggested code against the schema and prod before
taking it. If you change a prompt, re-run \`evals.sh check\` with the final text and update the PR's Evidence.
${SHIP_RULES(true)}
After pushing, comment "@greptile please review." Never rebase or merge main into the branch: parcerito updates it
through GitHub once the PR is approved, and resolves conflicts in a step of its own.
Stop with outcome blocked (and say why) when a comment needs a clinical ruling, a product decision, or a change much
bigger than the PR.

Return outcome (pushed | blocked), a short summary of what you changed or answered, and when blocked, why in one
short sentence (at most 15 words).`;
  return runAgent<GreptileOutcome>(request, prompt, GREPTILE_SCHEMA);
}

/** An approved PR that conflicts with main: merge main in, resolve, push. No other change. */
async function mergeMain(request: JobRequest): Promise<GreptileOutcome> {
  const prompt = `Unattended run for parcerito's prompt-issue autopilot. ${request.prUrl} is approved but conflicts with main.
Work in the existing worktree ${request.worktree ?? `for branch ${request.branch}`}. Fetch origin, merge origin/main into
the branch (a merge commit, never a rebase or force push) and resolve the conflicts: keep everything main added and
keep this PR's change on top of it. Change nothing else. Re-run the relevant jest suites, biome on the touched files
and \`pnpm typecheck\`; if a prompt file conflicted, re-run \`evals.sh check\` with the merged text. Push, then comment
"@greptile please review." on the PR.
${SHIP_RULES(true)}
Stop with outcome blocked (and say why) when main already contains this PR's change, or the two sides contradict each
other so that keeping both needs a ruling.

Return outcome (pushed | blocked), a short summary of how you resolved it, and when blocked, why in one short
sentence (at most 15 words).`;
  return runAgent<GreptileOutcome>(request, prompt, GREPTILE_SCHEMA);
}

/** One reviewer round: /pr-code-review handles a person's unresolved comments on the PR, then pushes. */
async function review(request: JobRequest): Promise<GreptileOutcome> {
  if (request.conflict) return mergeMain(request);
  const prompt = `/pr-code-review ${request.prUrl}

Unattended run for parcerito's prompt-issue autopilot. This is my own PR (Felipe's), so take the Author Response route:
${request.reviewers ?? "a reviewer"} left comments that nobody answered yet. Work in the existing worktree
${request.worktree ?? `for branch ${request.branch}`}. Handle every unresolved thread and review body from people (not
bots; Greptile has its own rounds). Fix what's right with the smallest change and reply "done <sha>"; for what's wrong,
reply once with the evidence. Leave the reviewer's threads unresolved. If you change a prompt, re-run \`evals.sh check\`
with the final text and update the PR's Evidence.
${SHIP_RULES(true)}
After pushing, comment "@greptile please review." Never rebase or merge main into the branch: parcerito updates it
through GitHub once the PR is approved, and resolves conflicts in a step of its own.
Stop with outcome blocked (and say why) when a comment needs a clinical ruling, a product decision, or a change much
bigger than the PR; answer nothing on the PR in that case. If no person left anything to answer (an approval's
summary is not a request), push nothing, comment nothing, and return outcome skipped: an approved PR keeps its approval.

Return outcome (pushed | blocked | skipped), a short summary of what you changed or answered, and when blocked, why in one
short sentence (at most 15 words).`;
  return runAgent<GreptileOutcome>(request, prompt, GREPTILE_SCHEMA);
}

/** Runs one Claude Code session in the Lime folder with Felipe's skills and returns its structured output. */
async function runAgent<T>(request: JobRequest, prompt: string, schema: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STEP_TIMEOUT_MS[request.step as Step]);
  try {
    for await (const message of query({
      prompt,
      options: {
        cwd: LIME_DIR,
        model: config.CLAUDE_MODEL,
        effort: "high",
        settingSources: ["user", "project", "local"],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        disallowedTools: [
          "mcp__linear__save_issue",
          "mcp__linear__save_comment",
          "mcp__claude_ai_Slack__slack_send_message",
          // A dry run (and understand-issue, always) can't ship anything, whatever the model decides.
          ...(request.mode === "live" && request.step !== "understand"
            ? []
            : ["Bash(git push:*)", "Bash(git commit:*)", "Bash(gh pr:*)", "Bash(gh api:*)"]),
        ],
        // Evals run for up to an hour: a foreground Bash call may wait that long instead of the 10-minute default cap.
        env: { ...process.env, PROD_PULLS_DIR: pullsDir(request.key), BASH_MAX_TIMEOUT_MS: String(2 * 60 * 60_000) },
        outputFormat: { type: "json_schema", schema: schema as Record<string, unknown> },
        abortController: controller,
      },
    })) {
      if (message.type === "assistant") {
        for (const block of message.message.content) {
          if (block.type === "tool_use") log(`  ${request.key} ${request.step}: ${block.name}`);
        }
      }
      if (message.type !== "result") continue;
      if (message.subtype !== "success" || !message.structured_output) {
        throw new Error(`${request.step} stopped early (${message.subtype}): ${"result" in message ? String(message.result).slice(0, 300) : ""}`);
      }
      return message.structured_output as T;
    }
    throw new Error(`${request.step} returned no result`);
  } finally {
    clearTimeout(timer);
  }
}

await main();
