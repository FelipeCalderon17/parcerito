import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, test } from "node:test";
import { answersSettled, freePrSlots, approvalState, deployVerdict, fixContext, mergeStep, type MergeData, inParallel, parseDeployMessages, latestGreptileVerdict, parsePrUrl, stepQueuedAt, linearIdFromBranch, pendingReviewFeedback, pickIssue, reminderDue, reporterOf } from "../src/autopilot/index.js";
import { ago, columnOf, renderBoard, setPausedInApp, stateLabel } from "../src/autopilot/dashboard.js";
import { FYI_BY_EHR, greptileScore, renderQuestions } from "../src/autopilot/questions.js";
import { autopilotSince, ehrFromChannel, JobStore, parsePermalink, type PromptJob } from "../src/autopilot/jobs.js";

test("parsePermalink: a root message and a reply inside a thread", () => {
  assert.deepEqual(parsePermalink("https://lime.slack.com/archives/C0C73DGECR0/p1797338865552309"), {
    channel: "C0C73DGECR0",
    rootTs: "1797338865.552309",
    messageTs: "1797338865.552309",
  });
  assert.deepEqual(
    parsePermalink("https://lime.slack.com/archives/C0C73DGECR0/p1797338999000100?thread_ts=1797338865.552309&cid=C0C73DGECR0"),
    { channel: "C0C73DGECR0", rootTs: "1797338865.552309", messageTs: "1797338999.000100" },
  );
  assert.equal(parsePermalink("https://example.com/nope"), undefined);
});

test("ehrFromChannel: reads the EHR from the channel name", () => {
  assert.equal(ehrFromChannel("absolute-hhh-netsmart-chat"), "netsmart");
  assert.equal(ehrFromChannel("mission-axxess"), "axxess");
  assert.equal(ehrFromChannel("prompts-and-evals"), undefined);
});

test("reporterOf: the latest service-team message, skipping the team and bots", () => {
  const thread = [
    { ts: "1", user: "UDAIS", text: "A1255 defaults to Yes" },
    { ts: "2", user: "UCODER2", text: "same here" },
    { ts: "3", user: "UFELIPE", text: "looking" },
    { ts: "4", user: "UDOTTERINO", bot_id: "B1", text: "filed" },
  ];
  assert.equal(reporterOf(thread, ["UFELIPE"], "UBOT"), "UCODER2");
  assert.equal(reporterOf([{ ts: "1", user: "UFELIPE" }], ["UFELIPE"], "UBOT"), undefined);
});

test("pickIssue: prefers an issue in progress and ignores closed ones", () => {
  const issue = (identifier: string, stateType: string) => ({ identifier, title: "", url: "", state: "", stateType });
  assert.equal(pickIssue([issue("ENG-1", "triage"), issue("ENG-2", "started")])?.identifier, "ENG-2");
  assert.equal(pickIssue([issue("ENG-1", "completed"), issue("ENG-3", "triage")])?.identifier, "ENG-3");
  assert.equal(pickIssue([issue("ENG-1", "canceled")]), undefined);
});

