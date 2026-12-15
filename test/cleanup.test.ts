import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { freeSpaceIfNeeded } from "../src/cleanup.js";

const DAY = 24 * 60 * 60_000;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });

/** <data>/repos/o/app (bare-ish origin + clone) and a helper that adds a worktree per thread. */
function setup() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-"));
  const origin = path.join(data, "origin.git");
  const clone = path.join(data, "repos", "o", "app");
  git(data, "init", "-q", "--bare", "-b", "main", origin);
  fs.mkdirSync(clone, { recursive: true });
  git(clone, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(clone, ".gitignore"), "node_modules/\n.env\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "init");
  git(clone, "remote", "add", "origin", origin);
  git(clone, "push", "-q", "origin", "main");
  git(clone, "fetch", "-q", "origin");

  const thread = (key: string) => {
    const dir = path.join(data, "work", key);
    fs.mkdirSync(dir, { recursive: true });
    const wt = path.join(dir, "app");
    git(clone, "worktree", "add", "-q", "-b", `parcerito/${key}`, wt, "origin/main");
    fs.mkdirSync(path.join(wt, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(wt, "node_modules", "pkg", "index.js"), "");
    return { dir, wt };
  };
  return { data, clone, thread };
}

const old = Date.now() + 10 * DAY;
const full = () => 0.95;
const noPrune = async () => {};

test("does nothing while the volume has room", async () => {
  const { data, thread } = setup();
  const { wt } = thread("t1");
  const result = await freeSpaceIfNeeded({ dataDir: data, usage: () => 0.5, now: old, pruneStore: noPrune });
  assert.equal(result.ran, false);
  assert.ok(fs.existsSync(wt));
});

test("deletes clean, pushed worktrees but keeps attachments and other files in the thread", async () => {
  const { data, thread } = setup();
  const { dir, wt } = thread("t1");
  fs.mkdirSync(path.join(dir, ".attachments"));
  fs.writeFileSync(path.join(dir, ".attachments", "visit-note.pdf"), "pdf");
  fs.writeFileSync(path.join(dir, "export.csv"), "a,b");

  let pruned = false;
  const result = await freeSpaceIfNeeded({ dataDir: data, usage: full, now: old, pruneStore: async () => void (pruned = true) });
  assert.deepEqual(result.removedWorktrees, [wt]);
  assert.ok(!fs.existsSync(wt));
  assert.ok(fs.existsSync(path.join(dir, ".attachments", "visit-note.pdf")));
  assert.ok(fs.existsSync(path.join(dir, "export.csv")));
  assert.ok(pruned);
});

test("keeps worktrees with local work and only drops their node_modules", async () => {
  const { data, thread } = setup();
  const untracked = thread("untracked");
  fs.writeFileSync(path.join(untracked.wt, "patient-summary.docx"), "doc");
  const ignored = thread("ignored");
  fs.writeFileSync(path.join(ignored.wt, ".env"), "SECRET=1");
  const unpushed = thread("unpushed");
  fs.writeFileSync(path.join(unpushed.wt, "fix.ts"), "x");
  git(unpushed.wt, "add", ".");
  git(unpushed.wt, "commit", "-q", "-m", "local only");

  const result = await freeSpaceIfNeeded({ dataDir: data, usage: full, now: old, pruneStore: noPrune });
  assert.deepEqual(result.removedWorktrees, []);
  for (const { wt } of [untracked, ignored, unpushed]) {
    assert.ok(fs.existsSync(wt));
    assert.ok(!fs.existsSync(path.join(wt, "node_modules")));
  }
  assert.ok(fs.existsSync(path.join(untracked.wt, "patient-summary.docx")));
  assert.ok(fs.existsSync(path.join(ignored.wt, ".env")));
});

test("skips recent and active threads", async () => {
  const { data, thread } = setup();
  const recent = thread("recent");
  const active = thread("active");
  const result = await freeSpaceIfNeeded({
    dataDir: data,
    usage: full,
    now: Date.now() + DAY,
    isActive: (key) => key === "active",
    pruneStore: noPrune,
  });
  assert.equal(result.ran, true);
  assert.ok(fs.existsSync(path.join(recent.wt, "node_modules")));
  assert.ok(fs.existsSync(path.join(active.wt, "node_modules")));
});

test("a deleted thread can reopen its branch", async () => {
  const { data, clone, thread } = setup();
  const { wt } = thread("t1");
  await freeSpaceIfNeeded({ dataDir: data, usage: full, now: old, pruneStore: noPrune });
  git(clone, "worktree", "prune");
  git(clone, "worktree", "add", "-q", wt, "parcerito/t1");
  assert.ok(fs.existsSync(path.join(wt, ".gitignore")));
});
