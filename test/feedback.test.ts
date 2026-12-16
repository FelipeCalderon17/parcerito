import assert from "node:assert/strict";
import { test } from "node:test";
import { nextFeedbackJob, planFeedback } from "../src/autopilot/feedback.js";
import { feedbackIssueDescription } from "../src/autopilot/index.js";
import type { PromptJob } from "../src/autopilot/jobs.js";
import { chartUrl, type FeedbackItem, renderQuestions } from "../src/autopilot/questions.js";

const NOW = Date.parse("2026-12-16T16:00:00Z");

const item = (id: string, over: Partial<FeedbackItem> = {}): FeedbackItem => ({
  id,
  createdAt: "2026-12-16T15:00:00Z",
  action: "reject",
  ehr: "netsmart",
  formId: "form-1",
  formKey: "netsmart_soc_rn",
  formName: "Netsmart SOC RN",
  fieldId: "field-1",
  fieldKey: "lime.primary_caregiver",
  fieldLabel: "Primary caregiver",
  taskId: "task-1",
  caseId: "case-1",
  orgId: "org-1",
  ...over,
});

const job = (key: string, over: Partial<PromptJob> = {}): PromptJob => ({
  key,
  channel: "C1",
  channelName: "feedback",
  rootTs: "",
  permalink: "",
  title: key,
  reason: "",
  mode: "live",
  state: "backlog",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  log: [],
  ...over,
});

test("planFeedback groups by form field, joins active jobs, skips known ids", () => {
  const running = job("fb-form-1-field-1", { state: "queued_fix", feedback: { items: [item("a")], priority: "new" } });
  const slack = job("C9-1", { state: "awaiting_approval", understanding: { topic: "", summary: "", questions: [], fields: [{ formKey: "axxess_soc_rn", fieldKey: "M1800" }] } });
  const plan = planFeedback(
    [
      item("a"), // already in a job
      item("b"), // same field as the running job
      item("c", { formId: "form-2", formKey: "axxess_soc_rn", fieldId: "f-m1800", fieldKey: "M1800", ehr: "axxess" }), // the Slack job's field
      item("d", { fieldId: "field-2", fieldKey: "lime.other", createdAt: "2026-12-01T00:00:00Z" }), // new field, old
      item("e", { fieldId: "field-2", fieldKey: "lime.other", createdAt: "2026-12-02T00:00:00Z" }),
      item("f", { formId: "form-3", fieldId: "field-3" }), // new field, fresh
    ],
    [running, slack],
    NOW,
  );
  assert.deepEqual(
    plan.joins.map((j) => [j.key, j.items.map((i) => i.id)]),
    [
      ["fb-form-1-field-1", ["b"]],
      ["C9-1", ["c"]],
    ],
  );
  assert.deepEqual(
    plan.creates.map((c) => [c.items.map((i) => i.id), c.priority]),
    [
      [["d", "e"], "backlog"],
      [["f"], "new"],
    ],
  );
});

test("planFeedback starts a new job when the field's last job is finished", () => {
  const done = job("fb-form-1-field-1", { state: "closed", feedback: { items: [item("a")], priority: "new" } });
  const plan = planFeedback([item("b")], [done], NOW);
  assert.equal(plan.joins.length, 0);
  assert.equal(plan.creates.length, 1);
});

test("nextFeedbackJob: new first, then the backlog with the most feedback; waits while the Mac is full", () => {
  const small = job("small", { feedback: { items: [item("1", { createdAt: "2026-12-01T00:00:00Z" })], priority: "backlog" } });
  const big = job("big", { feedback: { items: [item("2"), item("3"), item("4")], priority: "backlog" } });
  const fresh = job("fresh", { feedback: { items: [item("5")], priority: "new" } });
  assert.equal(nextFeedbackJob([small, big, fresh])?.key, "fresh");
  assert.equal(nextFeedbackJob([small, big])?.key, "big");
  const busy = [1, 2, 3, 4].map((n) => job(`q${n}`, { state: "queued_understand" }));
  assert.equal(nextFeedbackJob([...busy, big]), undefined);
  assert.equal(nextFeedbackJob([...busy.slice(1), big])?.key, "big");
});

test("feedback questions tag the EHR's owners and link the charts, with no FYI line", () => {
  const text = renderQuestions(
    { topic: "caregiver", summary: "", questions: [{ text: "Which box?", options: [{ text: "A", suggested: true, reason: "Manual" }, { text: "B" }] }] },
    { ehr: "netsmart", feedback: [item("a"), item("b", { taskId: "task-2" })] },
  );
  assert.match(text, /^<@U0AGD7E7NKD> <@U0AC8JW9HQ9> 2 reviewers gave feedback on \*Primary caregiver\* in \*Netsmart SOC RN\*/);
  assert.match(text, /chart 1>, <https:\/\/app\.getlimeai\.com\/cases\/case-1\?tab=tasks&taskId=task-2&orgId=org-1\|chart 2>/);
  assert.doesNotMatch(text, /FYI/);
  assert.match(text, /a\) A ← my suggestion, because manual/);
});

test("chartUrl needs the case; the Linear description has counts and charts only", () => {
  assert.equal(chartUrl({ taskId: "t", caseId: undefined }), undefined);
  const description = feedbackIssueDescription([item("a"), item("b", { action: "missing_value" })]);
  assert.match(description, /2 feedback: 1 rejected, 1 missing value, 0 comment\./);
  assert.match(description, /\[Chart 1\]\(https:\/\/app\.getlimeai\.com\/cases\/case-1/);
});

test("blockedReason gives the card one short sentence, falling back on old jobs' log", async () => {
  const { blockedReason } = await import("../src/autopilot/jobs.js");
  assert.equal(blockedReason(job("a", { state: "fix_blocked", blocked: "Values were typed by hand." })), "Values were typed by hand.");
  assert.match(blockedReason(job("b", { state: "fix_blocked", log: [{ at: "", event: "fix stopped: not_reproduced" }] }))!, /Couldn't reproduce/);
  assert.equal(blockedReason(job("c", { state: "failed", error: "Prod refused. Long detail\nmore" })), "Prod refused.");
  assert.equal(blockedReason(job("d", { state: "pr_open", blocked: "stale" })), undefined);
});
