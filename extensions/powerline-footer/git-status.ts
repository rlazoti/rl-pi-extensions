import { spawn } from "node:child_process";
import type { GitStatus } from "./types.js";

interface CachedGitStatus {
  staged: number;
  unstaged: number;
  untracked: number;
  timestamp: number;
}

interface CachedBranch {
  branch: string | null;
  timestamp: number;
}

const CACHE_TTL_MS = 5_000;
const BRANCH_TTL_MS = 5_000;
let cachedStatus: CachedGitStatus | null = null;
let cachedBranch: CachedBranch | null = null;
let pendingFetch: Promise<void> | null = null;
let pendingBranchFetch: Promise<void> | null = null;
let invalidationCounter = 0; // Track invalidations to prevent stale updates
let branchInvalidationCounter = 0;

/**
 * Runs one git command and resolves with trimmed stdout, or null when it failed,
 * timed out, or could not start. The seams below take one so a test can answer
 * git without a subprocess; production always uses {@link runGit}.
 */
export type GitRunner = (args: string[], timeoutMs?: number) => Promise<string | null>;

/** The piece of a child process `runGit` uses, so a fake need not be a ChildProcess. */
export interface GitProcess {
  stdout: { on(event: "data", listener: (chunk: string | Buffer) => void): void };
  on(event: "close", listener: (code: number | null) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  kill(): void;
}

/** Starts a git process. `env` is ready to hand to spawn, locks included. */
export type GitSpawn = (args: string[], options: { env: NodeJS.ProcessEnv }) => GitProcess;

const spawnGit: GitSpawn = (args, options) =>
  spawn("git", args, { stdio: ["ignore", "pipe", "pipe"], env: options.env }) as unknown as GitProcess;


/**
 * Parse git status --porcelain output
 * 
 * Format: XY filename
 * X = index status, Y = working tree status
 * ?? = untracked
 * Other X values = staged
 * Other Y values = unstaged
 */
function parseGitStatusOutput(output: string): { staged: number; unstaged: number; untracked: number } {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (const line of output.split("\n")) {
    if (!line) continue;
    const x = line[0];
    const y = line[1];

    if (x === "?" && y === "?") {
      untracked++;
      continue;
    }

    // X position (index/staged)
    if (x && x !== " " && x !== "?") {
      staged++;
    }

    // Y position (working tree/unstaged)
    if (y && y !== " ") {
      unstaged++;
    }
  }

  return { staged, unstaged, untracked };
}

/**
 * Run one git command with a deadline.
 *
 * `spawnGit` is a seam for the process itself — the timeout, the kill, and the
 * `GIT_OPTIONAL_LOCKS=0` that keeps a read-only poll from touching the index are
 * exactly the behaviour worth pinning, and they live here rather than in the
 * cache above. Null uses the real `spawn`.
 */
export function runGit(
  args: string[],
  timeoutMs = 200,
  spawnProc: GitSpawn | null = null,
): Promise<string | null> {
  const start = spawnProc ?? spawnGit;
  return new Promise((resolve) => {
    const proc = start(args, {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });

    let stdout = "";
    let resolved = false;

    const finish = (result: string | null) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeoutId);
      resolve(result);
    };

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    proc.on("close", (code) => {
      finish(code === 0 ? stdout.trim() : null);
    });

    proc.on("error", () => {
      finish(null);
    });

    const timeoutId = setTimeout(() => {
      proc.kill();
      finish(null);
    }, timeoutMs);
  });
}

/**
 * Fetch current git branch asynchronously.
 * For detached HEAD, returns the short commit SHA (matches provider's "detached" behavior).
 */
async function fetchGitBranch(run: GitRunner = runGit): Promise<string | null> {
  const branch = await run(["branch", "--show-current"]);
  if (branch === null) return null;
  if (branch) return branch;

  const sha = await run(["rev-parse", "--short", "HEAD"]);
  return sha ? `${sha} (detached)` : "detached";
}

