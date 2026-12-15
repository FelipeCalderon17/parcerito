import type { WebClient } from "@slack/web-api";
import { classify, type ThreadMessage } from "../agenda/ack.js";
import { type LinkedIssue, LinearClient } from "../agenda/linear.js";
import type { Config } from "../config.js";
import { ehrFromChannel, JobStore, type PromptJob } from "./jobs.js";
import {
  type FixOutcome,
  type GreptileOutcome,
  greptileScore,
  JOB_EVENT,
  type JobRequest,
  type JobResult,
  RESULT_FILE,
  renderQuestions,
  type Step,
  type Understanding,
} from "./questions.js";

export const AUTOPILOT_ACK_TEXT =
  "On it 🛠️ I'm Felipe's agent: I'm looking into this and will post updates here.";

const MAX_QUOTE = 1500;
const DAY_MS = 24 * 60 * 60_000;
const TICK_MS = 60_000;
/** Answers often come in several messages: the fix starts once the thread is quiet this long. */
const ANSWER_QUIET_MS = 10 * 60_000;
const GREPTILE_POLL_MS = 5 * 60_000;
const MAX_GREPTILE_ROUNDS = 3;
const PR_POLL_MS = 5 * 60_000;
const BACKFILL_CONCURRENCY = 4;
/** The backend's deploy-status workflow posts this check run on every main commit (ENG-3400). */
const DEPLOY_CHECK = "Production deploy";
const DEPLOY_WARN_MS = 3 * 60 * 60_000;
const DEPLOY_CHANNEL = "deployment-status";
export const FIXED_TEXT = "this is fixed and live in prod ✅ If you see any issue related to it, let us know here.";
const APPROVE_WORDS = /^(ok|okay|approve|approved|yes|si|sí|dale|go|post( it)?)[.!👍 ]*$/i;
const SKIP_WORDS = /^(skip|fix|no questions|sin preguntas)[.! ]*$/i;
/** States where `skip`/`fix` still starts the fix: a dry-run preview, or live questions waiting on answers. */
const FIXABLE_LATER = ["questions_previewed", "questions_posted", "answered"];
const STOP_WORDS = /^(stop|drop|para|cancel)[.! ]*$/i;
const CLOSED_STATES = new Set(["completed", "canceled", "duplicate"]);
const NOT_STARTED_STATES = new Set(["triage", "backlog", "unstarted"]);

export interface PickUp {
  channel: string;
  channelName: string;
  rootTs: string;
  thread: ThreadMessage[];
  title: string;
  reason: string;
}

/**
 * Prompt-issue autopilot: when a prompt/form issue is reported in a thread, ack it, link the Linear issue (moving it
 * to In Progress in the current cycle) or create one, have the Mac worker run understand-issue, get Felipe's OK on
 * the questions, collect the answers, have the Mac worker fix it and open the PR, and loop on Greptile until 5/5.
 * In dry-run nothing reaches the channel, Linear or GitHub; Felipe gets a DM with what would have happened.
 */
export class Autopilot {
  readonly jobs: JobStore;

  constructor(
    private readonly config: Config,
    private readonly client: WebClient,
    private readonly botUserId: () => string,
  ) {
    this.jobs = new JobStore(config.DATA_DIR);
  }

  private timer?: NodeJS.Timeout;
  private ticking = false;

