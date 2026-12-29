import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { blockedReason, type JobState, type JobStore, type PromptJob } from "./jobs.js";
import type { StopKind } from "./questions.js";

const PR_STATES: JobState[] = ["pr_open", "queued_greptile", "greptile_blocked", "queued_review", "review_blocked", "ready_for_review"];

/** An open PR whose approval a push dismissed (review round, conflict with main): it waits on the reviewer again. */
const needsReReview = (job: PromptJob) => Boolean(job.pr?.needsReapproval) && PR_STATES.includes(job.state);

/** A stopped fix's column, by why it stopped; "other" stays in Fixing as Fix blocked. */
const STOP_COLUMNS: Partial<Record<StopKind, string>> = {
  already_fixed: "Already solved",
  duplicate: "Already solved",
  ai_right: "AI was right",
  needs_answer: "Waiting on clinical answer",
};

/** A stopped fix's label and whose move it is, by why it stopped. */
const STOPPED: Partial<Record<StopKind, { label: string; tone: Tone }>> = {
  already_fixed: { label: "Already fixed on main", tone: "good" },
  duplicate: { label: "Covered by another issue", tone: "idle" },
  ai_right: { label: "AI was right", tone: "idle" },
  needs_answer: { label: "Waiting on clinical answer", tone: "them" },
};

const stopped = (job: PromptJob) => (job.state === "fix_blocked" && job.fix?.stopKind ? STOPPED[job.fix.stopKind] : undefined);

/** Whose move it is on a card. */
export const toneOf = (job: PromptJob): Tone => stopped(job)?.tone ?? STATES[job.state].tone;

/** The column a job's card goes in. */
export function columnOf(job: PromptJob): string | undefined {
  if (needsReReview(job)) return "Needs re-review";
  const stopColumn = job.state === "fix_blocked" && job.fix?.stopKind ? STOP_COLUMNS[job.fix.stopKind] : undefined;
  if (stopColumn) return stopColumn;
  return COLUMNS.find((c) => c.states.includes(job.state))?.title;
}

/** Board columns, left to right, and the job states each one holds. */
export const COLUMNS: { title: string; hint: string; states: JobState[]; copy?: boolean }[] = [
  { title: "Triage", hint: "picked up, reading the issue", states: ["picked_up", "linked", "queued_understand"] },
  { title: "Questions", hint: "your ok, then the reporter", states: ["awaiting_approval", "questions_previewed", "questions_posted", "answered"] },
  { title: "Fixing", hint: "evals red → green on the Mac", states: ["ready_to_fix", "queued_fix", "fix_previewed", "fix_blocked"] },
  { title: "Waiting on clinical answer", hint: "a ruling is missing, nothing to build yet", states: [] },
  { title: "PR & Greptile", hint: "until 5/5, then merged once approved", states: PR_STATES, copy: true },
  { title: "Needs re-review", hint: "a push dismissed the approval", states: [], copy: true },
  { title: "Merged", hint: "waiting for the prod deploy", states: ["merged"] },
  { title: "Live in prod", hint: "reporter told", states: ["closed"] },
  { title: "Already solved", hint: "main already fixes it, or another issue does", states: [] },
  { title: "AI was right", hint: "nothing to fix", states: [] },
  { title: "Parked", hint: "stopped, closed or failed", states: ["stopped", "pr_closed", "failed"] },
];

type Tone = "you" | "them" | "busy" | "good" | "idle";

/** What each state means on a card, and whose move it is. */
const STATES: Record<JobState, { label: string; tone: Tone }> = {
  backlog: { label: "In line", tone: "idle" },
  picked_up: { label: "Picked up", tone: "busy" },
  linked: { label: "Linked to Linear", tone: "busy" },
  queued_understand: { label: "Reading the issue", tone: "busy" },
  awaiting_approval: { label: "Needs your ok", tone: "you" },
  questions_previewed: { label: "Previewed (dry run)", tone: "idle" },
  questions_posted: { label: "Waiting on reporter", tone: "them" },
  answered: { label: "Answered", tone: "busy" },
  ready_to_fix: { label: "Starting the fix", tone: "busy" },
  queued_fix: { label: "Fixing", tone: "busy" },
  fix_previewed: { label: "Fix ready (dry run)", tone: "you" },
  fix_blocked: { label: "Fix blocked", tone: "you" },
  pr_open: { label: "PR open", tone: "busy" },
  queued_greptile: { label: "Greptile round", tone: "busy" },
  greptile_blocked: { label: "Greptile blocked", tone: "you" },
  queued_review: { label: "Answering the reviewer", tone: "busy" },
  review_blocked: { label: "Review needs you", tone: "you" },
  ready_for_review: { label: "5/5 · ready for review", tone: "good" },
  merged: { label: "Waiting for prod", tone: "busy" },
  closed: { label: "Live in prod", tone: "good" },
  pr_closed: { label: "PR closed", tone: "idle" },
  stopped: { label: "Stopped", tone: "idle" },
  failed: { label: "Failed", tone: "you" },
};

