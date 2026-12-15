import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Ignored paths we can always rebuild (installs, build output, caches). Anything else ignored counts as a real file. */
const REBUILDABLE = /(^|\/)(node_modules|dist|build|\.next|\.turbo|\.cache|coverage|\.husky\/_)(\/|$)|\.tsbuildinfo$/;

export interface CleanupOptions {
  dataDir: string;
  /** Start cleaning when the volume is fuller than this (0–1). */
  startAt?: number;
  /** Never touch a thread folder used more recently than this. */
  minIdleMs?: number;
  /** Threads with a run in progress. */
  isActive?: (threadKey: string) => boolean;
  /** Injected for tests. */
  usage?: (dir: string) => number;
  pruneStore?: (dataDir: string) => Promise<void>;
  now?: number;
}

export interface CleanupResult {
  ran: boolean;
  removedWorktrees: string[];
  removedInstalls: string[];
  kept: string[];
}

export function diskUsage(dir: string): number {
  const s = fs.statfsSync(dir);
  return s.blocks === 0 ? 0 : 1 - s.bavail / s.blocks;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

/** Most recent mtime of the thread folder, its children, and each worktree's git index (touched by every commit/checkout). */
function lastUsed(threadDir: string): number {
  let latest = fs.statSync(threadDir).mtimeMs;
  for (const name of fs.readdirSync(threadDir)) {
    const child = path.join(threadDir, name);
    latest = Math.max(latest, fs.statSync(child).mtimeMs);
    for (const marker of [".git", "node_modules"]) {
      const p = path.join(child, marker);
      if (fs.existsSync(p)) latest = Math.max(latest, fs.statSync(p).mtimeMs);
    }
  }
  return latest;
}

/**
 * A worktree is safe to delete only if everything in it is on GitHub or rebuildable:
 * no uncommitted or untracked files, no ignored files outside installs/caches,
 * no commits missing from the remote, and no merge/rebase in progress.
 */
async function isDisposable(repoDir: string): Promise<boolean> {
  try {
    const status = await git(repoDir, "status", "--porcelain", "--ignored", "--untracked-files=all");
    for (const line of status.split("\n").filter(Boolean)) {
      if (!line.startsWith("!! ")) return false;
      if (!REBUILDABLE.test(line.slice(3))) return false;
    }
    const unpushed = await git(repoDir, "log", "--oneline", "HEAD", "--not", "--remotes");
    if (unpushed.trim()) return false;
    const gitDir = (await git(repoDir, "rev-parse", "--absolute-git-dir")).trim();
    for (const f of ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply"]) {
      if (fs.existsSync(path.join(gitDir, f))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function defaultPruneStore(dataDir: string): Promise<void> {
  // node_modules are hard links into the pnpm store, so deleting them frees nothing until the store is pruned.
  const store = path.join(dataDir, ".pnpm-store", "v10");
  if (!fs.existsSync(store)) return;
  await exec("npx", ["-y", "pnpm@10", "store", "prune", "--store-dir", store], { cwd: dataDir, timeout: 10 * 60_000 });
}

/**
 * Frees space on the volume when it's nearly full by deleting old Slack-thread worktrees under <data>/work.
 * Only git worktrees whose work is all on GitHub are deleted (the branch stays in the shared clone, so the
 * thread can reopen it). Worktrees with local work only lose their node_modules. Anything that isn't a git
 * worktree (attachments, documents, exports) and everything outside <data>/work is never touched.
 */
export async function freeSpaceIfNeeded(opts: CleanupOptions): Promise<CleanupResult> {
  const {
    dataDir,
    startAt = 0.85,
    minIdleMs = 3 * 24 * 60 * 60_000,
    isActive = () => false,
    usage = diskUsage,
    pruneStore = defaultPruneStore,
    now = Date.now(),
  } = opts;
  const result: CleanupResult = { ran: false, removedWorktrees: [], removedInstalls: [], kept: [] };
  const workDir = path.join(dataDir, "work");
  if (!fs.existsSync(workDir) || usage(dataDir) < startAt) return result;
  result.ran = true;

  const threads = fs
    .readdirSync(workDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !isActive(d.name))
    .map((d) => ({ key: d.name, dir: path.join(workDir, d.name) }))
    .map((t) => ({ ...t, used: lastUsed(t.dir) }))
    .filter((t) => now - t.used >= minIdleMs)
    .sort((a, b) => a.used - b.used);

  for (const thread of threads) {
    for (const entry of fs.readdirSync(thread.dir, { withFileTypes: true })) {
      const repoDir = path.join(thread.dir, entry.name);
      if (!entry.isDirectory() || !fs.existsSync(path.join(repoDir, ".git"))) continue;
      if (await isDisposable(repoDir)) {
        fs.rmSync(repoDir, { recursive: true, force: true });
        result.removedWorktrees.push(repoDir);
      } else {
        result.kept.push(repoDir);
        const modules = path.join(repoDir, "node_modules");
        if (fs.existsSync(modules)) {
          fs.rmSync(modules, { recursive: true, force: true });
          result.removedInstalls.push(modules);
        }
      }
    }
    if (fs.readdirSync(thread.dir).length === 0) fs.rmdirSync(thread.dir);
  }

  if (result.removedWorktrees.length || result.removedInstalls.length) {
    try {
      await pruneStore(dataDir);
    } catch (error) {
      console.warn("[cleanup] couldn't prune the pnpm store:", error);
    }
  }
  return result;
}
