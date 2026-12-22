import fs from "node:fs";
import { App, LogLevel } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import path from "node:path";
import { IssueAcknowledger } from "./agenda/ack.js";
import { DailyAgenda } from "./agenda/index.js";
import { parseDecisionsText, parseSync, readTextFiles, withoutSyncBlock } from "./agenda/sync.js";
import { classify, type ThreadMessage } from "./agenda/ack.js";
import { Orchestrator } from "./agent.js";
import { setPausedInApp, startDashboard } from "./autopilot/dashboard.js";
import { Autopilot } from "./autopilot/index.js";
import { autopilotSince, parsePermalink } from "./autopilot/jobs.js";
import { saveAttachments, slackFiles, type SlackFile } from "./attachments.js";
import { freeSpaceIfNeeded } from "./cleanup.js";
import { loadConfig } from "./config.js";
import { SessionStore } from "./sessions.js";
import { chunkMessage, toSlackMrkdwn } from "./slack-format.js";
import { Workspace } from "./workspace.js";

const config = loadConfig();
fs.mkdirSync(config.DATA_DIR, { recursive: true });

const sessions = new SessionStore(config.DATA_DIR);
const workspace = new Workspace(config.DATA_DIR, config.GITHUB_REPOS);
const orchestrator = new Orchestrator(config, sessions, workspace);