  /** Polls the Mac worker's results and sends reminders, once a minute. */
  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const job of this.jobs.list()) {
        try {
          if (job.state.startsWith("queued_")) await this.collectResult(job);
          else if (job.state === "questions_posted") await this.remind(job);
          else if (job.state === "answered" && answersSettled(job, Date.now())) await this.queueFix(job, "answered");
          if (job.state === "pr_open") await this.pollGreptile(job);
          if (["pr_open", "ready_for_review", "greptile_blocked"].includes(job.state)) await this.pollMerge(job);
          else if (job.state === "merged") await this.pollDeploy(job);
        } catch (error) {
          console.error(`[autopilot] ${job.key} tick failed`, error);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  get enabled(): boolean {
    return this.config.AUTOPILOT_MODE !== "off";
  }

  get dryRun(): boolean {
    return this.config.AUTOPILOT_MODE === "dry-run";
  }

  /** Channels the autopilot watches: every channel the bot is in, minus the excluded ones. */
  watches(channelName: string): boolean {
    return this.enabled && !this.config.AUTOPILOT_EXCLUDE_CHANNELS.includes(channelName);
  }

  private get recipient(): string {
    return this.config.AGENDA_RECIPIENT_ID ?? this.config.ALLOWED_SLACK_USER_IDS[0]!;
  }

  private get teamIds(): string[] {
    return [...this.config.ALLOWED_SLACK_USER_IDS, ...this.config.AGENDA_INTERNAL_USER_IDS];
  }

  private dmChannel?: string;
  private async dm(): Promise<string> {
    this.dmChannel ??= (await this.client.conversations.open({ users: this.recipient })).channel!.id!;
    return this.dmChannel;
  }

  private async tellFelipe(text: string, threadTs?: string): Promise<string | undefined> {
    const res = await this.client.chat.postMessage({ channel: await this.dm(), text, thread_ts: threadTs, unfurl_links: false });
    return res.ts;
  }

  private ref(job: PromptJob): string {
    const linear = job.linear ? `<${job.linear.url}|${job.linear.identifier}>` : job.title;
    return `${linear} (<${job.permalink}|thread> in <#${job.channel}>)`;
  }

  /** Starts a job for the thread; returns the existing job when it was already picked up. */
  async pickUp(input: PickUp, opts: { force?: boolean } = {}): Promise<PromptJob> {
    const key = `${input.channel}-${input.rootTs}`;
    const existing = this.jobs.get(key);
    if (existing && !opts.force) return existing;

    const now = new Date().toISOString();
    const teamIds = this.teamIds;
    const permalink =
      (await this.client.chat.getPermalink({ channel: input.channel, message_ts: input.rootTs }).catch(() => null))
        ?.permalink ?? "";
    const job = this.jobs.save(
      {
        key,
        channel: input.channel,
        channelName: input.channelName,
        rootTs: input.rootTs,
        permalink,
        reporterId: reporterOf(input.thread, teamIds, this.botUserId()),
        ehr: ehrFromChannel(input.channelName),
        title: input.title || `#${input.channelName}: prompt issue`,
        reason: input.reason,
        mode: this.dryRun ? "dry-run" : "live",
        state: "picked_up",
        createdAt: now,
        updatedAt: now,
        log: [],
      },
      "picked up",
    );

    const preview: string[] = [];
    try {
      if (this.dryRun) preview.push(`Would reply in the thread: “${AUTOPILOT_ACK_TEXT}”`);
      // A forced re-run doesn't ack the same thread twice.
      else if (existing?.mode !== "live") await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs, text: AUTOPILOT_ACK_TEXT });

      job.linear = await this.linkLinear(job, input.thread, preview);
      job.state = "linked";
      this.jobs.save(job, `linear ${job.linear.action} ${job.linear.identifier}`);
    } catch (error) {
      job.state = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      this.jobs.save(job, `failed: ${job.error}`);
      console.error(`[autopilot] ${key} failed`, error);
    }
    await this.report(job, preview);
    if (job.state === "linked") await this.queueStep(job, "understand");
    return job;
  }

  /** The Linear issue id the worker can look up; a dry run's placeholder (DRY-RUN-n) isn't one. */
  private realLinear(job: PromptJob): string | undefined {
    return this.dryRun && job.linear?.action === "created" ? undefined : job.linear?.identifier;
  }

  /**
   * Picks up every prompt issue reported since `since` in the watched channels: threads started in that window,
   * triaged in parallel. Threads that already have a job are skipped; the classifier drops resolved ones.
   */
  async backfill(since: Date, report: (text: string) => Promise<unknown>): Promise<void> {
    const channels: { id: string; name: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.users.conversations({ types: "public_channel,private_channel", exclude_archived: true, limit: 200, cursor });
      for (const c of page.channels ?? []) if (c.id && c.name && this.watches(c.name)) channels.push({ id: c.id, name: c.name });
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);

    const roots: { channel: string; channelName: string; ts: string }[] = [];
    for (const channel of channels) {
      let page: string | undefined;
      do {
        const history = await this.client.conversations.history({ channel: channel.id, oldest: String(since.getTime() / 1000), limit: 200, cursor: page });
        for (const m of history.messages ?? []) {
          // Reports come from the service team; the team's own and bots' messages aren't reports.
          if (!m.ts || !m.user || m.bot_id || m.subtype || this.teamIds.includes(m.user)) continue;
          if (this.jobs.get(`${channel.id}-${m.ts}`)) continue;
          roots.push({ channel: channel.id, channelName: channel.name, ts: m.ts });
        }
        page = history.response_metadata?.next_cursor || undefined;
      } while (page);
    }
    await report(`🔎 Checking ${roots.length} new thread(s) in ${channels.length} channel(s) since ${since.toISOString()}…`);

    const picked: PromptJob[] = [];
    let skipped = 0;
    let failed = 0;
    await inParallel(roots, BACKFILL_CONCURRENCY, async (root) => {
      try {
        const thread = ((await this.client.conversations.replies({ channel: root.channel, ts: root.ts, limit: 100 })).messages ??
          []) as ThreadMessage[];
        const verdict = await classify(this.config, root.channelName, thread, this.config.AGENDA_INTERNAL_USER_IDS);
        if (verdict.kind !== "prompts_or_forms") {
          skipped += 1;
          return;
        }
        picked.push(
          await this.pickUp({ channel: root.channel, channelName: root.channelName, rootTs: root.ts, thread, title: verdict.title ?? "", reason: verdict.reason }),
        );
      } catch (error) {
        failed += 1;
        console.error(`[autopilot] backfill ${root.channel}-${root.ts} failed`, error);
      }
    });
    await report(
      [
        `✅ Backfill done: picked up ${picked.length} prompt issue(s), skipped ${skipped} other message(s)${failed ? `, ${failed} failed (see logs)` : ""}.`,
        ...picked.map((j) => `• ${this.ref(j)}: ${j.title}`),
        picked.length ? "Their understand-issue runs are queued for your Mac (several at a time)." : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  /** Hands a step to the Mac worker: a DM message it finds by its metadata and answers in the thread. */
  private async queueStep(job: PromptJob, step: Step, extra: Partial<JobRequest> = {}): Promise<void> {
    const request: JobRequest = {
      key: job.key,
      step,
      mode: this.dryRun ? "dry-run" : "live",
      channel: job.channel,
      channelName: job.channelName,
      rootTs: job.rootTs,
      linear: this.realLinear(job),
      branch: job.branch,
      ...extra,
    };
    const what = {
      understand: `understand-issue on ${this.ref(job)}`,
      fix: `the fix (prod-issue-debug → evals → ${this.dryRun ? "no PR in a dry run" : "PR"}) on ${this.ref(job)}`,
      greptile: `Greptile round ${job.greptile?.rounds ?? 1} (${request.greptileScore ?? "?"}/5) on <${job.pr?.url}|the PR> for ${this.ref(job)}`,
    }[step];
    const res = await this.client.chat.postMessage({
      channel: await this.dm(),
      text: `⏳ Queued for your Mac: ${what}. The worker picks it up while your Mac is on and AWS SSO is valid.`,
      metadata: { event_type: JOB_EVENT, event_payload: request as unknown as Record<string, string> },
      unfurl_links: false,
    });
    job.requestTs = res.ts;
    job.state = `queued_${step}`;
    this.jobs.save(job, `queued ${step}`);
  }

  /** Starts the fix: everything the worker needs to know about the issue goes in the request's context. */
  private async queueFix(job: PromptJob, why: string): Promise<void> {
    job.state = "ready_to_fix";
    this.jobs.save(job, `ready to fix (${why})`);
    const linear = this.realLinear(job);
    if (linear && this.config.LINEAR_API_KEY && !job.branch) {
      job.branch = await new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY).branchName(linear);
    }
    await this.queueStep(job, "fix", { context: fixContext(job) });
  }

  /** Reads the worker's result file from the request's thread, if it's there yet. */
  private async collectResult(job: PromptJob): Promise<void> {
    if (!job.requestTs) return;
    const replies = await this.client.conversations.replies({ channel: await this.dm(), ts: job.requestTs, limit: 50 });
    const file = (replies.messages ?? [])
      .flatMap((m) => (m.files ?? []) as { name?: string; url_private_download?: string; url_private?: string }[])
      .findLast((f) => f.name === RESULT_FILE);
    const url = file?.url_private_download ?? file?.url_private;
    if (!url) return;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${this.config.SLACK_BOT_TOKEN}` } });
    if (!res.ok) throw new Error(`couldn't download the result (HTTP ${res.status})`);
    const result = (await res.json()) as JobResult;
    const step = job.state.replace("queued_", "") as Step;
    if (!result.ok) {
      job.state = step === "understand" ? "failed" : step === "fix" ? "fix_blocked" : "greptile_blocked";
      job.error = result.error;
      this.jobs.save(job, `${step} failed: ${result.error}`);
      await this.tellFelipe(`⚠️ The ${step} step failed on your Mac for ${this.ref(job)}: \`${result.error}\``);
      return;
    }
    if ("understanding" in result) await this.onUnderstood(job, result.understanding);
    else if ("fix" in result) await this.onFixed(job, result.fix);
    else await this.onGreptileHandled(job, result.greptile, new Date().toISOString());
  }

  private async onUnderstood(job: PromptJob, u: Understanding): Promise<void> {
    job.understanding = u;
    if (u.questions.length === 0) {
      await this.tellFelipe(`🧠 Understood ${this.ref(job)}, no questions needed.\n${u.summary}\n\nStarting the fix.`);
      await this.queueFix(job, "no questions");
      return;
    }
    const draft = renderQuestions(u, { reporterId: job.reporterId, ehr: job.ehr });
    const ts = await this.tellFelipe(
      [
        `📝 *Questions to approve* for ${this.ref(job)}${this.dryRun ? " (dry run: approving only previews it)" : ""}`,
        "Reply in this thread: `ok` to post it, `skip` to go to the fix without asking, `stop` to drop the job, or paste your edited version to post that instead.",
        "",
        "*Draft for the thread:*",
        draft,
        "",
        "*What I found:*",
        u.summary,
      ].join("\n"),
    );
    job.approvalTs = ts;
    job.questionsText = draft;
    job.state = "awaiting_approval";
    this.jobs.save(job, `drafted ${u.questions.length} questions`);
  }

  /** Felipe's reply under a question draft in the DM. Returns false when the thread isn't a draft. */
  async onApprovalReply(threadTs: string, text: string): Promise<boolean> {
    const job = this.jobs.list().find((j) => j.approvalTs === threadTs);
    if (!job) return false;
    const say = (message: string) => this.tellFelipe(message, threadTs);
    const answer = text.trim();
    if (job.state !== "awaiting_approval") {
      if (STOP_WORDS.test(answer) && FIXABLE_LATER.includes(job.state)) {
        job.state = "stopped";
        this.jobs.save(job, "stopped by Felipe");
        await say("Stopped 🛑 No fix for this one.");
      } else if (SKIP_WORDS.test(answer) && FIXABLE_LATER.includes(job.state)) {
        const answered = Boolean(job.answers?.length);
        // Without answers, the fix works from understand-issue's suggested options.
        if (!answered) job.questionsText = undefined;
        await say(
          answered
            ? "Starting the fix now with the answers so far."
            : "Starting the fix with my suggested answers as the working assumptions.",
        );
        await this.queueFix(job, answered ? "fix forced by Felipe" : "questions skipped by Felipe");
      } else {
        await say(`This one is already past approval (${job.state}).`);
      }
      return true;
    }
    if (STOP_WORDS.test(answer)) {
      job.state = "stopped";
      this.jobs.save(job, "stopped by Felipe");
      await say("Stopped 🛑 I won't touch this thread again.");
    } else if (SKIP_WORDS.test(answer)) {
      job.questionsText = undefined;
      job.answers = undefined;
      await say("Skipped the questions. Starting the fix with my suggested answers as the working assumptions.");
      await this.queueFix(job, "questions skipped by Felipe");
    } else {
      const edited = !APPROVE_WORDS.test(answer);
      await this.postQuestions(job, edited ? answer : job.questionsText!, edited);
      await say(
        this.dryRun
          ? `🧪 Dry run: would post ${edited ? "your version" : "the draft"} in the thread. Nothing was sent.`
          : `Posted ✅ <${job.permalink}|in the thread>. I'll ping them if there's no answer in a day.`,
      );
    }
    return true;
  }

  private async postQuestions(job: PromptJob, text: string, edited: boolean): Promise<void> {
    job.questionsText = text;
    if (this.dryRun) {
      job.state = "questions_previewed";
      this.jobs.save(job, `questions previewed${edited ? " (edited)" : ""}`);
      return;
    }
    const res = await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs, text });
    job.questionsTs = res.ts;
    job.questionsPostedAt = new Date().toISOString();
    job.state = "questions_posted";
    this.jobs.save(job, `questions posted${edited ? " (Felipe's edit)" : ""}`);
  }

  /** A message in a channel thread: records the reporter's answers to our questions. */
  async onThreadMessage(msg: { channel: string; threadTs?: string; user: string; ts: string; text: string }): Promise<void> {
    if (!msg.threadTs) return;
    const job = this.jobs.get(`${msg.channel}-${msg.threadTs}`);
    if (!job || this.teamIds.includes(msg.user) || msg.user === this.botUserId()) return;
    const waiting = job.state === "questions_posted";
    // Answers often come in several messages; keep collecting until the fix starts (see answersSettled).
    if (!waiting && job.state !== "answered") return;
    if (job.questionsTs && Number(msg.ts) <= Number(job.questionsTs)) return;
    job.answers = [...(job.answers ?? []), { user: msg.user, ts: msg.ts, text: msg.text }];
    if (!waiting) {
      this.jobs.save(job, "more answers");
      return;
    }
    job.state = "answered";
    this.jobs.save(job, "answered");
    await this.tellFelipe(
      `💬 <@${msg.user}> answered on ${this.ref(job)}:\n> ${msg.text.slice(0, 800).replace(/\n/g, "\n> ")}\n\nThe fix starts once the thread has been quiet for 10 minutes. Reply \`stop\` under the questions draft to hold it.`,
    );
  }

  private async onFixed(job: PromptJob, fix: FixOutcome): Promise<void> {
    job.fix = { summary: fix.summary, evidence: fix.evidence, worktree: fix.worktree };
    if (fix.branch) job.branch = fix.branch;
    const pr = fix.prUrl ? parsePrUrl(fix.prUrl) : undefined;
    if (fix.outcome === "pr_opened" && pr) {
      job.pr = pr;
      job.greptile = { rounds: 0, requestedAt: new Date().toISOString() };
      job.state = "pr_open";
      this.jobs.save(job, `PR opened ${pr.url}`);
      await this.tellFelipe(
        `🚀 PR opened for ${this.ref(job)}: ${pr.url}\n${fix.summary}\n\n*Evidence:*\n${fix.evidence}\n\nWaiting for Greptile; I'll keep fixing until it's 5/5.`,
      );
      return;
    }
    if (fix.outcome === "ready_no_pr") {
      job.state = "fix_previewed";
      this.jobs.save(job, "fix ready (dry run, not pushed)");
      await this.tellFelipe(
        `🧪 Dry run: the fix for ${this.ref(job)} is green but nothing was pushed.\n${fix.summary}\n\n*Evidence:*\n${fix.evidence}${fix.worktree ? `\n\nWorktree: \`${fix.worktree}\`` : ""}`,
      );
      return;
    }
    job.state = "fix_blocked";
    this.jobs.save(job, `fix stopped: ${fix.outcome}`);
    await this.tellFelipe(
      `🛑 The fix for ${this.ref(job)} stopped (*${fix.outcome.replace("_", " ")}*):\n${fix.summary}${fix.evidence ? `\n\n*Evidence:*\n${fix.evidence}` : ""}${fix.worktree ? `\n\nWorktree: \`${fix.worktree}\`` : ""}`,
    );
  }

  /** Reads Greptile's summary comment on the PR; below 5/5 it queues another round on the Mac. */
  private async pollGreptile(job: PromptJob): Promise<void> {
    const g = job.greptile;
    if (!job.pr || !g) return;
    if (g.polledAt && Date.now() - Date.parse(g.polledAt) < GREPTILE_POLL_MS) return;
    g.polledAt = new Date().toISOString();
    this.jobs.save(job);
    const res = await fetch(`https://api.github.com/repos/${job.pr.repo}/issues/${job.pr.number}/comments?per_page=100`, {
      headers: { Authorization: `Bearer ${this.config.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`GitHub comments: HTTP ${res.status}`);
    const comments = (await res.json()) as { user?: { login?: string }; body?: string; updated_at: string }[];
    const verdict = latestGreptileVerdict(comments, g.requestedAt);
    if (!verdict || verdict.at === g.scoredAt) return;
    g.score = verdict.score;
    g.scoredAt = verdict.at;
    if (verdict.score === 5) {
      job.state = "ready_for_review";
      this.jobs.save(job, "greptile 5/5");
      await this.tellFelipe(`✅ Greptile 5/5 on <${job.pr.url}|the PR> for ${this.ref(job)}. Ready for Nico's review.`);
    } else if (g.rounds >= MAX_GREPTILE_ROUNDS) {
      job.state = "greptile_blocked";
      this.jobs.save(job, `greptile ${verdict.score}/5 after ${g.rounds} rounds`);
      await this.tellFelipe(
        `⚠️ Greptile is still at ${verdict.score}/5 on <${job.pr.url}|the PR> for ${this.ref(job)} after ${g.rounds} rounds. Over to you.`,
      );
    } else {
      g.rounds += 1;
      await this.queueStep(job, "greptile", { prUrl: job.pr.url, worktree: job.fix?.worktree, greptileScore: verdict.score });
    }
  }

  private async onGreptileHandled(job: PromptJob, result: GreptileOutcome, at: string): Promise<void> {
    if (result.outcome === "blocked" || !job.greptile) {
      job.state = "greptile_blocked";
      this.jobs.save(job, "greptile round blocked");
      await this.tellFelipe(`⚠️ Greptile round on <${job.pr?.url}|the PR> for ${this.ref(job)} needs you:\n${result.summary}`);
      return;
    }
    job.greptile.requestedAt = at;
    job.greptile.polledAt = undefined;
    job.state = "pr_open";
    this.jobs.save(job, `greptile round ${job.greptile.rounds} pushed`);
    await this.tellFelipe(`🔁 Greptile round ${job.greptile.rounds} on <${job.pr?.url}|the PR>: ${result.summary}\nAsked Greptile to review again.`);
  }

  private async github<T>(pathname: string): Promise<T> {
    const res = await fetch(`https://api.github.com/${pathname}`, {
      headers: { Authorization: `Bearer ${this.config.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`GitHub ${pathname}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  /** Every 5 minutes: has the PR been merged (→ wait for prod) or closed without merging? */
  private async pollMerge(job: PromptJob): Promise<void> {
    const pr = job.pr;
    if (!pr || (pr.checkedAt && Date.now() - Date.parse(pr.checkedAt) < PR_POLL_MS)) return;
    pr.checkedAt = new Date().toISOString();
    this.jobs.save(job);
    const data = await this.github<{ state: string; merged: boolean; merge_commit_sha: string | null; merged_at: string | null }>(
      `repos/${pr.repo}/pulls/${pr.number}`,
    );
    if (data.merged && data.merge_commit_sha && data.merged_at) {
      pr.mergeSha = data.merge_commit_sha;
      pr.mergedAt = data.merged_at;
      pr.checkedAt = undefined;
      job.state = "merged";
      this.jobs.save(job, `merged ${data.merge_commit_sha.slice(0, 8)}`);
      await this.tellFelipe(`🔀 <${pr.url}|The PR> for ${this.ref(job)} is merged. I'll tell the reporter once it's live in prod.`);
    } else if (data.state === "closed") {
      job.state = "pr_closed";
      this.jobs.save(job, "PR closed without merging");
      await this.tellFelipe(`🚫 <${pr.url}|The PR> for ${this.ref(job)} was closed without merging. I'm leaving the thread and Linear as they are.`);
    }
  }

  /** Every 5 minutes after the merge: is a successful prod deploy at or after the merge commit? */
  private async pollDeploy(job: PromptJob): Promise<void> {
    const pr = job.pr;
    if (!pr?.mergeSha || !pr.mergedAt || (pr.checkedAt && Date.now() - Date.parse(pr.checkedAt) < PR_POLL_MS)) return;
    pr.checkedAt = new Date().toISOString();
    this.jobs.save(job);
    // Main is linear (squash merges) and each deploy ships everything before it, so any successful deploy of the
    // merge commit or a later main commit means the fix is live.
    const commits = await this.github<{ sha: string }[]>(
      `repos/${pr.repo}/commits?sha=main&since=${encodeURIComponent(pr.mergedAt)}&per_page=20`,
    );
    const shas = commits.map((c) => c.sha);
    if (!shas.includes(pr.mergeSha)) shas.push(pr.mergeSha);
    const deploys = (await this.deploysFromChecks(pr.repo, shas)) ?? (await this.deploysFromSlack(shas, pr.mergedAt));
    const verdict = deployVerdict(deploys, pr.mergeSha, Date.now() - Date.parse(pr.mergedAt));
    if (verdict === "live") return this.closeLoop(job);
    if ((verdict === "failed" || verdict === "unseen") && !pr.deployWarnedAt) {
      pr.deployWarnedAt = new Date().toISOString();
      this.jobs.save(job, `deploy ${verdict}`);
      await this.tellFelipe(
        verdict === "failed"
          ? `⚠️ The prod deploy of <${pr.url}|the PR> for ${this.ref(job)} failed. I'll keep watching for a later deploy that ships it.`
          : `⚠️ Three hours after merging <${pr.url}|the PR> for ${this.ref(job)} I still can't see a "${DEPLOY_CHECK}" check. I'll keep watching.`,
      );
    }
  }

  /** Deploy results from GitHub check runs; undefined when the token can't read checks. */
  private async deploysFromChecks(repo: string, shas: string[]): Promise<DeployRun[] | undefined> {
    const deploys: DeployRun[] = [];
    for (const sha of shas) {
      const runs = await this.github<{ check_runs: { status: string; conclusion: string | null }[] }>(
        `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(DEPLOY_CHECK)}`,
      ).catch(() => undefined);
      if (!runs) return undefined;
      for (const run of runs.check_runs) deploys.push({ sha, status: run.status, conclusion: run.conclusion });
    }
    return deploys;
  }

  private deployChannel?: string | null;
  /** Deploy results from the messages deploy-status.yaml posts to #deployment-status (the bot must be invited). */
  private async deploysFromSlack(shas: string[], since: string): Promise<DeployRun[]> {
    if (this.deployChannel === undefined) {
      this.deployChannel = null;
      let cursor: string | undefined;
      do {
        const page = await this.client.users.conversations({ types: "public_channel,private_channel", limit: 200, cursor });
        const found = page.channels?.find((c) => c.name === DEPLOY_CHANNEL);
        if (found?.id) this.deployChannel = found.id;
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor && !this.deployChannel);
    }
    if (!this.deployChannel) return [];
    const history = await this.client.conversations.history({
      channel: this.deployChannel,
      oldest: String(Date.parse(since) / 1000),
      limit: 200,
    });
    return parseDeployMessages(history.messages ?? []).filter((d) => shas.includes(d.sha));
  }

  /** The fix is live: tell the reporter in the thread, move the Linear issue to Done, tell Felipe. */
  private async closeLoop(job: PromptJob): Promise<void> {
    const text = `${job.reporterId ? `<@${job.reporterId}> ` : ""}${FIXED_TEXT}`;
    const preview: string[] = [];
    if (this.dryRun) preview.push(`Would reply in the thread: “${text}”`);
    else await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs, text });
    const linear = this.realLinear(job);
    if (linear && this.config.LINEAR_API_KEY) {
      await new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY, {
        dryRun: this.dryRun,
        log: (line) => preview.push(`Would ${line.replace("[linear dry-run] ", "run Linear ")}`),
      })
        .moveToDone(linear)
        .catch((error) => preview.push(`⚠️ Couldn't move ${linear} to Done: ${error instanceof Error ? error.message : String(error)}`));
    }
    job.state = "closed";
    this.jobs.save(job, "live in prod, reporter told, Linear Done");
    await this.tellFelipe(
      [`🎉 <${job.pr?.url}|The fix> for ${this.ref(job)} is live in prod. ${this.dryRun ? "" : "Told the reporter and moved Linear to Done."}`, ...preview.map((l) => `• ${l}`)]
        .filter(Boolean)
        .join("\n"),
    );
  }

  /** One ping in the thread after a day without answers; a day after that, tell Felipe instead of pinging again. */
  private async remind(job: PromptJob): Promise<void> {
    const now = Date.now();
    const due = reminderDue(job, now);
    if (due === "ping") {
      await this.client.chat.postMessage({
        channel: job.channel,
        thread_ts: job.rootTs,
        text: `${job.reporterId ? `<@${job.reporterId}> ` : ""}friendly ping on the questions above when you get a chance 🙏`,
      });
      job.remindedAt = new Date(now).toISOString();
      this.jobs.save(job, "reminded");
    } else if (due === "escalate") {
      await this.tellFelipe(`⏰ Still no answer on ${this.ref(job)}, a day after the reminder. Want to nudge them yourself?`);
      job.escalatedAt = new Date(now).toISOString();
      this.jobs.save(job, "escalated to Felipe");
    }
  }

  /** Finds the Linear issue citing this thread (Dotterino's or ours) and moves it to In Progress, or creates one. */
  private async linkLinear(job: PromptJob, thread: ThreadMessage[], preview: string[]) {
    if (!this.config.LINEAR_API_KEY) throw new Error("LINEAR_API_KEY is not set");
    const linear = new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY, {
      dryRun: this.dryRun,
      log: (line) => preview.push(`Would ${line.replace("[linear dry-run] ", "run Linear ")}`),
    });

    // Issues citing the thread are updated after its first message.
    const since = new Date((Number(job.rootTs) - 3600) * 1000);
    const tracked = await linear.trackedSlackMessages(since);
    const stamps = [job.rootTs, ...thread.map((m) => m.ts).filter((ts): ts is string => Boolean(ts))];
    const found = pickIssue(stamps.flatMap((ts) => tracked.get(ts) ?? []));

    if (found) {
      const action = found.stateType && NOT_STARTED_STATES.has(found.stateType) ? "moved" : "linked";
      if (action === "moved") await linear.moveToInProgress(found.identifier);
      await linear.comment(
        found.identifier,
        `Parcerito's prompt autopilot picked this up from ${job.permalink || `#${job.channelName}`}`,
      );
      return { identifier: found.identifier, url: found.url, action } as const;
    }

    const created = await linear.createInProgressIssue(job.title, await this.issueDescription(job, thread));
    return { identifier: created.identifier, url: created.url, action: "created" } as const;
  }

  private async issueDescription(job: PromptJob, thread: ThreadMessage[]): Promise<string> {
    const root = thread.find((m) => m.ts === job.rootTs) ?? thread[0];
    const reporter = job.reporterId ? await this.userName(job.reporterId) : "the service team";
    const quote = (root?.text ?? "").slice(0, MAX_QUOTE).split("\n").map((line) => `> ${line}`).join("\n");
    return [
      `Reported by ${reporter} in #${job.channelName}: ${job.permalink}`,
      "",
      quote,
      "",
      `Classifier: ${job.reason}`,
      "",
      `Source checkpoint: #${job.channelName} root/message ${job.rootTs}`,
      "",
      "Picked up by parcerito's prompt autopilot.",
    ].join("\n");
  }

  private async userName(userId: string): Promise<string> {
    const info = await this.client.users.info({ user: userId }).catch(() => null);
    return info?.user?.real_name || info?.user?.name || `<@${userId}>`;
  }

  /** DMs Felipe what happened (or, in dry-run, what would have). */
  private async report(job: PromptJob, preview: string[]): Promise<void> {
    const head = this.dryRun ? "🧪 *Autopilot dry run*" : "🛠️ *Autopilot picked up a prompt issue*";
    const linear = job.linear
      ? `${job.linear.action === "created" ? "Created" : job.linear.action === "moved" ? "Moved to In Progress" : "Linked"} <${job.linear.url}|${job.linear.identifier}>`
      : undefined;
    const lines = [
      `${head} in <#${job.channel}>: <${job.permalink}|thread>`,
      `*${job.title}*`,
      `Reporter: ${job.reporterId ? `<@${job.reporterId}>` : "unknown"} · EHR: ${job.ehr ?? "unknown"} · ${job.reason}`,
      linear && `Linear: ${linear}`,
      ...preview.map((line) => `• ${line}`),
      job.state === "failed" ? `⚠️ Failed: \`${job.error}\`` : "Next: understand-issue on your Mac.",
    ].filter(Boolean);
    await this.tellFelipe(lines.join("\n"));
  }
}