/**
 * Fetch git status asynchronously
 */
async function fetchGitStatus(run: GitRunner = runGit): Promise<{ staged: number; unstaged: number; untracked: number } | null> {
  const output = await run(["status", "--porcelain"], 500);
  if (output === null) return null;
  return parseGitStatusOutput(output);
}

/**
 * Get the current git branch with caching.
 * Falls back to provider branch if our cache is empty.
 *
 * `run` defaults to the real git runner; it exists so the cache's timing rules
 * can be tested without a repository behind them.
 */
export function getCurrentBranch(providerBranch: string | null, run: GitRunner | null = null): string | null {
  const now = Date.now();

  // Return cached if fresh
  if (cachedBranch && now - cachedBranch.timestamp < BRANCH_TTL_MS) {
    return cachedBranch.branch;
  }

  // Trigger background fetch if not already pending
  if (!pendingBranchFetch) {
    const fetchId = branchInvalidationCounter;
    pendingBranchFetch = fetchGitBranch(run ?? runGit).then((result) => {
      // Cache result if no invalidation happened (including null for non-git dirs)
      if (fetchId === branchInvalidationCounter) {
        cachedBranch = {
          branch: result,
          timestamp: Date.now(),
        };
      }
      pendingBranchFetch = null;
    });
  }

  // Return stale cache while refreshing; only use provider before first fetch
  return cachedBranch ? cachedBranch.branch : providerBranch;
}

/**
 * Get git status with caching.
 * Returns cached value if within TTL, otherwise triggers async fetch.
 * This is designed for synchronous render() calls - returns last known value
 * while refreshing in background.
 */
export function getGitStatus(providerBranch: string | null, run: GitRunner | null = null): GitStatus {
  const now = Date.now();
  const branch = getCurrentBranch(providerBranch, run);

  // Return cached if fresh
  if (cachedStatus && now - cachedStatus.timestamp < CACHE_TTL_MS) {
    return { 
      branch, 
      staged: cachedStatus.staged,
      unstaged: cachedStatus.unstaged,
      untracked: cachedStatus.untracked,
    };
  }

  // Trigger background fetch if not already pending
  if (!pendingFetch) {
    const fetchId = invalidationCounter; // Capture current counter
    pendingFetch = fetchGitStatus(run ?? runGit).then((result) => {
      // Cache result if no invalidation happened (including null for non-git dirs)
      if (fetchId === invalidationCounter) {
        cachedStatus = result
          ? { staged: result.staged, unstaged: result.unstaged, untracked: result.untracked, timestamp: Date.now() }
          : { staged: 0, unstaged: 0, untracked: 0, timestamp: Date.now() };
      }
      pendingFetch = null;
    });
  }

  // Return last cached or empty
  if (cachedStatus) {
    return { 
      branch, 
      staged: cachedStatus.staged,
      unstaged: cachedStatus.unstaged,
      untracked: cachedStatus.untracked,
    };
  }

  return { branch, staged: 0, unstaged: 0, untracked: 0 };
}

/**
 * Force refresh git status (call when you know files changed)
 */
export function invalidateGitStatus(): void {
  cachedStatus = null;
  invalidationCounter++; // Increment to invalidate any pending fetches
}

/**
 * Force refresh git branch (call when you know branch might have changed)
 */
export function invalidateGitBranch(): void {
  cachedBranch = null;
  branchInvalidationCounter++;
}

/**
 * Drop every cache and in-flight marker, back to what a fresh process holds.
 *
 * The caches above are module state, which is right for a status bar (one bar per
 * process) and wrong for a test that wants to start from nothing. Only the tests
 * call this.
 */
export function resetGitStatusCaches(): void {
  cachedStatus = null;
  cachedBranch = null;
  pendingFetch = null;
  pendingBranchFetch = null;
  invalidationCounter++;
  branchInvalidationCounter++;
}