const app = new App({
  token: config.SLACK_BOT_TOKEN,
  appToken: config.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

interface ActiveRun {
  controller: AbortController;
  done: Promise<void>;
}
const activeRuns = new Map<string, ActiveRun>();
const STOP_WORDS = /^(stop|para|pare|cancel|cancela)[.!]*$/i;
// "agenda", "agenda bro", "agenda pls"…: short messages that start with the word.
const AGENDA_COMMAND = /^agenda\b.{0,20}$/i;
const agenda = new DailyAgenda(config, app.client);
const autopilot = new Autopilot(config, app.client, () => botUserId);
const acknowledger = new IssueAcknowledger(config, app.client, () => botUserId, autopilot);
// "autopilot <slack message link>": run the prompt-issue autopilot on one thread by hand.
const AUTOPILOT_COMMAND = /^autopilot\s+<?(https:\/\/\S+?)(?:\|[^>]*)?>?\s*$/i;

interface IncomingMessage {
  user: string;
  text: string;
  channel: string;
  ts: string;
  threadTs?: string;
  files: SlackFile[];
}

let botUserId = "";

/** Stable id for a Slack thread; also used in branch and folder names. */
function toThreadKey(channel: string, threadTs: string): string {
  return `${channel}-${threadTs}`.replace(/[^A-Za-z0-9-]/g, "").toLowerCase();
}

async function handle(client: WebClient, msg: IncomingMessage): Promise<void> {
  const threadTs = msg.threadTs ?? msg.ts;
  const reply = (text: string) => client.chat.postMessage({ channel: msg.channel, thread_ts: threadTs, text });

  if (!config.ALLOWED_SLACK_USER_IDS.includes(msg.user)) {
    await reply(`Hi! I'm ${config.BOT_NAME}, a personal assistant, so I only take requests from my human 🙏`);
    return;
  }

  const threadKey = toThreadKey(msg.channel, threadTs);
  const prompt = msg.text.replaceAll(`<@${botUserId}>`, "").trim();
  const active = activeRuns.get(threadKey);

  if (STOP_WORDS.test(prompt)) {
    if (active) {
      active.controller.abort();
      await reply("Stopped 🛑");
    } else {
      await reply("I'm not working on anything in this thread.");
    }
    return;
  }
  if (AGENDA_COMMAND.test(prompt) && agenda.enabled) {
    await reply("Building the agenda, parce. I'll DM it to you in a few minutes 📋");
    agenda.runNow().catch((error) =>
      reply(`I couldn't build the agenda: \`${error instanceof Error ? error.message : String(error)}\``),
    );
    return;
  }
  const backfillSince = autopilotSince(prompt, config.AGENDA_TIMEZONE);
  if (backfillSince) {
    if (!autopilot.enabled) {
      await reply("The autopilot is off. Set AUTOPILOT_MODE to dry-run or live first.");
      return;
    }
    autopilot
      .backfill(backfillSince, reply)
      .catch((error) => reply(`The backfill failed: \`${error instanceof Error ? error.message : String(error)}\``));
    return;
  }
  const autopilotLink = prompt.match(AUTOPILOT_COMMAND)?.[1];
  if (autopilotLink) {
    await runAutopilotByHand(client, autopilotLink, reply);
    return;
  }
  if (!prompt && msg.files.length === 0) {
    await reply("What do you need, parce? 🙂");
    return;
  }

  // Decisions pasted from the agenda ("Copy decisions for parcerito"); long pastes arrive as text snippets.
  let runPrompt = prompt;
  if (agenda.enabled) {
    const text = [prompt, await readTextFiles(msg.files, config.SLACK_BOT_TOKEN)].filter(Boolean).join("\n\n");
    const sync = parseSync(text) ?? parseDecisionsText(text, config.DATA_DIR);
    if (sync) {
      const saved = agenda.recordSync(sync, withoutSyncBlock(text));
      const carried = `${saved.carried.length} carried over to the next agenda`;
      // Only the open items (e.g. a correction): nothing to turn into Linear updates.
      if (!saved.decided) {
        await reply(`Saved ✅ ${carried}: ${saved.carried.map((c) => c.title).join("; ") || "none"}.`);
        return;
      }
      await reply(`Saved ✅ ${saved.decided} decided, ${carried}. Now let's update Linear 👇`);
      runPrompt = saved.prompt;
    }
  }

  // One run per thread at a time; new messages wait for the current one.
  const previous = active?.done ?? Promise.resolve();
  if (active) await reply("Got it, I'll get to that as soon as I finish the current task ⏳");

  const controller = new AbortController();
  const done = previous
    .catch(() => {})
    .then(() => runInThread(client, msg, threadTs, threadKey, runPrompt, controller));
  activeRuns.set(threadKey, { controller, done });
  done.finally(() => {
    if (activeRuns.get(threadKey)?.done === done) activeRuns.delete(threadKey);
  });
}

async function runInThread(
  client: WebClient,
  msg: IncomingMessage,
  threadTs: string,
  threadKey: string,
  prompt: string,
  controller: AbortController,
): Promise<void> {
  if (controller.signal.aborted) return;
  const started = Date.now();
  const react = (name: string) =>
    client.reactions.add({ channel: msg.channel, timestamp: msg.ts, name }).catch(() => {});
  await react("eyes");

  const status = await client.chat.postMessage({
    channel: msg.channel,
    thread_ts: threadTs,
    text: "🫡 On it, parce…",
  });
  // Steps stay hidden while working ("On it, parce…"); they're only shown if the run fails or is stopped.
  const steps: string[] = [];
  const renderStatus = (header: string) =>
    client.chat
      .update({
        channel: msg.channel,
        ts: status.ts!,
        text: [header, ...steps.slice(-6).map((s) => `• ${s}`)].join("\n"),
      })
      .catch(() => {});
  const onProgress = (line: string) => {
    if (steps.at(-1) !== line) steps.push(line);
  };

  try {
    const attachments = await saveAttachments(
      msg.files,
      path.join(workspace.threadDir(threadKey), ".attachments"),
      config.SLACK_BOT_TOKEN,
    );
    const fullPrompt = (await withThreadContext(client, msg, threadKey, prompt)) + attachments;
    const result = await orchestrator.run({ threadKey, prompt: fullPrompt, signal: controller.signal, onProgress });
    // The live progress message is only useful while working: drop it on success, keep it as a trail on errors.
    if (result.isError) {
      await renderStatus(`⚠️ Finished with problems after ${formatDuration(Date.now() - started)}`);
    } else {
      await client.chat.delete({ channel: msg.channel, ts: status.ts! }).catch(() => renderStatus("✅ Done"));
    }
    for (const chunk of chunkMessage(toSlackMrkdwn(result.text))) {
      await client.chat.postMessage({ channel: msg.channel, thread_ts: threadTs, text: chunk });
    }
    await react(result.isError ? "warning" : "white_check_mark");
  } catch (error) {
    if (controller.signal.aborted) {
      await renderStatus("🛑 Stopped");
      return;
    }
    console.error(`[${threadKey}] run failed`, error);
    await renderStatus("💥 Something broke");
    await client.chat.postMessage({
      channel: msg.channel,
      thread_ts: threadTs,
      text: `Something went wrong: \`${error instanceof Error ? error.message : String(error)}\``,
    });
    await react("x");
  }
}

async function runAutopilotByHand(client: WebClient, link: string, reply: (text: string) => Promise<unknown>) {
  if (!autopilot.enabled) {
    await reply("The autopilot is off. Set AUTOPILOT_MODE to dry-run or live first.");
    return;
  }
  const ref = parsePermalink(link);
  if (!ref) {
    await reply("That doesn't look like a Slack message link 🤔");
    return;
  }
  try {
    const info = await client.conversations.info({ channel: ref.channel });
    const channelName = info.channel?.name ?? ref.channel;
    const thread = ((await client.conversations.replies({ channel: ref.channel, ts: ref.rootTs, limit: 100 })).messages ??
      []) as ThreadMessage[];
    if (thread.length === 0) throw new Error("couldn't read that thread (is the bot in the channel?)");
    await reply(`Running the autopilot (${config.AUTOPILOT_MODE}) on that thread in #${channelName}…`);
    const verdict = await classify(config, channelName, thread, config.AGENDA_INTERNAL_USER_IDS);
    if (verdict.kind !== "prompts_or_forms") {
      await reply(`Heads up: the classifier says *${verdict.kind}* (${verdict.reason}). Running it anyway since you asked.`);
    }
    // By hand always re-runs, even if the thread was picked up before.
    await autopilot.pickUp(
      { channel: ref.channel, channelName, rootTs: ref.rootTs, thread, title: verdict.title ?? "", reason: verdict.reason },
      { force: true },
    );
  } catch (error) {
    await reply(`The autopilot couldn't run: \`${error instanceof Error ? error.message : String(error)}\``);
  }
}

const CHANNEL_CONTEXT_MESSAGES = 15;

/**
 * First time we're called into a conversation, include what was said before: the thread so far
 * (e.g. a Sentry alert), or the latest channel messages when mentioned outside a thread.
 */
async function withThreadContext(
  client: WebClient,
  msg: IncomingMessage,
  threadKey: string,
  prompt: string,
): Promise<string> {
  const isDm = msg.channel.startsWith("D");
  if ((!msg.threadTs && isDm) || sessions.get(threadKey).claudeSessionId) return prompt;
  const { label, messages } = msg.threadTs
    ? {
        label: "Earlier messages in this Slack thread",
        messages: (await client.conversations.replies({ channel: msg.channel, ts: msg.threadTs, limit: 50 }))
          .messages,
      }
    : {
        label: "Recent messages in this Slack channel",
        messages: (
          await client.conversations.history({
            channel: msg.channel,
            latest: msg.ts,
            inclusive: false,
            limit: CHANNEL_CONTEXT_MESSAGES,
          })
        ).messages?.reverse(),
      };
  const history = (messages ?? [])
    .filter((m) => m.ts !== msg.ts)
    .map((m) => `${m.user ? `<@${m.user}>` : (m.bot_profile?.name ?? "bot")}: ${m.text ?? ""}`)
    .join("\n");
  return history ? `${label}:\n${history}\n\nMy request: ${prompt}` : prompt;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// @mentions in channels.
app.event("app_mention", async ({ event, client }) => {
  if (!event.user) return;
  await handle(client, {
    user: event.user,
    text: event.text,
    channel: event.channel,
    ts: event.ts,
    threadTs: event.thread_ts,
    files: slackFiles("files" in event ? event.files : undefined),
  });
});

// DMs only. In channels the bot answers only when @mentioned (app_mention above), even in threads it's working in.
// The exception is the agenda channels, where service-team issues get a "noted" reply (see IssueAcknowledger).
app.message(async ({ message, client }) => {
  // Plain messages, plus messages with attachments (screenshots, logs).
  if ((message.subtype !== undefined && message.subtype !== "file_share") || !("user" in message) || !message.user) return;
  if (message.user === botUserId || ("bot_id" in message && message.bot_id)) return;
  const text = message.text ?? "";
  const isDm = message.channel_type === "im";
  const threadTs = "thread_ts" in message ? message.thread_ts : undefined;
  if (!isDm) {
    autopilot
      .onThreadMessage({ channel: message.channel, threadTs, user: message.user, ts: message.ts, text })
      .catch((error) => console.error("[autopilot] couldn't record an answer", error));
    if (!text.includes(`<@${botUserId}>`)) {
      acknowledger
        .onMessage({ channel: message.channel, user: message.user, ts: message.ts, threadTs })
        .catch((error) => console.error("[ack] couldn't check message", error));
    }
    return;
  }
  // Felipe's reply under an autopilot question draft: approve, skip, stop or an edited version.
  if (threadTs && config.ALLOWED_SLACK_USER_IDS.includes(message.user) && (await autopilot.onApprovalReply(threadTs, text))) {
    return;
  }
  const files = slackFiles("files" in message ? message.files : undefined);
  await handle(client, { user: message.user, text, channel: message.channel, ts: message.ts, threadTs, files });
});

/** Checks the volume at startup and hourly; deletes old thread worktrees only when it's nearly full. */
function startDiskCleanup(): void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await freeSpaceIfNeeded({ dataDir: config.DATA_DIR, isActive: (key) => activeRuns.has(key) });
      if (result.ran) {
        console.log(
          `[cleanup] volume nearly full: removed ${result.removedWorktrees.length} worktrees and ` +
            `${result.removedInstalls.length} node_modules; kept ${result.kept.length} worktrees with local work`,
        );
      }
    } catch (error) {
      console.error("[cleanup] failed", error);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(run, 60 * 60_000).unref();
}

const auth = await app.client.auth.test();
botUserId = auth.user_id ?? "";
await app.start();
agenda.start();
autopilot.start();
// Reports that arrived while the bot was restarting, or were still in their quiet window when it stopped.
void acknowledger.catchUp().catch((error) => console.error("[ack] catch-up failed", error));
if (config.DASHBOARD_TOKEN) {
  setPausedInApp(config.AUTOPILOT_PAUSE_NEW === "on");
  const names = new Map<string, string>();
  startDashboard({
    port: config.PORT,
    token: config.DASHBOARD_TOKEN,
    jobs: autopilot.jobs,
    act: (key, text) => autopilot.act(key, text),
    reporterNames: async (ids) => {
      for (const id of ids.filter((id) => !names.has(id))) {
        const info = await app.client.users.info({ user: id }).catch(() => null);
        names.set(id, info?.user?.real_name || info?.user?.name || "reporter");
      }
      return names;
    },
  });
}
startDiskCleanup();
console.log(`⚡ ${config.BOT_NAME} is running as @${auth.user} (Claude: ${config.CLAUDE_MODEL}, Codex: ${config.CODEX_MODEL})`);