/** The latest message from someone outside the team (not a bot): the person to tag. */
export function reporterOf(thread: ThreadMessage[], teamIds: string[], botUserId: string): string | undefined {
  return thread.findLast((m) => m.user && !m.bot_id && m.user !== botUserId && !teamIds.includes(m.user))?.user;
}

/** Prefers an open issue already in progress, then any other open one; closed ones don't count. */
export function pickIssue(issues: LinkedIssue[]): LinkedIssue | undefined {
  const open = issues.filter((i) => !i.stateType || !CLOSED_STATES.has(i.stateType));
  return open.find((i) => i.stateType === "started") ?? open[0];
}

/** Whether a posted question set needs a ping in the thread or an escalation to Felipe. */
export function reminderDue(job: PromptJob, now: number): "ping" | "escalate" | undefined {
  if (job.state !== "questions_posted" || !job.questionsPostedAt) return undefined;
  if (!job.remindedAt) return now - Date.parse(job.questionsPostedAt) >= DAY_MS ? "ping" : undefined;
  if (!job.escalatedAt && now - Date.parse(job.remindedAt) >= DAY_MS) return "escalate";
  return undefined;
}

/** True once the reporter's last answer is ANSWER_QUIET_MS old. */
export function answersSettled(job: PromptJob, now: number): boolean {
  const last = job.answers?.at(-1);
  return Boolean(last) && now - Number(last!.ts) * 1000 >= ANSWER_QUIET_MS;
}