/** Finished jobs older than this drop off the board. */
const DONE_DAYS = 14;

const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function ago(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** AUTOPILOT_PAUSE_NEW: in-app (form review feedback) jobs wait; set once at startup, since the pause needs a redeploy. */
let pausedInApp = false;
export function setPausedInApp(paused: boolean): void {
  pausedInApp = paused;
}

/** A queued step says whether the Mac is on it yet, and for how long. */
export function stateLabel(job: PromptJob, now: number): string {
  if (job.state === "ready_for_review" && job.pr?.needsReapproval) return "5/5 · needs approving again";
  const stop = stopped(job);
  if (stop) return job.fix?.fixedBy ? `${stop.label} · ${job.fix.fixedBy}` : stop.label;
  const base = STATES[job.state].label;
  if (job.state === "ready_to_fix" && job.waitingForPrSlot) return "Waiting for a free PR slot";
  if (!job.state.startsWith("queued_")) return base;
  // The Mac skips in-app jobs while paused, so one in line isn't moving.
  if (pausedInApp && !job.startedAt && job.key.startsWith("fb-")) return `${base} · paused (in-app feedback)`;
  return job.startedAt ? `${base} · running ${ago(job.startedAt, now).replace(" ago", "")} on your Mac` : `${base} · in line for your Mac`;
}

function card(job: PromptJob, names: Map<string, string>, now: number): string {
  const tone = toneOf(job);
  const reporter = job.feedback
    ? `${job.feedback.items.length} form review feedback`
    : job.reporterId
      ? (names.get(job.reporterId) ?? "reporter")
      : "someone";
  const links = [
    job.permalink ? `<a href="${esc(job.permalink)}" target="_blank" rel="noopener">Thread ↗</a>` : "",
    job.linear && !job.linear.identifier.startsWith("DRY-RUN")
      ? `<a href="${esc(job.linear.url)}" target="_blank" rel="noopener">${esc(job.linear.identifier)} ↗</a>`
      : "",
    job.pr ? `<a href="${esc(job.pr.url)}" target="_blank" rel="noopener">PR #${job.pr.number} ↗</a>` : "",
    job.greptile?.score !== undefined ? `<span class="score s${job.greptile.score}">Greptile ${job.greptile.score}/5</span>` : "",
  ].filter(Boolean);
  const last = job.log.at(-1);
  const why = blockedReason(job);
  const note = why ? `Why: ${why}` : last?.event;
  return `<article class="card tone-${tone}" data-tone="${tone}" data-mode="${job.mode}" data-key="${esc(job.key)}"${job.pr ? ` data-pr="${esc(job.pr.url)}" data-title="${esc(job.title)}"` : ""} tabindex="0" aria-label="Open ${esc(job.title)}">
  <div class="meta">${job.ehr ? `<span class="ehr">${esc(job.ehr)}</span>` : ""}<span>#${esc(job.channelName)}</span>${
    job.mode === "dry-run" ? `<span class="dry" title="Nothing posted to the channel or Linear">dry run</span>` : ""
  }</div>
  <h3>${job.permalink ? `<a href="${esc(job.permalink)}" target="_blank" rel="noopener">${esc(job.title)}</a>` : esc(job.title)}</h3>
  <div class="who">${esc(reporter)} · <time datetime="${esc(job.updatedAt)}">${ago(job.updatedAt, now)}</time></div>
  <div class="state"><i></i>${esc(stateLabel(job, now))}</div>
  ${note ? `<p class="note">${esc(note.slice(0, 160))}</p>` : ""}
  <nav>${links.join("")}</nav>
</article>`;
}

/** What the card's panel shows: the questions, the answers, the fix, the recent history. */
export interface JobDetail {
  key: string;
  title: string;
  permalink: string;
  channelName: string;
  state: JobState;
  stateLabel: string;
  tone: Tone;
  mode: PromptJob["mode"];
  summary?: string;
  /** The summary in at most 6 lines, when the worker wrote one. */
  brief?: string;
  /** Why it's blocked or failed, one short sentence. */
  blocked?: string;
  questions?: string;
  questionsPosted: boolean;
  answers: { who: string; text: string }[];
  /** The fix write-up; `previous` when it's from an earlier attempt and a new run is queued. */
  fix?: { summary: string; brief?: string; evidence: string; previous: boolean };
  error?: string;
  log: { at: string; event: string }[];
}

export function jobDetail(job: PromptJob, names: Map<string, string>, now = Date.now()): JobDetail {
  return {
    key: job.key,
    title: job.title,
    permalink: job.permalink,
    channelName: job.channelName,
    state: job.state,
    stateLabel: stateLabel(job, now),
    tone: toneOf(job),
    mode: job.mode,
    summary: job.understanding?.summary,
    brief: job.understanding?.brief,
    blocked: blockedReason(job),
    questions: job.questionsText,
    questionsPosted: Boolean(job.questionsTs),
    answers: (job.answers ?? []).map((a) => ({ who: names.get(a.user) ?? "reporter", text: a.text })),
    fix: job.fix
      ? {
          summary: job.fix.summary,
          brief: job.fix.brief,
          evidence: job.fix.evidence,
          previous: ["ready_to_fix", "queued_fix"].includes(job.state),
        }
      : undefined,
    error: job.error,
    log: job.log.slice(-8).reverse(),
  };
}

/** Every Slack user id the board shows a name for: reporters, people tagged in the questions, people who answered. */
export function mentionedUsers(jobs: PromptJob[]): string[] {
  const ids = jobs.flatMap((j) => [
    ...(j.reporterId ? [j.reporterId] : []),
    ...[...(j.questionsText ?? "").matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1]!),
    ...(j.answers ?? []).map((a) => a.user),
  ]);
  return [...new Set(ids)];
}