test("JobStore: saves, reads back and logs events", () => {
  const store = new JobStore(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-")));
  const job: PromptJob = {
    key: "C1-1797338865.552309",
    channel: "C1",
    channelName: "x",
    rootTs: "1797338865.552309",
    permalink: "",
    title: "t",
    reason: "r",
    mode: "dry-run",
    state: "picked_up",
    createdAt: "",
    updatedAt: "",
    log: [],
  };
  store.save(job, "picked up");
  store.save({ ...store.get(job.key)!, state: "linked" }, "linked");
  assert.equal(store.get(job.key)?.state, "linked");
  assert.deepEqual(store.get(job.key)?.log.map((e) => e.event), ["picked up", "linked"]);
  assert.equal(store.list().length, 1);
});

test("renderQuestions: Felipe's format with the reporter tagged and the EHR's FYI", () => {
  const text = renderQuestions(
    {
      topic: "A1255 Transportation answers",
      summary: "s",
      questions: [
        {
          text: "The nurse said there are no transportation issues. Should A1255 be No?",
          options: [{ text: "No", suggested: true, reason: "the nurse said it" }, { text: "Leave it blank" }, { text: "Something else" }],
        },
      ],
    },
    { reporterId: "UDAIS", ehr: "netsmart" },
  );
  assert.equal(
    text,
    [
      "<@UDAIS> on the A1255 Transportation answers:",
      "",
      "1. The nurse said there are no transportation issues. Should A1255 be No?",
      "a) No ← my suggestion, because the nurse said it",
      "b) Leave it blank",
      "c) Something else",
      "",
      `FYI <@${FYI_BY_EHR.netsmart}>`,
      "",
      "Thanks!",
    ].join("\n"),
  );
});

test("renderQuestions: no FYI line for an EHR without a contact, and never more than 5 questions", () => {
  const q = { text: "q", options: [{ text: "a" }, { text: "b" }] };
  const text = renderQuestions({ topic: "t", summary: "", questions: Array(7).fill(q) }, { ehr: "wellsky" });
  assert.equal(text.match(/^\d\. /gm)?.length, 5);
  assert.doesNotMatch(text, /FYI/);
});

test("reminderDue: ping after a day, escalate a day after the ping, then nothing", () => {
  const day = 24 * 60 * 60_000;
  const posted = Date.parse("2026-12-15T10:00:00Z");
  const job = { state: "questions_posted", questionsPostedAt: new Date(posted).toISOString() } as PromptJob;
  assert.equal(reminderDue(job, posted + day - 1), undefined);
  assert.equal(reminderDue(job, posted + day), "ping");
  const reminded = { ...job, remindedAt: new Date(posted + day).toISOString() };
  assert.equal(reminderDue(reminded, posted + 2 * day - 1), undefined);
  assert.equal(reminderDue(reminded, posted + 2 * day), "escalate");
  assert.equal(reminderDue({ ...reminded, escalatedAt: "x" }, posted + 9 * day), undefined);
  assert.equal(reminderDue({ ...job, state: "ready_to_fix" }, posted + 9 * day), undefined);
});

test("answersSettled: waits 10 quiet minutes after the last answer", () => {
  const last = 1797348649;
  const job = { answers: [{ user: "U", ts: `${last - 100}.000100`, text: "a" }, { user: "U", ts: `${last}.000200`, text: "b" }] } as PromptJob;
  assert.equal(answersSettled(job, last * 1000 + 9 * 60_000), false);
  assert.equal(answersSettled(job, last * 1000 + 10 * 60_000 + 1000), true);
  assert.equal(answersSettled({} as PromptJob, Date.now()), false);
});

test("fixContext: answers when there are some, suggested options when Felipe skipped the questions", () => {
  const understanding = {
    topic: "t",
    summary: "facility staff rule",
    questions: [{ text: "Who is the caregiver?", options: [{ text: "Staff", suggested: true }, { text: "Nobody" }] }],
  };
  const answered = fixContext({ understanding, questionsText: "Q", answers: [{ user: "UDAIS", ts: "1", text: "a) staff" }] } as PromptJob);
  assert.match(answered, /<@UDAIS>: a\) staff/);
  assert.doesNotMatch(answered, /Suggested answers/);
  const skipped = fixContext({ understanding } as PromptJob);
  assert.match(skipped, /Who is the caregiver\? → Staff/);
  assert.match(skipped, /settled from evidence/);
});