/** What the fix step needs to know: understand-issue's findings, the questions and the reporter's answers. */
export function fixContext(job: PromptJob): string {
  const answers = job.answers?.length
    ? job.answers.map((a) => `<@${a.user}>: ${a.text}`).join("\n")
    : job.questionsText
      ? "(no answers)"
      : "(no questions were asked: use the suggested options from understand-issue as the working assumptions and say so in the PR)";
  return [
    "What understand-issue found:",
    job.understanding?.summary ?? "(not available)",
    "",
    "Questions posted in the thread:",
    job.questionsText ?? "(none)",
    ...(job.understanding?.questions.length && !job.questionsText
      ? ["", "Suggested answers (questions were skipped):", ...job.understanding.questions.map((q, i) => `${i + 1}. ${q.text} → ${q.options.find((o) => o.suggested)?.text ?? "?"}`)]
      : []),
    "",
    "Reporter's answers:",
    answers,
  ].join("\n");
}

/** `https://github.com/getlimeai/backend/pull/1797` → repo + number. */
export function parsePrUrl(url: string): { url: string; repo: string; number: number } | undefined {
  const match = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  return match ? { url, repo: match[1]!, number: Number(match[2]) } : undefined;
}

/** Greptile's newest summary comment updated after `since`, with its score. */
export function latestGreptileVerdict(
  comments: { user?: { login?: string }; body?: string; updated_at: string }[],
  since: string,
): { score: number; at: string } | undefined {
  const latest = comments
    .filter((c) => c.user?.login?.startsWith("greptile") && c.body?.includes("greptile_summary"))
    .filter((c) => Date.parse(c.updated_at) > Date.parse(since))
    .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))
    .at(-1);
  const score = latest?.body ? greptileScore(latest.body) : undefined;
  return latest && score !== undefined ? { score, at: latest.updated_at } : undefined;
}

