import type { WebClient } from "@slack/web-api";
import { classify, type ThreadMessage } from "../agenda/ack.js";
import { type LinkedIssue, LinearClient } from "../agenda/linear.js";
import type { Config } from "../config.js";
import { chunkMessage } from "../slack-format.js";
import { nextFeedbackJob, planFeedback } from "./feedback.js";
import { ehrFromChannel, firstSentence, type JobState, JobStore, type PromptJob, STOPPED_WHY } from "./jobs.js";
import {
  chartUrl,
  FEEDBACK_EVENT,
  FEEDBACK_FILE,
  type FeedbackItem,
  type FixOutcome,
  ownerTags,
  type GreptileOutcome,
  greptileScore,
  JOB_EVENT,
  type JobRequest,
  type JobResult,
  RESULT_FILE,
  CONTEXT_FILE,
  renderQuestions,
  STOP_KINDS,
  type Step,
  type StopKind,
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
const LIVE_WORDS = /^(live|go live|en vivo)[.! ]*$/i;
const RETRY_WORDS = /^(retry|again|otra vez|reintentar)[.! ]*$/i;
const SKIP_WORDS = /^(skip|fix|no questions|sin preguntas)[.! ]*$/i;
/** States where `skip`/`fix` still starts the fix: a dry-run preview, or live questions waiting on answers. */
/** A PR that's open and still the autopilot's to move: it holds one of the AUTOPILOT_MAX_OPEN_PRS slots. */
const OPEN_PR_STATES = ["pr_open", "queued_greptile", "greptile_blocked", "queued_review", "review_blocked", "ready_for_review"];
const FIXABLE_LATER = ["questions_previewed", "questions_posted", "answered"];
const MARK_WORDS = new RegExp(`^mark (${STOP_KINDS.join("|")})(?:\\s+(.+))?$`, "is");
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
  /** Felipe's GitHub login (the GH_TOKEN owner), read once. */
  private ghLogin?: string;

  /** Polls the Mac worker's results and sends reminders, once a minute. */
  start(): void {
    if (!this.enabled || this.timer) return;
    void this.promoteConfiguredJobs();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.ingestFeedback().catch((error) => console.error("[autopilot] feedback intake failed", error));
      if (!this.pausedNew) await this.startFeedbackJob().catch((error) => console.error("[autopilot] feedback start failed", error));
      for (const job of this.jobs.list()) {
        try {
          if (job.state.startsWith("queued_")) await this.collectResult(job);
          else if (job.state === "questions_posted") await this.remind(job);
          else if (job.state === "answered" && !this.held(job) && answersSettled(job, Date.now())) await this.queueFix(job, "answered");
          // A form-feedback job picked up while paused waits here until the pause ends.
          else if (job.state === "linked" && !this.held(job)) await this.queueStep(job, "understand");
          else if (job.state === "ready_to_fix" && job.waitingForPrSlot && this.freePrSlots() > 0) await this.queueFix(job, "a PR slot freed up");
          if (job.state === "pr_open") await this.pollGreptile(job);
          if (["pr_open", "ready_for_review"].includes(job.state)) await this.pollReviews(job);
          // Every tick, not every 5 minutes: main moves often, and the repo only merges branches that are up to date.
          if (job.state === "ready_for_review") await this.autoMerge(job);
          if (job.state === "review_blocked" && job.pr?.conflictHead) await this.conflictFixedByHand(job);
          if (["pr_open", "ready_for_review", "greptile_blocked", "review_blocked"].includes(job.state)) await this.pollMerge(job);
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

  /** Paused: no new form-feedback (DB) work starts; Slack reports and PRs keep moving. */
  get pausedNew(): boolean {
    return this.config.AUTOPILOT_PAUSE_NEW === "on";
  }

  /** An in-app (form review feedback) job waiting for the pause to end. A Slack job that took over feedback isn't one. */
  private held(job: PromptJob): boolean {
    return this.pausedNew && job.key.startsWith("fb-");
  }

  get dryRun(): boolean {
    return this.config.AUTOPILOT_MODE === "dry-run";
  }

  /** A job Felipe sent live (`live` in its DM thread, or AUTOPILOT_LIVE_JOBS) acts for real even in a dry run. */
  private isDry(job: PromptJob): boolean {
    return this.dryRun && job.mode !== "live";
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

  /** Short reference: channel and title linked to the thread, plus the Linear issue when it's real. */
  private ref(job: PromptJob): string {
    const linear = this.realLinear(job) && job.linear ? ` · <${job.linear.url}|${job.linear.identifier}>` : "";
    return `<#${job.channel}> · ${job.permalink ? `<${job.permalink}|${job.title}>` : job.title}${linear}`;
  }

  /**
   * One short DM line; anything long goes in its thread, in chunks Slack won't split. Returns the line's ts:
   * Felipe answers (ok / skip / retry / stop) in that thread.
   */
  private async notify(head: string, details?: string): Promise<string | undefined> {
    const ts = await this.tellFelipe(head);
    if (details?.trim() && ts) for (const chunk of chunkMessage(details)) await this.tellFelipe(chunk, ts);
    return ts;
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
        mode: this.dryRun && existing?.mode !== "live" ? "dry-run" : "live",
        state: "picked_up",
        createdAt: now,
        updatedAt: now,
        log: [],
      },
      "picked up",
    );

    try {
      // A forced re-run doesn't ack the same thread twice.
      if (!this.dryRun && existing?.mode !== "live") {
        await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs, text: AUTOPILOT_ACK_TEXT });
      }
      job.linear = await this.linkLinear(job, input.thread);
      job.state = "linked";
      this.jobs.save(job, `linear ${job.linear.action} ${job.linear.identifier}`);
    } catch (error) {
      job.state = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      this.jobs.save(job, `failed: ${job.error}`);
      console.error(`[autopilot] ${key} failed`, error);
    }
    await this.report(job);
    if (job.state === "linked" && !this.held(job)) await this.queueStep(job, "understand");
    return job;
  }

  /** The Linear issue id the worker can look up; a dry run's placeholder (DRY-RUN-n) isn't one. */
  private realLinear(job: PromptJob): string | undefined {
    return job.linear?.identifier.startsWith("DRY-RUN-") ? undefined : job.linear?.identifier;
  }

  /**
   * Every PR needs its Linear issue, dry run or not: before a fix, a dry run's placeholder becomes a real issue (In
   * Progress, current cycle). The thread still hears nothing until the job goes live.
   */
  private async ensureRealIssue(job: PromptJob): Promise<void> {
    if (this.realLinear(job) || !this.config.LINEAR_API_KEY) return;
    const thread = ((await this.client.conversations.replies({ channel: job.channel, ts: job.rootTs, limit: 100 })).messages ??
      []) as ThreadMessage[];
    const linear = new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY, {
      log: (line) => console.log(`[autopilot] ${job.key} ${line}`),
    });
    const created = await linear.createInProgressIssue(job.title, await this.issueDescription(job, thread));
    job.linear = { identifier: created.identifier, url: created.url, action: "created" };
    this.jobs.save(job, `Linear issue ${created.identifier} created for the PR`);
  }

  /**
   * At startup: sends the jobs in AUTOPILOT_LIVE_JOBS live, then posts the drafts Felipe approved outside Slack
   * (AUTOPILOT_APPROVED_JOBS, for live jobs still awaiting approval). Each happens once: the job's state moves on.
   */
  private async promoteConfiguredJobs(): Promise<void> {
    const sayFor = (job: PromptJob) => (message: string) => this.tellFelipe(message, job.approvalTs ?? job.noticeTs ?? job.requestTs);
    for (const key of this.config.AUTOPILOT_LIVE_JOBS) {
      const job = this.jobs.get(key);
      if (!job || job.mode === "live") continue;
      await this.goLive(job, sayFor(job)).catch((error) => console.error(`[autopilot] couldn't send ${key} live`, error));
    }
    for (const key of this.config.AUTOPILOT_APPROVED_JOBS) {
      const job = this.jobs.get(key);
      if (!job || this.isDry(job) || job.state !== "awaiting_approval" || !job.questionsText) continue;
      try {
        await this.postQuestions(job, job.questionsText, false);
        await sayFor(job)(`Posted ✅ <${job.permalink}|in the thread> (approved outside Slack). I'll ping them if there's no answer in a day.`);
      } catch (error) {
        console.error(`[autopilot] couldn't post the approved questions for ${key}`, error);
      }
    }
  }

  /**
   * Takes one dry-run job live: acks the thread, links or creates its Linear issue for real, then picks up where
   * the dry run stopped (posts approved questions, restarts a blocked fix). Other jobs stay in dry-run.
   */
  private async goLive(job: PromptJob, say: (message: string) => Promise<unknown>): Promise<void> {
    if (!this.isDry(job)) {
      await say("This one is already live.");
      return;
    }
    job.mode = "live";
    this.jobs.save(job, "sent live by Felipe");
    await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs, text: AUTOPILOT_ACK_TEXT });
    const thread = ((await this.client.conversations.replies({ channel: job.channel, ts: job.rootTs, limit: 100 })).messages ??
      []) as ThreadMessage[];
    job.linear = await this.linkLinear(job, thread);
    this.jobs.save(job, `linear ${job.linear.action} ${job.linear.identifier}`);
    const linear = `<${job.linear.url}|${job.linear.identifier}> (${job.linear.action})`;
    if (job.state === "questions_previewed" && job.questionsText) {
      await this.postQuestions(job, job.questionsText, false);
      await say(`🛠️ Live: ${linear}. Posted the questions <${job.permalink}|in the thread>; I'll ping them if there's no answer in a day.`);
    } else if (job.state === "fix_blocked" || job.state === "fix_previewed" || job.state === "ready_to_fix" || (job.state === "queued_fix" && !job.startedAt)) {
      await say(`🛠️ Live: ${linear}. Running the fix again; it waits for a free prod connection on your Mac.`);
      await this.queueFix(job, "sent live by Felipe");
    } else if (job.state === "awaiting_approval" || job.state === "failed") {
      await say(`🛠️ Live: ${linear}. No questions round now: running understand-issue again from evidence, then the fix.`);
      await this.reunderstand(job);
    } else {
      await say(`🛠️ Live: ${linear}. It's at *${job.state.replaceAll("_", " ")}*; next steps run for real.`);
    }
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
      // Dry-run holds back channel posts and Linear writes only: the fix still ships a real PR. understand-issue is
      // read-only either way.
      mode: step === "understand" ? "dry-run" : "live",
      channel: job.channel,
      channelName: job.channelName,
      rootTs: job.rootTs,
      linear: this.realLinear(job),
      branch: job.branch,
      ...(job.feedback?.items.length ? { feedbackIds: job.feedback.items.slice(0, 40).map((i) => i.id) } : {}),
      ...extra,
    };
    const what = {
      understand: `understand-issue on ${this.ref(job)}`,
      fix: `the fix (prod-issue-debug → evals → PR) on ${this.ref(job)}`,
      review: `/pr-code-review on the reviewer's comments (${request.reviewers ?? "reviewer"}) on <${job.pr?.url}|the PR> for ${this.ref(job)}`,
      greptile: `Greptile round ${job.greptile?.rounds ?? 1} (${request.greptileScore ?? "?"}/5) on <${job.pr?.url}|the PR> for ${this.ref(job)}`,
    }[step];
    // Slack silently drops metadata that is too large, and the worker only sees requests with metadata: the
    // context (answers, findings) goes in the thread as a file instead.
    const { context, ...payload } = request;
    const dm = await this.dm();
    const res = await this.client.chat.postMessage({
      channel: dm,
      text: `⏳ Queued for your Mac: ${what}`,
      metadata: { event_type: JOB_EVENT, event_payload: { ...payload, ...(context ? { contextInThread: true } : {}) } as unknown as Record<string, string> },
      unfurl_links: false,
    });
    if (context) await this.client.files.uploadV2({ channel_id: dm, thread_ts: res.ts!, filename: CONTEXT_FILE, content: context });
    const posted = await this.client.conversations.history({ channel: dm, latest: res.ts, inclusive: true, limit: 1, include_all_metadata: true });
    if (!posted.messages?.[0]?.metadata) {
      const error = `Slack dropped the ${step} request's metadata, so your Mac can't see it`;
      await this.notify(`⚠️ Couldn't queue ${what}.`, error);
      throw new Error(error);
    }
    job.requestTs = res.ts;
    job.startedAt = undefined;
    job.state = `queued_${step}`;
    this.jobs.save(job, `queued ${step}`);
  }

  /**
   * Once a job ends (live in prod, PR closed, stopped), the Mac deletes the prod data it pulled for it: the job
   * folder and the worktree's eval cases. Fire and forget: nothing waits on its result.
   */
  private async queueCleanup(job: PromptJob): Promise<void> {
    // A step request still waiting in the DM would run later anyway (e.g. after a pause): ❌ tells the worker to skip it.
    if (job.requestTs) {
      await this.client.reactions.add({ channel: await this.dm(), timestamp: job.requestTs, name: "x" }).catch(() => {});
    }
    const request: JobRequest = {
      key: job.key,
      step: "cleanup",
      channel: job.channel,
      channelName: job.channelName,
      rootTs: job.rootTs,
      worktree: job.fix?.worktree,
    };
    await this.client.chat
      .postMessage({
        channel: await this.dm(),
        text: `🧹 Queued for your Mac: delete the prod data pulled for ${this.ref(job)}`,
        metadata: { event_type: JOB_EVENT, event_payload: request as unknown as Record<string, string> },
        unfurl_links: false,
      })
      .catch((error) => console.error(`autopilot: couldn't queue cleanup for ${job.key}`, error));
  }

  /** Starts the fix: everything the worker needs to know about the issue goes in the request's context. */
  private freePrSlots(): number {
    return freePrSlots(this.jobs.list(), this.config.AUTOPILOT_MAX_OPEN_PRS);
  }

  private async queueFix(job: PromptJob, why: string): Promise<void> {
    job.state = "ready_to_fix";
    if (this.freePrSlots() <= 0) {
      if (!job.waitingForPrSlot) {
        job.waitingForPrSlot = true;
        this.jobs.save(job, `waiting for a PR slot (${this.config.AUTOPILOT_MAX_OPEN_PRS} open or fixing; ${why})`);
      }
      return;
    }
    job.waitingForPrSlot = undefined;
    this.jobs.save(job, `ready to fix (${why})`);
    await this.ensureRealIssue(job);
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
    // The worker marks the request ⚙️ when it starts: the board shows "running" from then on.
    const request = (replies.messages ?? [])[0] as { reactions?: { name?: string }[] } | undefined;
    if (!job.startedAt && request?.reactions?.some((r) => r.name === "gear")) {
      job.startedAt = new Date().toISOString();
      this.jobs.save(job, "started on your Mac");
    }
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
      job.state =
        step === "understand" ? "failed" : step === "fix" ? "fix_blocked" : step === "review" ? "review_blocked" : "greptile_blocked";
      job.error = result.error;
      this.jobs.save(job, `${step} failed: ${result.error}`);
      job.noticeTs = await this.notify(
        `⚠️ ${step} failed on your Mac: ${this.ref(job)}. Reply \`retry\` in this thread to run it again.`,
        `\`${result.error}\``,
      );
      this.jobs.save(job);
      return;
    }
    if ("understanding" in result) await this.onUnderstood(job, result.understanding);
    else if ("fix" in result) await this.onFixed(job, result.fix);
    else if ("review" in result) await this.onReviewHandled(job, result.review);
    else await this.onGreptileHandled(job, result.greptile, stepQueuedAt(job));
  }

  private async onUnderstood(job: PromptJob, u: Understanding): Promise<void> {
    job.understanding = u;
    this.absorbFeedback(job);
    if (u.stop) {
      await this.onFixed(job, {
        outcome: "not_reproduced",
        summary: u.summary,
        brief: u.brief,
        why: u.stop.why,
        stopKind: u.stop.kind,
        fixedBy: u.stop.fixedBy,
        evidence: "",
      });
      return;
    }
    if (u.questions.length === 0) {
      await this.notify(`🧠 Settled from evidence, starting the fix: ${this.ref(job)}`, u.summary);
      await this.queueFix(job, "settled from evidence");
      return;
    }
    const draft = renderQuestions(u, { reporterId: job.reporterId, ehr: job.ehr, feedback: job.feedback?.items });
    const ts = await this.notify(
      `📝 ${u.questions.length} question(s) to approve: ${this.ref(job)}. Reply in this thread: \`ok\`, \`skip\`, \`stop\` or your edited version.`,
      `*Draft for the thread:*\n${draft}\n\n*What I found:*\n${u.summary}`,
    );
    job.approvalTs = ts;
    job.questionsText = draft;
    job.state = "awaiting_approval";
    this.jobs.save(job, `drafted ${u.questions.length} questions`);
  }

  /**
   * Felipe's reply in the DM thread of one of the job's messages (question draft, a notice, a queued step).
   * Returns false when the thread isn't the autopilot's.
   */
  async onApprovalReply(threadTs: string, text: string): Promise<boolean> {
    const job = this.jobs.list().find((j) => [j.approvalTs, j.noticeTs, j.requestTs].includes(threadTs));
    if (!job) return false;
    const say = (message: string) => this.tellFelipe(message, threadTs);
    await this.handleReply(job, text, say);
    return true;
  }

  /**
   * A button on the board: the same words as a DM reply (ok, skip, stop, retry, live, or edited questions). Felipe's
   * DM thread for the job gets the request and the answers too, so Slack keeps the record. Returns the answers.
   */
  async act(key: string, text: string): Promise<string[] | undefined> {
    const job = this.jobs.get(key);
    if (!job) return undefined;
    const threadTs = job.approvalTs ?? job.noticeTs ?? job.requestTs;
    const said: string[] = [];
    const word = text.trim().length <= 20 && !text.includes("\n");
    await this.tellFelipe(word ? `🖱️ From the board: \`${text.trim()}\`` : "🖱️ From the board: edited questions", threadTs);
    await this.handleReply(job, text, async (message) => {
      said.push(message);
      return this.tellFelipe(message, threadTs);
    });
    return said;
  }

  private async handleReply(job: PromptJob, text: string, say: (message: string) => Promise<unknown>): Promise<void> {
    const answer = text.trim();
    const mark = answer.match(MARK_WORDS);
    if (mark) {
      await this.markStop(job, mark[1]!.toLowerCase() as StopKind, mark[2]?.trim() || undefined, say);
      return;
    }
    if (RETRY_WORDS.test(answer)) {
      await this.retry(job, say);
      return;
    }
    if (LIVE_WORDS.test(answer)) {
      await this.goLive(job, say);
      return;
    }
    if (job.state !== "awaiting_approval") {
      if (STOP_WORDS.test(answer) && FIXABLE_LATER.includes(job.state)) {
        job.state = "stopped";
        this.jobs.save(job, "stopped by Felipe");
        await this.queueCleanup(job);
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
      } else if (STOP_WORDS.test(answer)) {
        job.state = "stopped";
        this.jobs.save(job, "stopped by Felipe");
        await this.queueCleanup(job);
        await say("Stopped 🛑 I won't touch this one again.");
      } else {
        await say(`It's at *${job.state.replaceAll("_", " ")}* now. Here I understand \`retry\` (after a failure) and \`stop\`.`);
      }
      return;
    }
    if (STOP_WORDS.test(answer)) {
      job.state = "stopped";
      this.jobs.save(job, "stopped by Felipe");
      await this.queueCleanup(job);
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
        this.isDry(job)
          ? `🧪 Dry run: would post ${edited ? "your version" : "the draft"} in the thread. Nothing was sent.`
          : `Posted ✅ <${job.permalink}|in the thread>. I'll ping them if there's no answer in a day.`,
      );
    }
  }

  /** Runs the failed or stopped step again. */
  private async retry(job: PromptJob, say: (message: string) => Promise<unknown>): Promise<void> {
    job.error = undefined;
    job.blocked = undefined;
    if (job.state === "failed" || job.state === "awaiting_approval" || job.state === "questions_posted") {
      await say("Running understand-issue again, settling open points from evidence 🔁");
      await this.reunderstand(job);
    } else if (job.state === "fix_blocked" || job.state === "fix_previewed" || job.state === "ready_to_fix" || (job.state === "queued_fix" && !job.startedAt)) {
      await say("Running the fix again 🔁");
      await this.queueFix(job, "retried by Felipe");
    } else if (job.state === "greptile_blocked" && job.pr) {
      await say("Running another Greptile round 🔁");
      job.greptile = { ...(job.greptile ?? { requestedAt: new Date().toISOString() }), rounds: (job.greptile?.rounds ?? 0) + 1 };
      await this.queueStep(job, "greptile", { prUrl: job.pr.url, worktree: job.fix?.worktree, greptileScore: job.greptile.score });
    } else if (job.state === "review_blocked" && job.pr) {
      // A blocked conflict round runs again as a conflict round: autoMerge won't queue one for the same head twice.
      const conflict = Boolean(job.pr.conflictHead);
      await say(conflict ? "Resolving the merge conflict again 🔁" : "Answering the reviewer again 🔁");
      if (conflict) await this.queueReview(job, job.review?.resumeState ?? "ready_for_review", "merge conflict with main", { conflict: true });
      else await this.queueReview(job, job.review?.resumeState ?? "pr_open", "the reviewer");
    } else {
      await say(`Nothing to retry: it's at *${job.state.replaceAll("_", " ")}*.`);
    }
  }

  /** Drops the old understanding and its question draft (questions are no longer asked) and runs understand again. */
  private async reunderstand(job: PromptJob): Promise<void> {
    job.understanding = undefined;
    job.questionsText = undefined;
    job.approvalTs = undefined;
    this.jobs.save(job, "understand again from evidence");
    await this.queueStep(job, "understand");
  }

  private async postQuestions(job: PromptJob, text: string, edited: boolean): Promise<void> {
    job.questionsText = text;
    if (this.isDry(job)) {
      job.state = "questions_previewed";
      this.jobs.save(job, `questions previewed${edited ? " (edited)" : ""}`);
      return;
    }
    // A feedback job has no thread yet: its questions open one in the feedback channel.
    const res = await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs || undefined, text });
    if (!job.rootTs && res.ts) await this.openThread(job, res.ts);
    job.questionsTs = res.ts;
    job.questionsPostedAt = new Date().toISOString();
    job.state = "questions_posted";
    this.jobs.save(job, `questions posted${edited ? " (Felipe's edit)" : ""}`);
  }

  /** A message in a channel thread: records the reporter's answers to our questions. */
  async onThreadMessage(msg: { channel: string; threadTs?: string; user: string; ts: string; text: string }): Promise<void> {
    if (!msg.threadTs) return;
    const job =
      this.jobs.get(`${msg.channel}-${msg.threadTs}`) ??
      this.jobs.list().find((j) => j.feedback && j.channel === msg.channel && j.rootTs === msg.threadTs);
    if (!job || msg.user === this.botUserId()) return;
    // The reporter says an "already fixed" issue still happens: Felipe looks again.
    if (job.fix?.toldFixedTs && Number(msg.ts) > Number(job.fix.toldFixedTs)) {
      this.jobs.save(job, "reporter says it still happens");
      await this.notify(`🔁 The reporter says it still happens: ${this.ref(job)}. Reply \`retry\` here to run the fix again.`, `> ${msg.text.slice(0, 3000).replace(/\n/g, "\n> ")}`);
      return;
    }
    // The EHR owners who answer feedback questions are team members themselves; only Felipe's replies don't count.
    const ignored = job.feedback ? this.config.ALLOWED_SLACK_USER_IDS : this.teamIds;
    if (ignored.includes(msg.user)) return;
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
    job.noticeTs = await this.notify(
      `💬 Answered: ${this.ref(job)}. The fix starts after 10 quiet minutes; reply \`stop\` here to hold it.`,
      `> ${msg.text.slice(0, 3000).replace(/\n/g, "\n> ")}`,
    );
    this.jobs.save(job);
  }

  private async onFixed(job: PromptJob, fix: FixOutcome): Promise<void> {
    job.fix = { summary: fix.summary, brief: fix.brief, evidence: fix.evidence, worktree: fix.worktree, stopKind: fix.stopKind, fixedBy: fix.fixedBy };
    job.blocked = undefined;
    if (fix.branch) job.branch = fix.branch;
    const pr = fix.prUrl ? parsePrUrl(fix.prUrl) : undefined;
    if (fix.outcome === "pr_opened" && pr) {
      job.pr = pr;
      job.greptile = { rounds: 0, requestedAt: stepQueuedAt(job) };
      job.state = "pr_open";
      this.jobs.save(job, `PR opened ${pr.url}`);
      job.noticeTs = await this.notify(`🚀 <${pr.url}|PR #${pr.number}> opened: ${this.ref(job)}`, `${fix.summary}\n\n*Evidence:*\n${fix.evidence}`);
      this.jobs.save(job);
      return;
    }
    if (fix.outcome === "ready_no_pr") {
      job.state = "fix_previewed";
      this.jobs.save(job, "fix ready (dry run, not pushed)");
      job.noticeTs = await this.notify(
        `🧪 Fix green, not pushed: ${this.ref(job)}`,
        `${fix.summary}\n\n*Evidence:*\n${fix.evidence}${fix.worktree ? `\n\nWorktree: \`${fix.worktree}\`` : ""}`,
      );
      this.jobs.save(job);
      return;
    }
    job.state = "fix_blocked";
    job.blocked = fix.why ?? STOPPED_WHY[fix.outcome];
    this.jobs.save(job, `fix stopped: ${fix.outcome}${fix.stopKind ? ` (${fix.stopKind})` : ""}`);
    await this.tellReporterFixed(job);
    job.noticeTs = await this.notify(
      `🛑 Fix stopped (${fix.outcome.replaceAll("_", " ")}): ${this.ref(job)}. Reply \`retry\` in this thread to run it again.`,
      `${fix.summary}${fix.evidence ? `\n\n*Evidence:*\n${fix.evidence}` : ""}${fix.worktree ? `\n\nWorktree: \`${fix.worktree}\`` : ""}`,
    );
    this.jobs.save(job);
  }

  /**
   * Main already fixes the reported problem: says so once in the reporter's thread and asks them to reply if a new
   * chart still shows it. Feedback jobs without a thread get nothing.
   */
  private async tellReporterFixed(job: PromptJob): Promise<void> {
    const fix = job.fix;
    if (fix?.stopKind !== "already_fixed" || fix.toldFixedTs || !job.rootTs || this.isDry(job)) return;
    const by = fix.fixedBy ? ` by ${fix.fixedBy}` : "";
    const res = await this.client.chat.postMessage({
      channel: job.channel,
      thread_ts: job.rootTs,
      text: `This should already be fixed${by}. The charts in this report were filled before that change went out. If a newer chart still shows it, reply here and we'll take another look.`,
    });
    fix.toldFixedTs = res.ts;
    this.jobs.save(job, "told the reporter it's already fixed");
  }

  /** A board command: `mark <kind> [fixed by]` sorts a stopped fix by hand (see STOP_KINDS). */
  private async markStop(job: PromptJob, kind: StopKind, fixedBy: string | undefined, say: (message: string) => Promise<unknown>): Promise<void> {
    if (job.state !== "fix_blocked" || !job.fix) {
      await say(`Only a stopped fix can be marked; it's at *${job.state.replaceAll("_", " ")}*.`);
      return;
    }
    job.fix.stopKind = kind;
    if (fixedBy) job.fix.fixedBy = fixedBy;
    this.jobs.save(job, `marked ${kind}`);
    await this.tellReporterFixed(job);
    await say(`Marked *${kind.replaceAll("_", " ")}*${job.fix.toldFixedTs ? ", and told the reporter" : ""}.`);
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
    // Greptile often answers within seconds of the "@greptile" comment, before the Mac's result even reaches us, so
    // round 0 takes any verdict on the PR and later rounds take any verdict since that round was queued.
    const verdict = latestGreptileVerdict(comments, g.rounds === 0 ? new Date(0).toISOString() : g.requestedAt);
    if (!verdict || verdict.at === g.scoredAt) return;
    g.score = verdict.score;
    g.scoredAt = verdict.at;
    if (verdict.score === 5) {
      job.state = "ready_for_review";
      this.jobs.save(job, "greptile 5/5");
      await this.tellFelipe(`✅ Greptile 5/5 on <${job.pr.url}|the PR> for ${this.ref(job)}. Ready for Nico's review.`);
    } else if (g.rounds >= MAX_GREPTILE_ROUNDS) {
      job.state = "greptile_blocked";
      job.blocked = `Greptile is still ${verdict.score}/5 after ${g.rounds} rounds.`;
      this.jobs.save(job, `greptile ${verdict.score}/5 after ${g.rounds} rounds`);
      job.noticeTs = await this.notify(
        `⚠️ Greptile still ${verdict.score}/5 after ${g.rounds} rounds on <${job.pr.url}|the PR>: ${this.ref(job)}. Reply \`retry\` here for one more round.`,
      );
      this.jobs.save(job);
    } else {
      g.rounds += 1;
      await this.queueStep(job, "greptile", { prUrl: job.pr.url, worktree: job.fix?.worktree, greptileScore: verdict.score });
    }
  }

  private async onGreptileHandled(job: PromptJob, result: GreptileOutcome, at: string): Promise<void> {
    if (result.outcome === "blocked" || !job.greptile) {
      job.state = "greptile_blocked";
      job.blocked = result.why ?? firstSentence(result.summary);
      this.jobs.save(job, "greptile round blocked");
      job.noticeTs = await this.notify(
        `⚠️ Greptile round needs you on <${job.pr?.url}|the PR>: ${this.ref(job)}. Reply \`retry\` here to run another round.`,
        result.summary,
      );
      this.jobs.save(job);
      return;
    }
    job.greptile.requestedAt = at;
    job.greptile.polledAt = undefined;
    job.state = "pr_open";
    this.jobs.save(job, `greptile round ${job.greptile.rounds} pushed`);
    await this.notify(`🔁 Greptile round ${job.greptile.rounds} pushed, review requested again: ${this.ref(job)}`, result.summary);
  }

  private async github<T>(pathname: string, init?: { method: string; body: unknown }): Promise<T> {
    const res = await fetch(`https://api.github.com/${pathname}`, {
      method: init?.method ?? "GET",
      headers: { Authorization: `Bearer ${this.config.GH_TOKEN}`, Accept: "application/vnd.github+json" },
      ...(init ? { body: JSON.stringify(init.body) } : {}),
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
    const data = await this.github<{
      state: string;
      merged: boolean;
      merge_commit_sha: string | null;
      merged_at: string | null;
      head: { sha: string };
    }>(`repos/${pr.repo}/pulls/${pr.number}`);
    if (data.merged && data.merge_commit_sha && data.merged_at) {
      pr.mergeSha = data.merge_commit_sha;
      pr.mergedAt = data.merged_at;
      pr.checkedAt = undefined;
      job.state = "merged";
      this.jobs.save(job, `merged ${data.merge_commit_sha.slice(0, 8)}`);
      await this.tellFelipe(`🔀 <${pr.url}|The PR> for ${this.ref(job)} is merged. I'll tell the reporter once it's live in prod.`);
    } else if (data.state === "closed") {
      if (await this.followReplacement(job, data.head.sha)) return;
      job.state = "pr_closed";
      this.jobs.save(job, "PR closed without merging");
      await this.queueCleanup(job);
      await this.tellFelipe(`🚫 <${pr.url}|The PR> for ${this.ref(job)} was closed without merging. I'm leaving the thread and Linear as they are.`);
    }
  }

  /**
   * An approved PR at Greptile 5/5 merges itself: threads the approval answered get resolved, a branch behind main
   * is updated through GitHub (a merge from main, not a push of new work), and once checks pass it merges.
   */
  /** A blocked conflict round that Felipe settled by hand: a new head that merges cleanly puts the card back. */
  private async conflictFixedByHand(job: PromptJob): Promise<void> {
    const pr = job.pr!;
    const data = await this.mergeData(pr.repo, pr.number);
    if (data.headRefOid === pr.conflictHead || data.mergeStateStatus === "DIRTY") return;
    const me = (this.ghLogin ??= (await this.github<{ login: string }>("user")).login);
    pr.conflictHead = undefined;
    job.blocked = undefined;
    job.state = job.review?.resumeState ?? "ready_for_review";
    this.syncReapproval(job, data, me);
    this.jobs.save(job, "merge conflict resolved by hand");
  }

  private async autoMerge(job: PromptJob): Promise<void> {
    const pr = job.pr;
    if (!pr) return;
    const me = (this.ghLogin ??= (await this.github<{ login: string }>("user")).login);
    const data = await this.mergeData(pr.repo, pr.number);
    const step = mergeStep(data, me);
    const warn = async (reason: string, text: string) => {
      if (pr.mergeWarned === reason) return;
      pr.mergeWarned = reason;
      this.jobs.save(job);
      await this.tellFelipe(text);
    };
    this.syncReapproval(job, data, me);
    if (step.kind === "wait") {
      // An update from main that cost the approval: say so once, since a person has to approve again.
      if (step.why === "not_approved" && pr.branchUpdatedAt && data.reviews.nodes.some((r) => r.state === "DISMISSED")) {
        await warn("dismissed", `⚠️ Updating <${pr.url}|the PR> with main dismissed its approval: ${this.ref(job)} needs approving again.`);
      }
      return;
    }
    if (step.kind === "resolve") {
      for (const id of step.threadIds) await this.graphql(`mutation ($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`, { id });
      this.jobs.save(job, `resolved ${step.threadIds.length} answered review thread(s)`);
    } else if (step.kind === "update") {
      await this.github(`repos/${pr.repo}/pulls/${pr.number}/update-branch`, { method: "PUT", body: { expected_head_sha: data.headRefOid } });
      pr.branchUpdatedAt = new Date().toISOString();
      this.jobs.save(job, "approved: updated the branch with main");
    } else if (step.kind === "merge") {
      await this.github(`repos/${pr.repo}/pulls/${pr.number}/merge`, { method: "PUT", body: { merge_method: "merge", sha: data.headRefOid } });
      this.jobs.save(job, "approved: merged");
      pr.checkedAt = undefined; // the next tick sees the merge and starts waiting on the deploy
    } else if (step.kind === "conflict" && pr.conflictHead !== data.headRefOid) {
      // Resolving means a push, and a push dismisses the approval: the reviewer approves again, then it merges.
      pr.conflictHead = data.headRefOid;
      pr.needsReapproval = true;
      await this.queueReview(job, "ready_for_review", "merge conflict with main", { conflict: true });
      await this.tellFelipe(
        `🔀 <${pr.url}|The PR> for ${this.ref(job)} is approved but conflicts with main. Your Mac is merging main in; the push dismisses the approval, so it needs approving again before it merges.`,
      );
    }
  }

  /** Keeps the "Needs re-review" flag in step with GitHub: a dismissed approval and no current one. */
  private syncReapproval(job: PromptJob, data: ReviewData, me: string): void {
    if (!job.pr) return;
    const { approvedAt, dismissed } = approvalState(data, me);
    const needs = !approvedAt && dismissed;
    if (Boolean(job.pr.needsReapproval) === needs) return;
    job.pr.needsReapproval = needs;
    this.jobs.save(job, needs ? "approval dismissed: needs re-review" : "approved again");
  }

  /** What auto-merge needs: approval, merge state, head commit, threads and reviews. */
  private async mergeData(repo: string, number: number): Promise<MergeData> {
    const [owner, name] = repo.split("/");
    const data = await this.graphql<{ repository?: { pullRequest?: MergeData } }>(
      `query ($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewDecision mergeStateStatus headRefOid
          reviewThreads(first: 100) { nodes { id isResolved comments(first: 50) { nodes { author { login __typename } createdAt } } } }
          reviews(last: 50) { nodes { author { login __typename } state body submittedAt } }
        } } }`,
      { owner, name, number },
    );
    const pull = data.repository?.pullRequest;
    if (!pull) throw new Error("GitHub GraphQL: no pull request in the answer");
    return pull;
  }

  private async graphql<T = unknown>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.config.GH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`GitHub GraphQL: ${body.errors[0]!.message}`);
    return body.data as T;
  }

  /**
   * Every 5 minutes on an open PR: unresolved review feedback from a person (not a bot, not Felipe) newer than the last
   * round queues /pr-code-review on the Mac, which fixes or answers it and pushes.
   */
  private async pollReviews(job: PromptJob): Promise<void> {
    const pr = job.pr;
    if (!pr) return;
    const r = (job.review ??= { rounds: 0 });
    if (r.polledAt && Date.now() - Date.parse(r.polledAt) < PR_POLL_MS) return;
    r.polledAt = new Date().toISOString();
    this.jobs.save(job);
    const me = (this.ghLogin ??= (await this.github<{ login: string }>("user")).login);
    const data = await this.reviewData(pr.repo, pr.number);
    this.syncReapproval(job, data, me);
    const feedback = pendingReviewFeedback(data, me);
    if (!feedback || (r.handledAt && feedback.latestAt <= r.handledAt)) return;
    await this.queueReview(job, job.state, feedback.reviewers.join(", "));
  }

  private async queueReview(job: PromptJob, resumeState: JobState, reviewers: string, extra: Partial<JobRequest> = {}): Promise<void> {
    const r = (job.review ??= { rounds: 0 });
    r.rounds += 1;
    r.resumeState = resumeState;
    await this.queueStep(job, "review", { prUrl: job.pr?.url, worktree: job.fix?.worktree, reviewers, ...extra });
    r.handledAt = stepQueuedAt(job);
    this.jobs.save(job);
  }

  private async onReviewHandled(job: PromptJob, result: GreptileOutcome): Promise<void> {
    const r = (job.review ??= { rounds: 1 });
    if (result.outcome === "skipped") {
      // Nothing was asked, so nothing was pushed: the job goes back to where it was, approval intact.
      job.state = r.resumeState ?? "ready_for_review";
      this.jobs.save(job, "review round skipped: nothing to answer");
      return;
    }
    if (result.outcome === "blocked") {
      job.state = "review_blocked";
      job.blocked = result.why ?? firstSentence(result.summary);
      this.jobs.save(job, "review round blocked");
      job.noticeTs = await this.notify(
        `⚠️ The reviewer's comments on <${job.pr?.url}|the PR> need you: ${this.ref(job)}. Reply \`retry\` here to run another round.`,
        result.summary,
      );
      this.jobs.save(job);
      return;
    }
    // The round pushed and asked Greptile again, so the job goes back to waiting on its score. A push on an approved
    // PR dismisses the approval: the card moves to "Needs re-review".
    if (job.pr) {
      const me = (this.ghLogin ??= (await this.github<{ login: string }>("user")).login);
      const data = await this.mergeData(job.pr.repo, job.pr.number).catch(() => undefined);
      if (data?.reviews.nodes.some((rv) => rv.state === "DISMISSED" && isPerson(rv.author, me))) job.pr.needsReapproval = true;
    }
    job.state = "pr_open";
    job.greptile = { ...(job.greptile ?? { rounds: 1 }), requestedAt: stepQueuedAt(job), polledAt: undefined };
    this.jobs.save(job, `review round ${r.rounds} done`);
    await this.notify(`💬 Answered the reviewer on <${job.pr?.url}|the PR>: ${this.ref(job)}`, result.summary);
  }

  /** Unresolved review threads and review bodies on the PR, with who wrote each comment and when. */
  private async reviewData(repo: string, number: number): Promise<ReviewData> {
    const [owner, name] = repo.split("/");
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.config.GH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query ($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100) { nodes { isResolved comments(first: 50) { nodes { author { login __typename } createdAt } } } }
            reviews(last: 50) { nodes { author { login __typename } state body submittedAt } }
          } } }`,
        variables: { owner, name, number },
      }),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL: HTTP ${res.status}`);
    const data = (await res.json()) as { data?: { repository?: { pullRequest?: ReviewData } } };
    const pull = data.data?.repository?.pullRequest;
    if (!pull) throw new Error("GitHub GraphQL: no pull request in the answer");
    return pull;
  }

  /**
   * A PR closed because its branch moved (say, renamed to the Linear branch) usually has a replacement: an open PR
   * on the same commit. The job follows it, and takes its Linear issue from the branch name if it has none.
   */
  private async followReplacement(job: PromptJob, headSha: string): Promise<boolean> {
    const pr = job.pr;
    if (!pr) return false;
    const pulls = await this.github<{ number: number; html_url: string; state: string; head: { ref: string } }[]>(
      `repos/${pr.repo}/commits/${headSha}/pulls`,
    );
    const next = pulls.find((p) => p.state === "open" && p.number !== pr.number);
    if (!next) return false;
    job.pr = { url: next.html_url, number: next.number, repo: pr.repo };
    job.branch = next.head.ref;
    const issue = linearIdFromBranch(next.head.ref);
    if (issue && !this.realLinear(job)) {
      job.linear = { identifier: issue, url: `https://linear.app/issue/${issue}`, action: "created" };
    }
    this.jobs.save(job, `PR moved to ${next.html_url}`);
    await this.tellFelipe(`↪️ <${pr.url}|PR #${pr.number}> for ${this.ref(job)} was replaced by <${next.html_url}|#${next.number}>. Following that one.`);
    return true;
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
    // A merged fix is real, so the loop closes for real in dry run too: the reporter hears it and Linear moves to Done.
    // Feedback jobs post only when they opened a thread for questions; otherwise nobody in Slack is waiting on them.
    const told = Boolean(job.rootTs);
    if (told) await this.client.chat.postMessage({ channel: job.channel, thread_ts: job.rootTs, text: `${this.tags(job)}${FIXED_TEXT}` });
    const notes: string[] = [];
    const linear = this.realLinear(job);
    if (linear && this.config.LINEAR_API_KEY) {
      await new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY)
        .moveToDone(linear)
        .catch((error) => notes.push(`⚠️ Couldn't move ${linear} to Done: ${error instanceof Error ? error.message : String(error)}`));
    }
    job.state = "closed";
    this.jobs.save(job, told ? "live in prod, reporter told, Linear Done" : "live in prod, Linear Done");
    await this.queueCleanup(job);
    const did = [told && "Told the reporter", linear && `moved ${linear} to Done`].filter(Boolean).join(" and ");
    await this.tellFelipe(
      [`🎉 <${job.pr?.url}|The fix> for ${this.ref(job)} is live in prod.${did ? ` ${did.charAt(0).toUpperCase()}${did.slice(1)}.` : ""}`, ...notes].join("\n"),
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
        text: `${this.tags(job)}friendly ping on the questions above when you get a chance 🙏`,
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
  private async linkLinear(job: PromptJob, thread: ThreadMessage[]) {
    if (!this.config.LINEAR_API_KEY) throw new Error("LINEAR_API_KEY is not set");
    const linear = new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY, {
      dryRun: this.isDry(job),
      log: (line) => console.log(`[autopilot] ${job.key} ${line}`),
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

  /** One short DM line: channel, who reported it and what, linked to the thread (and the Linear issue when real). */
  /** Who a job's channel messages tag: the EHR's owners for feedback, the reporter for a Slack thread. */
  private tags(job: PromptJob): string {
    if (job.feedback && !job.reporterId) return ownerTags(job.ehr);
    return job.reporterId ? `<@${job.reporterId}> ` : "";
  }

  private async openThread(job: PromptJob, ts: string): Promise<void> {
    job.rootTs = ts;
    job.permalink =
      (await this.client.chat.getPermalink({ channel: job.channel, message_ts: ts }).catch(() => null))?.permalink ?? "";
  }

  /**
   * Reads the feedback batches the Mac worker posts in the DM (ids and names only, never the feedback text) and turns
   * them into one job per form field, or adds them to the job already on that field. 📥 marks a batch as read.
   */
  private async ingestFeedback(): Promise<void> {
    const dm = await this.dm();
    const history = await this.client.conversations.history({
      channel: dm,
      oldest: String(Date.now() / 1000 - 14 * 24 * 3600),
      limit: 200,
      include_all_metadata: true,
    });
    type Batch = { ts?: string; metadata?: { event_type?: string }; reactions?: { name?: string }[] };
    type FileRef = { name?: string; url_private_download?: string; url_private?: string };
    const batches = ((history.messages ?? []) as Batch[])
      .filter((m) => m.metadata?.event_type === FEEDBACK_EVENT && !m.reactions?.some((r) => r.name === "inbox_tray"))
      .reverse();
    for (const batch of batches) {
      if (!batch.ts) continue;
      // The worker uploads the batch file in the message's thread.
      const replies = await this.client.conversations.replies({ channel: dm, ts: batch.ts, limit: 20 });
      const file = (replies.messages ?? [])
        .flatMap((m) => ((m as { files?: FileRef[] }).files ?? []))
        .find((f) => f.name === FEEDBACK_FILE);
      const url = file?.url_private_download ?? file?.url_private;
      if (!url) continue;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${this.config.SLACK_BOT_TOKEN}` } });
      if (!res.ok) throw new Error(`couldn't download the feedback batch (HTTP ${res.status})`);
      const items = ((await res.json()) as FeedbackItem[]).filter((i) => ["axxess", "netsmart", "kantime"].includes(i.ehr));
      const plan = planFeedback(items, this.jobs.list(), Date.now());
      for (const join of plan.joins) {
        const job = this.jobs.get(join.key);
        if (!job) continue;
        job.feedback = { items: [...(job.feedback?.items ?? []), ...join.items], priority: job.feedback?.priority ?? "new" };
        this.jobs.save(job, `${join.items.length} more feedback`);
      }
      for (const create of plan.creates) this.createFeedbackJob(create.items, create.priority);
      await this.client.reactions.add({ channel: dm, timestamp: batch.ts, name: "inbox_tray" }).catch(() => {});
      if (plan.creates.length || plan.joins.length) {
        await this.tellFelipe(
          `📥 Form review feedback: ${plan.creates.length} new field job(s) (${plan.creates.filter((c) => c.priority === "backlog").length} backlog), ${plan.joins.reduce((n, j) => n + j.items.length, 0)} feedback added to jobs already on their field.`,
        );
      }
    }
  }

  private createFeedbackJob(items: FeedbackItem[], priority: "new" | "backlog"): PromptJob {
    const first = items[0]!;
    let key = `fb-${first.formId}-${first.fieldId}`;
    for (let n = 2; this.jobs.get(key); n++) key = `fb-${first.formId}-${first.fieldId}-${n}`;
    const now = new Date().toISOString();
    return this.jobs.save(
      {
        key,
        channel: this.config.AUTOPILOT_FEEDBACK_CHANNEL,
        channelName: this.config.AUTOPILOT_FEEDBACK_CHANNEL_NAME,
        rootTs: "",
        permalink: "",
        ehr: first.ehr,
        title: `${first.formName}: ${first.fieldLabel || first.fieldKey}`,
        reason: "Form review feedback",
        // Felipe approves every question message, so feedback jobs post as soon as he does.
        mode: "live",
        state: "backlog",
        feedback: { items, priority },
        createdAt: now,
        updatedAt: now,
        log: [],
      },
      `from ${items.length} form review feedback (${priority})`,
    );
  }

  /** Starts the next waiting feedback job when the Mac has room: its Linear issue, then understand-issue. */
  private async startFeedbackJob(): Promise<void> {
    const job = nextFeedbackJob(this.jobs.list());
    if (!job?.feedback) return;
    job.state = "picked_up";
    this.jobs.save(job, "started");
    try {
      if (!this.config.LINEAR_API_KEY) throw new Error("LINEAR_API_KEY is not set");
      const created = await new LinearClient(this.config.LINEAR_API_KEY, this.config.LINEAR_TEAM_KEY).createInProgressIssue(
        `${job.title} (form review feedback)`,
        feedbackIssueDescription(job.feedback.items),
      );
      job.linear = { identifier: created.identifier, url: created.url, action: "created" };
      job.state = "linked";
      this.jobs.save(job, `linear created ${created.identifier}`);
    } catch (error) {
      job.state = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      this.jobs.save(job, `failed: ${job.error}`);
    }
    await this.report(job);
    if (job.state === "linked") await this.queueStep(job, "understand");
  }

  /**
   * A Slack report whose understand-issue named form fields takes over the feedback waiting on them, so the same
   * field isn't worked twice; the feedback's owners are told when it's fixed.
   */
  private absorbFeedback(job: PromptJob): void {
    const fields = job.understanding?.fields ?? [];
    if (job.feedback || fields.length === 0) return;
    for (const waiting of this.jobs.list().filter((j) => j.state === "backlog" && j.feedback)) {
      const items = waiting.feedback!.items;
      if (!fields.some((f) => items.some((i) => i.formKey === f.formKey && i.fieldKey === f.fieldKey))) continue;
      job.feedback = { items: [...((job as PromptJob).feedback?.items ?? []), ...items], priority: "new" };
      waiting.state = "stopped";
      this.jobs.save(waiting, `merged into ${job.key}`);
      this.jobs.save(job, `took over ${items.length} feedback from ${waiting.key}`);
    }
  }

  private async report(job: PromptJob): Promise<void> {
    const who = job.feedback ? "form review feedback" : job.reporterId ? await this.userName(job.reporterId) : "someone";
    const linear = this.realLinear(job) && job.linear ? ` · <${job.linear.url}|${job.linear.identifier}>` : "";
    const title = job.permalink ? `<${job.permalink}|${job.title}>` : job.title;
    const line = `${this.isDry(job) ? "🧪" : "🛠️"} <#${job.channel}> · ${who}: ${title}${linear}`;
    await this.tellFelipe(job.state === "failed" ? `${line}\n⚠️ \`${job.error}\`` : line);
  }
}

/** The Linear description for a feedback job: field, form, counts and charts. No feedback text or values (PHI). */
export function feedbackIssueDescription(items: FeedbackItem[]): string {
  const first = items[0]!;
  const count = (action: string) => items.filter((i) => i.action === action).length;
  const charts = [...new Set(items.map((i) => chartUrl(i)).filter(Boolean))].slice(0, 10);
  return [
    `Form review feedback on **${first.fieldLabel || first.fieldKey}** (\`${first.fieldKey}\`) in **${first.formName}** (\`${first.formKey}\`).`,
    "",
    `${items.length} feedback: ${count("reject")} rejected, ${count("missing_value")} missing value, ${count("comment")} comment.`,
    "",
    ...charts.map((url, i) => `- [Chart ${i + 1}](${url})`),
    "",
    `Feedback ids (prod field_feedback): ${items.map((i) => i.id).join(", ")}`,
    "",
    "Picked up by parcerito's prompt autopilot from form review feedback.",
  ].join("\n");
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
      : "(no questions were asked: work from the decisions understand-issue settled from evidence, in evidence.md)";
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

/** Open autopilot PRs plus fixes queued or running, against the cap (AUTOPILOT_MAX_OPEN_PRS). */
export function freePrSlots(jobs: PromptJob[], max: number): number {
  return max - jobs.filter((j) => j.state === "queued_fix" || (j.pr && OPEN_PR_STATES.includes(j.state))).length;
}

/** `https://github.com/getlimeai/backend/pull/1797` → repo + number. */
export function parsePrUrl(url: string): { url: string; repo: string; number: number } | undefined {
  const match = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  return match ? { url, repo: match[1]!, number: Number(match[2]) } : undefined;
}

interface ReviewAuthor {
  login: string;
  __typename: string;
}

export interface ReviewData {
  reviewThreads: { nodes: { isResolved: boolean; comments: { nodes: { author: ReviewAuthor | null; createdAt: string }[] } }[] };
  reviews: { nodes: { author: ReviewAuthor | null; state: string; body: string; submittedAt: string | null }[] };
}

const isPerson = (a: ReviewAuthor | null, me: string): a is ReviewAuthor =>
  Boolean(a) && a!.__typename === "User" && a!.login !== me && !/bot|greptile|linear/i.test(a!.login);

/**
 * What a person (not a bot, not Felipe) asked for and nobody answered yet: unresolved threads whose last comment is
 * theirs, plus CHANGES_REQUESTED or commented review bodies. Greptile has its own rounds.
 */
export function pendingReviewFeedback(data: ReviewData, me: string): { reviewers: string[]; latestAt: string } | undefined {
  const items: { login: string; at: string }[] = [];
  for (const thread of data.reviewThreads.nodes) {
    const last = thread.comments.nodes.at(-1);
    if (!thread.isResolved && last && isPerson(last.author, me)) items.push({ login: last.author.login, at: last.createdAt });
  }
  for (const review of data.reviews.nodes) {
    // An approval's body is the reviewer's summary ("Approved: the prompts agree…"), not a request: requests that
    // come with an approval are its inline threads, counted above.
    const body = review.body.trim();
    const asks = review.state === "CHANGES_REQUESTED" || (review.state === "COMMENTED" && body !== "");
    if (asks && review.submittedAt && isPerson(review.author, me)) items.push({ login: review.author.login, at: review.submittedAt });
  }
  if (items.length === 0) return undefined;
  return {
    reviewers: [...new Set(items.map((i) => `@${i.login}`))],
    latestAt: items.map((i) => i.at).sort().at(-1)!,
  };
}

export interface MergeData extends ReviewData {
  reviewDecision: string | null;
  mergeStateStatus: string;
  headRefOid: string;
  reviewThreads: { nodes: { id: string; isResolved: boolean; comments: { nodes: { author: ReviewAuthor | null; createdAt: string }[] } }[] };
}

/**
 * Each person's latest verdict: approvedAt is the newest standing approval (none if anyone requests changes);
 * dismissed says a push threw an approval away.
 */
export function approvalState(data: ReviewData, me: string): { approvedAt?: string; dismissed: boolean } {
  const latest = new Map<string, { state: string; at: string }>();
  for (const r of data.reviews.nodes) {
    if (!r.submittedAt || !isPerson(r.author, me) || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
    const prev = latest.get(r.author.login);
    if (!prev || r.submittedAt > prev.at) latest.set(r.author.login, { state: r.state, at: r.submittedAt });
  }
  const verdicts = [...latest.values()];
  const dismissed = data.reviews.nodes.some((r) => r.state === "DISMISSED" && isPerson(r.author, me));
  if (verdicts.some((v) => v.state === "CHANGES_REQUESTED")) return { dismissed };
  const approvedAt = verdicts.filter((v) => v.state === "APPROVED").map((v) => v.at).sort().at(-1);
  return { approvedAt, dismissed };
}

export type MergeStep =
  | { kind: "wait"; why: "not_approved" | "feedback" | "checks" }
  | { kind: "resolve"; threadIds: string[] }
  | { kind: "update" }
  | { kind: "merge" }
  | { kind: "conflict" };

/**
 * The next auto-merge step for an approved PR. Threads a person still waits on are left to the review step; threads
 * whose last word is ours or a bot's, from before the latest approval, count as answered and get resolved (the repo
 * requires resolved threads to merge).
 */
export function mergeStep(data: MergeData, me: string): MergeStep {
  // GitHub leaves reviewDecision empty while review threads are open, so the approval comes from the reviews: each
  // person's latest verdict, where a dismissed approval doesn't count.
  if (data.reviewDecision === "CHANGES_REQUESTED" || data.reviewDecision === "REVIEW_REQUIRED") return { kind: "wait", why: "not_approved" };
  const { approvedAt } = approvalState(data, me);
  if (!approvedAt) return { kind: "wait", why: "not_approved" };
  const feedback = pendingReviewFeedback(data, me);
  if (feedback && feedback.latestAt > approvedAt) return { kind: "wait", why: "feedback" };
  const answered = data.reviewThreads.nodes.filter((t) => {
    const last = t.comments.nodes.at(-1);
    return !t.isResolved && last && !isPerson(last.author, me) && last.createdAt < approvedAt;
  });
  if (data.reviewThreads.nodes.some((t) => !t.isResolved && !answered.includes(t))) return { kind: "wait", why: "feedback" };
  if (answered.length) return { kind: "resolve", threadIds: answered.map((t) => t.id) };
  switch (data.mergeStateStatus) {
    case "BEHIND":
      return { kind: "update" };
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return { kind: "merge" };
    case "DIRTY":
      return { kind: "conflict" };
    default:
      return { kind: "wait", why: "checks" };
  }
}

/** The Linear id in a Linear branch name ("felipe/eng-4420-some-title" → "ENG-4420"), if there is one. */
export function linearIdFromBranch(branch: string): string | undefined {
  const match = branch.match(/(?:^|\/)([a-z]+)-(\d+)(?:-|$)/i);
  return match ? `${match[1]!.toUpperCase()}-${match[2]}` : undefined;
}

/** When the job's current step was queued: its DM request's Slack ts, or now if there is none. */
export function stepQueuedAt(job: { requestTs?: string }): string {
  const seconds = Number(job.requestTs);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : new Date().toISOString();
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