/** JSON that is safe inside a <script> element. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/** The whole board as one HTML page. Pure, so it's testable: jobs and reporter names in, HTML out. */
export function renderBoard(jobs: PromptJob[], names: Map<string, string>, now = Date.now()): string {
  // Feedback waiting its turn shows as a count, not hundreds of cards.
  const backlog = jobs.filter((j) => j.state === "backlog").length;
  const visible = jobs.filter(
    (j) =>
      j.state !== "backlog" &&
      (!["closed", "stopped", "pr_closed"].includes(j.state) || now - Date.parse(j.updatedAt) < DONE_DAYS * 86_400_000),
  );
  const count = (tone: Tone) => visible.filter((j) => toneOf(j) === tone).length;
  const active = visible.filter((j) => !["closed", "stopped", "pr_closed", "failed"].includes(j.state)).length;
  const columns = COLUMNS.map((col) => {
    const cards = visible
      .filter((j) => columnOf(j) === col.title)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((j) => card(j, names, now));
    return `<section class="col${col.title === "Parked" ? " parked" : ""}">
  <header><h2>${col.title}</h2><span class="n">${cards.length}</span>${
    col.copy && cards.length ? `<button class="copy" type="button" title="Copy every PR in this column as a list">Copy PRs</button>` : ""
  }</header>
  <p class="hint">${col.hint}</p>
  <div class="cards">${cards.join("") || `<div class="empty">—</div>`}</div>
</section>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Parcerito · autopilot board</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Schibsted+Grotesk:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root{--paper:#f3f0e6;--panel:#fbfaf5;--ink:#1c1e15;--mute:#6f705f;--line:#dcd8c8;--lime:#a3d121;--lime-ink:#3f6212;
--you:#e0522d;--them:#c48a0a;--busy:#3f6212;--good:#2f8f4e;--idle:#9a9a88;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--paper:#14150f;--panel:#1c1d16;--ink:#ecebdf;--mute:#9a9b88;--line:#30322a;--lime-ink:#b9e34a;
--you:#ff7a52;--them:#e6b340;--busy:#a9d63a;--good:#5cc77f;--idle:#6f705f}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.45 "Schibsted Grotesk",system-ui,sans-serif;
background-image:radial-gradient(circle at 1px 1px,color-mix(in srgb,var(--ink) 7%,transparent) 1px,transparent 0);background-size:22px 22px}
.top{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px 32px;padding:28px 28px 18px;border-bottom:1px solid var(--line)}
.brand h1{margin:0;font:400 44px/1 "Instrument Serif",serif;letter-spacing:-.01em}
.brand h1 em{color:var(--lime-ink)}
.brand p{margin:6px 0 0;color:var(--mute);font:12px "JetBrains Mono",monospace}
.stats{display:flex;gap:22px;margin-left:auto}
.stat{min-width:70px}.stat b{display:block;font:400 34px/1 "Instrument Serif",serif}
.stat span{font:11px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.06em;color:var(--mute)}
.stat.you b{color:var(--you)}.stat.them b{color:var(--them)}
.filters{display:flex;gap:6px;padding:14px 28px 0}
.filters button{font:500 12px "JetBrains Mono",monospace;border:1px solid var(--line);background:var(--panel);color:var(--ink);
border-radius:999px;padding:6px 12px;cursor:pointer;transition:.15s}
.filters button[aria-pressed=true]{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.board{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(272px,1fr);gap:14px;padding:18px 28px 40px;overflow-x:auto;align-items:start}
.col header{display:flex;align-items:baseline;gap:8px;border-top:3px solid var(--ink);padding-top:8px}
.col.parked header{border-top-color:var(--idle)}
.col h2{margin:0;font:400 24px/1.1 "Instrument Serif",serif}
.n{font:12px "JetBrains Mono",monospace;color:var(--mute)}
.copy{margin-left:auto;background:none;border:1px solid var(--line);border-radius:999px;padding:2px 10px;font:12px "JetBrains Mono",monospace;color:var(--mute);cursor:pointer}
.copy:hover{border-color:var(--ink);color:var(--ink)}
.hint{margin:2px 0 12px;color:var(--mute);font-size:12px}
.cards{display:flex;flex-direction:column;gap:10px}
.empty{color:var(--line);font:28px "Instrument Serif",serif;padding:4px 2px}
.card{position:relative;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px 12px 16px;
transition:transform .15s,box-shadow .15s;animation:in .35s ease both}
.card::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:3px;border-radius:0 3px 3px 0;background:var(--tone)}
.loaded .card{animation:none}
.card:hover{transform:translateY(-2px);box-shadow:0 8px 24px -14px color-mix(in srgb,var(--ink) 45%,transparent)}
.tone-you{--tone:var(--you)}.tone-them{--tone:var(--them)}.tone-busy{--tone:var(--busy)}.tone-good{--tone:var(--good)}.tone-idle{--tone:var(--idle)}
.tone-idle{opacity:.72}
.meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font:11px "JetBrains Mono",monospace;color:var(--mute)}
.ehr{text-transform:uppercase;letter-spacing:.06em;color:var(--lime-ink);font-weight:500}
.dry{border:1px dashed var(--mute);border-radius:4px;padding:0 5px}
.meta a{color:var(--lime-ink);text-decoration:none}.meta a:hover{text-decoration:underline}
.card h3{margin:6px 0 4px;font:600 14.5px/1.3 "Schibsted Grotesk",sans-serif}
.card h3 a{color:inherit;text-decoration:none}.card h3 a:hover{text-decoration:underline;text-decoration-color:var(--lime)}
.who{color:var(--mute);font-size:12px}
.state{display:inline-flex;align-items:center;gap:6px;margin-top:8px;font:500 12px "JetBrains Mono",monospace;color:var(--tone)}
.state i{width:7px;height:7px;border-radius:50%;background:var(--tone)}
.tone-busy .state i{animation:pulse 1.6s ease-in-out infinite}
.note{margin:6px 0 0;color:var(--mute);font-size:12px;overflow-wrap:anywhere}
.card nav{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.card nav a,.score{font:11px "JetBrains Mono",monospace;padding:3px 7px;border-radius:5px;background:color-mix(in srgb,var(--ink) 6%,transparent);
color:var(--ink);text-decoration:none}
.card nav a:hover{background:var(--lime);color:#1c1e15}
.score.s5{background:color-mix(in srgb,var(--good) 20%,transparent)}
.hidden{display:none}
.card[data-key]{cursor:pointer}.card:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
dialog{width:min(720px,calc(100vw - 32px));max-height:calc(100vh - 48px);border:1px solid var(--line);border-radius:14px;padding:0;
background:var(--panel);color:var(--ink);box-shadow:0 30px 80px -30px rgba(0,0,0,.45)}
dialog::backdrop{background:color-mix(in srgb,var(--ink) 35%,transparent);backdrop-filter:blur(2px)}
dialog[open]{animation:in .2s ease both}
.p-head{position:sticky;top:0;background:var(--panel);padding:18px 22px 12px;border-bottom:1px solid var(--line);z-index:1}
.p-head h2{margin:4px 0 6px;font:400 28px/1.15 "Instrument Serif",serif}
.p-close{position:absolute;right:14px;top:12px;border:0;background:none;color:var(--mute);font-size:22px;cursor:pointer}
.p-body{padding:4px 22px 22px}
.p-body h4{margin:18px 0 6px;font:500 11px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.07em;color:var(--mute)}
.p-text{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;font-size:13.5px}
.p-clamp{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:7;line-clamp:7;overflow:hidden}
.p-more{background:none;border:0;padding:4px 0 0;color:var(--muted,#888);font:inherit;font-size:12.5px;cursor:pointer;text-decoration:underline}
.p-why{margin:0 0 4px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--tone,#e5534b) 12%,transparent);font-size:13.5px}
.p-q{background:color-mix(in srgb,var(--lime) 9%,var(--panel));border:1px solid var(--line);border-radius:10px;padding:12px 14px}
textarea.p-q{width:100%;min-height:260px;font:13px/1.5 "Schibsted Grotesk",sans-serif;color:var(--ink);resize:vertical}
.p-actions{position:sticky;bottom:0;display:flex;flex-wrap:wrap;gap:8px;padding:14px 22px;border-top:1px solid var(--line);background:var(--panel)}
.btn{font:500 13px "Schibsted Grotesk",sans-serif;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:8px;padding:8px 14px;cursor:pointer}
.btn.primary{background:var(--lime);border-color:var(--lime);color:#1c1e15}
.btn.danger{color:var(--you)}
.btn:disabled{opacity:.5;cursor:wait}
.p-msg{flex-basis:100%;font-size:12.5px;color:var(--mute)}
.p-warn{margin-top:10px;font-size:12.5px;color:var(--them)}
.p-old{opacity:.6;border-left:2px solid var(--line);padding-left:12px}
.p-log{list-style:none;margin:0;padding:0;font:12px "JetBrains Mono",monospace;color:var(--mute)}
.p-log li{padding:2px 0}
footer{padding:0 28px 28px;color:var(--mute);font:11px "JetBrains Mono",monospace}
@keyframes in{from{opacity:0;transform:translateY(4px)}}
@keyframes pulse{50%{opacity:.25}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style>
</head>
<body>
<div class="top">
  <div class="brand"><h1>Parcerito <em>autopilot</em></h1><p>prompt issues from Slack and form review feedback → questions → evals → PR → prod</p></div>
  <div class="stats">
    <div class="stat"><b>${active}</b><span>in flight</span></div>
    <div class="stat"><b>${backlog}</b><span>feedback fields in line</span></div>
    <div class="stat you"><b>${count("you")}</b><span>need you</span></div>
    <div class="stat them"><b>${count("them")}</b><span>on reporters</span></div>
    <div class="stat"><b>${visible.filter((j) => j.state === "closed").length}</b><span>shipped · ${DONE_DAYS}d</span></div>
  </div>
</div>
<div class="filters" role="group" aria-label="Filter">
  <button data-f="all">All</button><button data-f="you">Needs me</button><button data-f="live">Live only</button>
</div>
<main class="board">${columns}</main>
<dialog id="panel" aria-labelledby="p-title"></dialog>
<script id="jobs" type="application/json">${scriptJson(visible.map((j) => jobDetail(j, names, now)))}</script>
<script id="people" type="application/json">${scriptJson(Object.fromEntries(names))}</script>
<footer>Updated ${new Date(now).toLocaleString("en-US", { timeZone: "America/Bogota", dateStyle: "medium", timeStyle: "short" })} · refreshes every minute</footer>
<script>
const apply=f=>{document.querySelectorAll(".filters button").forEach(b=>b.setAttribute("aria-pressed",b.dataset.f===f));
document.querySelectorAll(".card").forEach(c=>c.classList.toggle("hidden",f==="you"?c.dataset.tone!=="you":f==="live"?c.dataset.mode!=="live":false));
document.querySelectorAll(".col").forEach(col=>col.querySelector(".n").textContent=col.querySelectorAll(".card:not(.hidden)").length);};
document.querySelectorAll(".filters button").forEach(b=>b.onclick=()=>{location.hash=b.dataset.f;apply(b.dataset.f)});
apply(location.hash.slice(1)||"all");
${CLIENT_JS}
</script>
</body>
</html>`;
}

/** The board's browser script. Read from src/ (shipped in the image) so it stays plain JS outside the template. */
const CLIENT_JS = fs.readFileSync(new URL("../../src/autopilot/board-client.js", import.meta.url), "utf8");

const COOKIE = "parcerito_board";
const MAX_BODY = 32_000;

const json = (res: http.ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));

/**
 * POST /act {key, text}. Besides the cookie, it needs the X-Board header: a cross-site form can't send it, and a
 * cross-site fetch that tries is stopped by the CORS preflight.
 */
async function handleAct(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  act: (key: string, text: string) => Promise<string[] | undefined>,
): Promise<void> {
  if (req.method !== "POST" || req.headers["x-board"] !== "1") return json(res, 400, { error: "bad request" });
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return json(res, 413, { error: "too long" });
  }
  const body = (() => {
    try {
      return JSON.parse(raw) as { key?: unknown; text?: unknown };
    } catch {
      return {};
    }
  })();
  if (typeof body.key !== "string" || typeof body.text !== "string" || !body.text.trim()) return json(res, 400, { error: "key and text are required" });
  const said = await act(body.key, body.text);
  if (!said) return json(res, 404, { error: "no such job" });
  json(res, 200, { said });
}