export interface DeployRun {
  sha: string;
  status: string;
  conclusion: string | null;
}

/**
 * live: a deploy of the merge commit or a later main commit succeeded. failed: the merge commit's own deploy failed
 * (superseded doesn't count: a newer deploy ships it)
 * and nothing later shipped yet. unseen: no deploy check at all three hours after the merge. pending otherwise.
 */
export function deployVerdict(runs: DeployRun[], mergeSha: string, sinceMergeMs: number): "live" | "failed" | "unseen" | "pending" {
  if (runs.some((r) => r.status === "completed" && r.conclusion === "success")) return "live";
  if (runs.some((r) => r.sha === mergeSha && r.status === "completed" && r.conclusion === "failure")) return "failed";
  if (runs.length === 0 && sinceMergeMs >= DEPLOY_WARN_MS) return "unseen";
  return "pending";
}

/**
 * The deploy-status workflow's Slack messages: "✅ Production deploy succeeded (backend): …" with the commit link
 * (…/commit/<sha>) in an attachment. Superseded and failed deploys map to those conclusions; anything else is skipped.
 */
export function parseDeployMessages(messages: unknown[]): DeployRun[] {
  return messages.flatMap((m) => {
    const raw = JSON.stringify(m);
    const text = String((m as { text?: string }).text ?? "");
    const sha = raw.match(/\/commit\/([0-9a-f]{40})/)?.[1];
    if (!sha || !text.includes("Production deploy")) return [];
    const conclusion = /succeeded/.test(text) ? "success" : /superseded/.test(text) ? "superseded" : /failed/.test(text) ? "failure" : undefined;
    return conclusion ? [{ sha, status: "completed", conclusion }] : [];
  });
}

/** Runs `work` over `items`, at most `limit` at a time. */
export async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}