test("parsePrUrl and the Greptile verdict: newest summary comment after the request, with its score", () => {
  assert.deepEqual(parsePrUrl("https://github.com/getlimeai/backend/pull/1797"), {
    url: "https://github.com/getlimeai/backend/pull/1797",
    repo: "getlimeai/backend",
    number: 1797,
  });
  assert.equal(greptileScore("<!-- greptile_summary -->\n<h2>Confidence Score: 4/5<a href"), 4);
  const comments = [
    { user: { login: "linear-code[bot]" }, body: "linkback", updated_at: "2026-12-15T14:45:19Z" },
    { user: { login: "greptile-apps[bot]" }, body: "<!-- greptile_summary --> Confidence Score: 3/5", updated_at: "2026-12-15T14:48:22Z" },
  ];
  assert.deepEqual(latestGreptileVerdict(comments, "2026-12-15T14:45:00Z"), { score: 3, at: "2026-12-15T14:48:22Z" });
  assert.equal(latestGreptileVerdict(comments, "2026-12-15T14:50:00Z"), undefined);
});

test("deployVerdict: live on any successful deploy at or after the merge, failed, unseen after 3 h, else pending", () => {
  const hour = 60 * 60_000;
  const run = (sha: string, status: string, conclusion: string | null) => ({ sha, status, conclusion });
  assert.equal(deployVerdict([run("merge", "in_progress", null)], "merge", hour), "pending");
  assert.equal(deployVerdict([run("merge", "completed", "success")], "merge", hour), "live");
  assert.equal(deployVerdict([run("merge", "completed", "failure")], "merge", hour), "failed");
  assert.equal(deployVerdict([run("merge", "completed", "failure"), run("later", "completed", "success")], "merge", hour), "live");
  assert.equal(deployVerdict([], "merge", hour), "pending");
  assert.equal(deployVerdict([], "merge", 3 * hour), "unseen");
});

test("parseDeployMessages: reads the deploy-status workflow's Slack messages", () => {
  const sha = "0dc7d5461346ebbc361d3e7dfeb3f370bf9b8fb4";
  const msg = (text: string) => ({
    text,
    attachments: [{ blocks: [{ type: "context", elements: [{ text: `<https://github.com/getlimeai/backend/commit/${sha}|\`0dc7d54\`>` }] }] }],
  });
  assert.deepEqual(parseDeployMessages([msg(":white_check_mark: Production deploy succeeded (backend): x")]), [
    { sha, status: "completed", conclusion: "success" },
  ]);
  assert.equal(parseDeployMessages([msg(":information_source: Production deploy was superseded by a newer deploy (backend): x")])[0]?.conclusion, "superseded");
  assert.equal(parseDeployMessages([msg(":x: Production deploy failed (Failed) (backend): x")])[0]?.conclusion, "failure");
  assert.deepEqual(parseDeployMessages([msg(":warning: Production deploy status is unknown (workflow failure); check the pipeline (backend): x")]), []);
  assert.equal(deployVerdict([{ sha, status: "completed", conclusion: "superseded" }], sha, 60_000), "pending");
});

test("autopilotSince: today and a given day, at midnight Bogotá time", () => {
  const now = new Date("2026-12-15T15:00:00Z");
  assert.equal(autopilotSince("autopilot today", "America/Bogota", now)?.toISOString(), "2026-12-15T05:00:00.000Z");
  assert.equal(autopilotSince("autopilot since 2026-12-14", "America/Bogota", now)?.toISOString(), "2026-12-14T05:00:00.000Z");
  assert.equal(autopilotSince("autopilot https://x", "America/Bogota", now), undefined);
});