function sameSecret(a: string, b: string): boolean {
  const x = crypto.createHash("sha256").update(a).digest();
  const y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

/**
 * Serves the board on `port`. Open it once as `/?key=<DASHBOARD_TOKEN>`: that sets a cookie, so the plain URL works
 * from then on. Everything else gets a 404.
 */
export function startDashboard(opts: {
  port: number;
  token: string;
  jobs: JobStore;
  reporterNames: (ids: string[]) => Promise<Map<string, string>>;
  /** Runs a board button (ok, skip, stop, retry, live, or edited questions); returns what parcerito answered. */
  act: (key: string, text: string) => Promise<string[] | undefined>;
}): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://board");
      if (url.pathname === "/healthz") return void res.writeHead(200).end("ok");
      if (url.pathname !== "/" && url.pathname !== "/act") return void res.writeHead(404).end();
      const key = url.searchParams.get("key");
      if (key && sameSecret(key, opts.token)) {
        res.writeHead(303, {
          "Set-Cookie": `${COOKIE}=${encodeURIComponent(key)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${90 * 86_400}`,
          Location: "/",
        });
        return void res.end();
      }
      const cookie = (req.headers.cookie ?? "")
        .split(";")
        .map((c) => c.trim().split("="))
        .find(([name]) => name === COOKIE)?.[1];
      if (!cookie || !sameSecret(decodeURIComponent(cookie), opts.token)) {
        return void res.writeHead(401, { "Content-Type": "text/plain" }).end("Open the link with ?key=… once.");
      }
      if (url.pathname === "/act") return void (await handleAct(req, res, opts.act));
      const jobs = opts.jobs.list();
      const names = await opts.reporterNames(mentionedUsers(jobs));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(renderBoard(jobs, names));
    } catch (error) {
      console.error("[dashboard]", error);
      res.writeHead(500).end();
    }
  });
  server.listen(opts.port, () => console.log(`[dashboard] listening on :${opts.port}`));
  return server;
}