test("inParallel: runs every item, never more than the limit at once", async () => {
  let active = 0;
  let peak = 0;
  const done: number[] = [];
  await inParallel([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    done.push(n);
    active -= 1;
  });
  assert.equal(peak, 3);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test("renderQuestions: the suggestion's reason reads as part of the sentence", () => {
  const text = renderQuestions(
    { topic: "t", summary: "", questions: [{ text: "q", options: [{ text: "a", suggested: true, reason: "This matches your charts" }, { text: "b", suggested: false, reason: "OASIS says so" }] }] },
    {},
  );
  assert.match(text, /because this matches your charts/);
});

describe("dashboard", () => {
  const job = (over: Partial<PromptJob>): PromptJob => ({
    key: "C1-1.1",
    channel: "C1",
    channelName: "absolute-netsmart",
    rootTs: "1.1",
    permalink: "https://slack.test/p1",
    title: "Caregiver <boxes> unchecked",
    reason: "",
    mode: "live",
    state: "queued_fix",
    createdAt: "2026-12-15T10:00:00Z",
    updatedAt: "2026-12-15T10:00:00Z",
    log: [],
    ...over,
  });
  const now = Date.parse("2026-12-15T12:00:00Z");

  it("moves a PR whose approval was dismissed to Needs re-review, with a copy button", () => {
    const pr = { url: "https://github.com/o/r/pull/7", number: 7, repo: "o/r" };
    assert.equal(columnOf(job({ state: "pr_open", pr })), "PR & Greptile");
    const moved = job({ state: "ready_for_review", pr: { ...pr, needsReapproval: true } });
    assert.equal(columnOf(moved), "Needs re-review");
    assert.equal(stateLabel(moved, now), "5/5 · needs approving again");
    const html = renderBoard([moved], new Map(), now);
    assert.match(html, /data-pr="https:\/\/github.com\/o\/r\/pull\/7"/);
    assert.match(html, /Copy PRs/);
  });

  it("sorts a stopped fix by why it stopped; anything else stays Fix blocked", () => {
    const stopped = (stopKind?: "already_fixed" | "duplicate" | "ai_right" | "needs_answer" | "other") =>
      job({ state: "fix_blocked", fix: { summary: "s", evidence: "", stopKind, fixedBy: stopKind === "already_fixed" ? "ENG-1 (PR #2, Dec 10)" : undefined } });
    assert.equal(columnOf(stopped("already_fixed")), "Already solved");
    assert.equal(columnOf(stopped("duplicate")), "Already solved");
    assert.equal(columnOf(stopped("ai_right")), "AI was right");
    assert.equal(columnOf(stopped("needs_answer")), "Waiting on clinical answer");
    assert.equal(columnOf(stopped("other")), "Fixing");
    assert.equal(columnOf(stopped()), "Fixing");
    assert.equal(stateLabel(stopped("already_fixed"), now), "Already fixed on main · ENG-1 (PR #2, Dec 10)");
    const html = renderBoard([stopped("ai_right"), stopped("needs_answer")], new Map(), now);
    assert.match(html, /data-tone="idle"/);
    assert.match(html, /data-tone="them"/);
    assert.doesNotMatch(html, /data-tone="you"/);
  });

  it("puts each job in its column, escapes titles and hides dry-run Linear placeholders", () => {
    const html = renderBoard(
      [job({}), job({ key: "C1-2.2", state: "awaiting_approval", mode: "dry-run", linear: { identifier: "DRY-RUN-1", url: "https://linear.app/dry-run/DRY-RUN-1", action: "created" } })],
      new Map(),
      now,
    );
    assert.ok(html.includes("Caregiver &lt;boxes&gt; unchecked"));
    assert.ok(!html.includes("<boxes>"));
    assert.ok(!html.includes("DRY-RUN-1"));
    assert.ok(html.includes("Needs your ok"));
    assert.ok(html.includes("Fixing · in line for your Mac"));
  });

  it("drops finished jobs after two weeks but keeps active ones", () => {
    const old = "2026-11-01T00:00:00Z";
    const html = renderBoard([job({ state: "closed", updatedAt: old, title: "old done" }), job({ key: "k2", updatedAt: old, title: "old active" })], new Map(), now);
    assert.ok(!html.includes("old done"));
    assert.ok(html.includes("old active"));
  });

  it("says how long ago", () => {
    assert.equal(ago("2026-12-15T11:30:00Z", now), "30m ago");
    assert.equal(ago("2026-12-13T12:00:00Z", now), "2d ago");
  });
});

describe("board state label", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const base = { key: "k", channel: "C", channelName: "c", rootTs: "1", permalink: "", title: "t", reason: "", mode: "live" as const, createdAt: "", updatedAt: "", log: [] };
  it("tells in line from running for queued steps", () => {
    assert.equal(stateLabel({ ...base, state: "queued_fix" }, now), "Fixing · in line for your Mac");
    assert.equal(stateLabel({ ...base, state: "queued_fix", startedAt: "2026-12-15T11:35:00Z" }, now), "Fixing · running 25m on your Mac");
    assert.equal(stateLabel({ ...base, state: "pr_open" }, now), "PR open");
    setPausedInApp(true);
    assert.equal(stateLabel({ ...base, key: "fb-form-field", state: "queued_fix" }, now), "Fixing · paused (in-app feedback)");
    assert.equal(stateLabel({ ...base, state: "queued_fix" }, now), "Fixing · in line for your Mac");
    setPausedInApp(false);
  });
});

test("stepQueuedAt reads the queue message's Slack ts", () => {
  assert.equal(stepQueuedAt({ requestTs: "1797367000.000100" }), new Date(1797367000000.1).toISOString());
  assert.ok(Date.now() - Date.parse(stepQueuedAt({})) < 5000);
});

test("linearIdFromBranch reads the Linear id from a Linear branch", () => {
  assert.equal(linearIdFromBranch("felipe/eng-4420-astra-pta-visit"), "ENG-4420");
  assert.equal(linearIdFromBranch("autopilot/pta-assessment-narrative-na"), undefined);
});

test("pendingReviewFeedback counts a person's unanswered comments, not bots or Felipe's replies", () => {
  const user = (login: string) => ({ login, __typename: "User" });
  const data = {
    reviewThreads: {
      nodes: [
        { isResolved: false, comments: { nodes: [{ author: user("nico"), createdAt: "2026-12-16T10:00:00Z" }] } },
        { isResolved: false, comments: { nodes: [{ author: user("nico"), createdAt: "2026-12-16T09:00:00Z" }, { author: user("me"), createdAt: "2026-12-16T09:30:00Z" }] } },
        { isResolved: true, comments: { nodes: [{ author: user("nico"), createdAt: "2026-12-16T11:00:00Z" }] } },
        { isResolved: false, comments: { nodes: [{ author: { login: "greptile-apps", __typename: "Bot" }, createdAt: "2026-12-16T12:00:00Z" }] } },
      ],
    },
    reviews: {
      nodes: [
        { author: user("carvares"), state: "APPROVED", body: "", submittedAt: "2026-12-16T13:00:00Z" },
        { author: user("carvares"), state: "CHANGES_REQUESTED", body: "fix the cite", submittedAt: "2026-12-16T10:30:00Z" },
      ],
    },
  };
  assert.deepEqual(pendingReviewFeedback(data, "me"), { reviewers: ["@nico", "@carvares"], latestAt: "2026-12-16T10:30:00Z" });
  assert.equal(pendingReviewFeedback({ reviewThreads: { nodes: [] }, reviews: { nodes: [] } }, "me"), undefined);
});

test("pendingReviewFeedback: an approval's body is a summary, not a request", () => {
  const user = (login: string) => ({ login, __typename: "User" });
  const review = (body: string) => ({ reviewThreads: { nodes: [] }, reviews: { nodes: [{ author: user("carvares"), state: "APPROVED", body, submittedAt: "2026-12-16T17:20:09Z" }] } });
  assert.equal(pendingReviewFeedback(review("Approved."), "me"), undefined);
  assert.equal(pendingReviewFeedback(review("LGTM 👍"), "me"), undefined);
  assert.equal(pendingReviewFeedback(review("Approved: the shared narrative text is byte-identical."), "me"), undefined);
});

describe("mergeStep", () => {
  const person = (login: string) => ({ login, __typename: "User" });
  const base = (over: Partial<MergeData> = {}): MergeData => ({
    reviewDecision: "APPROVED",
    mergeStateStatus: "CLEAN",
    headRefOid: "abc",
    reviewThreads: { nodes: [] },
    reviews: { nodes: [{ author: person("carvares"), state: "APPROVED", body: "Approved.", submittedAt: "2026-12-17T10:00:00Z" }] },
    ...over,
  });
  it("waits without an approval", () => assert.deepEqual(mergeStep(base({ reviewDecision: "REVIEW_REQUIRED" }), "felipe"), { kind: "wait", why: "not_approved" }));
  it("merges a clean approved PR", () => assert.equal(mergeStep(base(), "felipe").kind, "merge"));
  it("updates a branch behind main", () => assert.equal(mergeStep(base({ mergeStateStatus: "BEHIND" }), "felipe").kind, "update"));
  it("waits on checks while blocked", () => assert.deepEqual(mergeStep(base({ mergeStateStatus: "BLOCKED" }), "felipe"), { kind: "wait", why: "checks" }));
  it("resolves threads we answered before the approval", () => {
    const thread = { id: "T1", isResolved: false, comments: { nodes: [{ author: person("carvares"), createdAt: "2026-12-17T08:00:00Z" }, { author: person("felipe"), createdAt: "2026-12-17T09:00:00Z" }] } };
    assert.deepEqual(mergeStep(base({ reviewThreads: { nodes: [thread] } }), "felipe"), { kind: "resolve", threadIds: ["T1"] });
  });
  it("leaves a thread the reviewer still waits on", () => {
    const thread = { id: "T1", isResolved: false, comments: { nodes: [{ author: person("carvares"), createdAt: "2026-12-17T11:00:00Z" }] } };
    assert.deepEqual(mergeStep(base({ reviewThreads: { nodes: [thread] } }), "felipe"), { kind: "wait", why: "feedback" });
  });
  it("reads the approval from reviews when GitHub leaves reviewDecision empty", () => {
    const thread = { id: "T1", isResolved: false, comments: { nodes: [{ author: person("felipe"), createdAt: "2026-12-17T09:00:00Z" }] } };
    assert.deepEqual(mergeStep(base({ reviewDecision: null, reviewThreads: { nodes: [thread] } }), "felipe"), { kind: "resolve", threadIds: ["T1"] });
  });
  it("ignores a dismissed approval", () => {
    const reviews = { nodes: [
      { author: person("carvares"), state: "APPROVED", body: "", submittedAt: "2026-12-17T10:00:00Z" },
      { author: person("carvares"), state: "DISMISSED", body: "", submittedAt: "2026-12-17T10:00:01Z" },
    ] };
    assert.deepEqual(mergeStep(base({ reviewDecision: null, reviews }), "felipe"), { kind: "wait", why: "not_approved" });
  });
  it("approvalState sees a dismissed approval with none standing", () => {
    const reviews = { nodes: [{ author: person("joel"), state: "DISMISSED", body: "", submittedAt: "2026-12-17T10:00:00Z" }] };
    assert.deepEqual(approvalState({ reviewThreads: { nodes: [] }, reviews }, "felipe"), { approvedAt: undefined, dismissed: true });
  });
  it("doesn't count Felipe's own approval", () => {
    const reviews = { nodes: [{ author: person("felipe"), state: "APPROVED", body: "", submittedAt: "2026-12-17T10:00:00Z" }] };
    assert.deepEqual(mergeStep(base({ reviews }), "felipe"), { kind: "wait", why: "not_approved" });
  });
});

test("PR cap: open PRs and running fixes take slots; merged, blocked fixes and stops don't", () => {
  const pr = { url: "u", repo: "getlimeai/backend", number: 1 };
  const job = (state: string, withPr = false) => ({ key: state, state, ...(withPr ? { pr } : {}) }) as unknown as PromptJob;
  const jobs = [
    job("pr_open", true),
    job("ready_for_review", true),
    job("review_blocked", true),
    job("queued_fix"),
    job("merged", true),
    job("fix_blocked"),
    job("stopped"),
    job("ready_to_fix"),
  ];
  assert.equal(freePrSlots(jobs, 6), 2);
  assert.equal(freePrSlots([...jobs, job("queued_greptile", true), job("greptile_blocked", true)], 6), 0);
});
