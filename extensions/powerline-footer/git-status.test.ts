/**
 * git-status: the cache rules of a synchronous render() sitting on top of an
 * asynchronous git call. A fake runner answers git without a repository and
 * holds its answer open, so a case can read the bar while a fetch is still in
 * flight — the only state this module exists to manage. `runGit` is then tested
 * against a fake process directly: the lock guard, the deadline, and the kill
 * are behaviour of their own, and hiding them behind the runner would leave the
 * parts that touch a real index unexamined.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { EventEmitter } from "node:events";
import {
  getGitStatus,
  invalidateGitBranch,
  invalidateGitStatus,
  resetGitStatusCaches,
  runGit,
  type GitProcess,
  type GitRunner,
  type GitSpawn,
} from "./git-status.ts";

/** Lets the module's promise chains settle after a reply is handed out. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A git runner whose replies the test decides, one verb at a time: `branch`,
 * `status`, `rev-parse`. Unanswered calls stay open, which is how "while the
 * fetch is in flight" gets tested without a subprocess.
 */
function fakeGit() {
  const calls: string[][] = [];
  const open: Array<{ args: string[]; resolve: (value: string | null) => void; done: boolean }> = [];

  const run: GitRunner = (args) =>
    new Promise<string | null>((resolve) => {
      calls.push(args);
      open.push({ args, resolve, done: false });
    });

  return {
    run,
    calls,
    /** Answer the first still-open call whose first arg is `verb`. */
    reply(verb: string, value: string | null): void {
      const call = open.find((c) => !c.done && c.args[0] === verb);
      assert.ok(call, `no open git call for "${verb}" — calls so far: ${JSON.stringify(calls)}`);
      call.done = true;
      call.resolve(value);
    },
    /** Verbs asked for since `from`, e.g. to prove a fetch was or wasn't re-run. */
    verbsSince(from: number): string[] {
      return calls.slice(from).map((args) => args[0]);
    },
    /** Answer everything still open so no promise outlives the test. */
    async close(value = ""): Promise<void> {
      for (const verb of ["branch", "rev-parse", "status"]) {
        while (open.some((c) => !c.done && c.args[0] === verb)) this.reply(verb, value);
      }
      await flush();
    },
  };
}

describe("git-status cache", () => {
  beforeEach(() => {
    resetGitStatusCaches();
  });

  afterEach(async () => {
    resetGitStatusCaches();
    mock.restoreAll();
    await flush();
  });

  it("returns the provider branch and zero counts on the first synchronous call", async () => {
    const git = fakeGit();
    const status = getGitStatus("main", git.run);

    // Nothing has come back yet: the bar shows what Pi knew and no counts.
    assert.equal(status.branch, "main");
    assert.deepEqual({ staged: status.staged, unstaged: status.unstaged, untracked: status.untracked }, {
      staged: 0,
      unstaged: 0,
      untracked: 0,
    });
    assert.deepEqual(git.verbsSince(0).sort(), ["branch", "status"]);
    await git.close();
  });

  it("falls back to the provider branch only until the first fetch lands", async () => {
    const git = fakeGit();
    assert.equal(getGitStatus("provider", git.run).branch, "provider");

    git.reply("branch", "feature");
    git.reply("status", "");
    await flush();

    assert.equal(getGitStatus("provider", git.run).branch, "feature");
    await git.close();
  });

  it("parses porcelain output and caches the counts", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", "feature");
    // runGit trims stdout, so the first line's X column survives but not its
    // leading space — real git output starts the same way after the trim.
    git.reply("status", "A  staged.txt\n M mod.txt\n?? new.txt");
    await flush();

    const result = getGitStatus(null, git.run);
    assert.equal(result.branch, "feature");
    assert.deepEqual({ staged: result.staged, unstaged: result.unstaged, untracked: result.untracked }, {
      staged: 1,
      unstaged: 1,
      untracked: 1,
    });
    await git.close();
  });

  it("counts every porcelain shape exactly once", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", "main");
    // Trimmed as runGit trims: the first line keeps its X column either way.
    git.reply(
      "status",
      [
        "M  staged-only",
        "?? untracked1",
        "?? untracked2",
        " M unstaged-only",
        "MM both-modified",
        "", // a trailing newline is not a file
      ].join("\n"),
    );
    await flush();

    const r = getGitStatus(null, git.run);
    assert.deepEqual({ staged: r.staged, unstaged: r.unstaged, untracked: r.untracked }, {
      staged: 2,
      unstaged: 2,
      untracked: 2,
    });
    await git.close();
  });

  it("names a detached HEAD by its short SHA", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", ""); // branch --show-current is empty when detached
    await flush();
    git.reply("rev-parse", "abc1234");
    git.reply("status", "");
    await flush();

    assert.equal(getGitStatus(null, git.run).branch, "abc1234 (detached)");
    await git.close();
  });

  it("says plain detached when even the SHA lookup fails", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", "");
    await flush();
    git.reply("rev-parse", null); // non-zero exit
    git.reply("status", "");
    await flush();

    assert.equal(getGitStatus(null, git.run).branch, "detached");
    await git.close();
  });

  it("reports no branch and no counts when git itself fails", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", null);
    git.reply("status", null);
    await flush();

    const r = getGitStatus(null, git.run);
    assert.equal(r.branch, null);
    assert.deepEqual({ staged: r.staged, unstaged: r.unstaged, untracked: r.untracked }, {
      staged: 0,
      unstaged: 0,
      untracked: 0,
    });
  });

  it("asks git again after both invalidations", async () => {
    const git = fakeGit();
    getGitStatus("main", git.run);
    git.reply("branch", "first");
    git.reply("status", " M x\n");
    await flush();
    assert.equal(getGitStatus(null, git.run).branch, "first"); // within TTL: cached

    invalidateGitBranch();
    invalidateGitStatus();

    const before = git.calls.length;
    getGitStatus(null, git.run);
    assert.deepEqual(git.verbsSince(before).sort(), ["branch", "status"]);
    await git.close();
  });

  it("discards a branch result that lands after an invalidation", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    invalidateGitBranch(); // the fetch above is still open
    git.reply("branch", "stale\n");
    git.reply("status", "");
    await flush();

    const before = git.calls.length;
    getGitStatus("provider", git.run);
    assert.ok(git.verbsSince(before).includes("branch"), "stale branch must not have been cached");
    await git.close();
  });

  it("discards status counts that land after an invalidation", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", "main");
    invalidateGitStatus(); // before the status reply, so its result is thrown away
    git.reply("status", " M a\nA  b\n");
    await flush();

    const before = git.calls.length;
    getGitStatus(null, git.run);
    assert.ok(git.verbsSince(before).includes("status"), "stale counts must not have been cached");
    await git.close();
  });

  it("holds a result for five seconds, then refreshes without dropping it", async () => {
    let nowMs = 1_000;
    mock.method(Date, "now", () => nowMs);

    const git = fakeGit();
    getGitStatus(null, git.run);
    git.reply("branch", "main");
    git.reply("status", "A  a.txt\n");
    await flush();

    const callsBefore = git.calls.length;
    nowMs = 5_999; // one ms inside the TTL
    const cached = getGitStatus(null, git.run);
    assert.equal(cached.branch, "main");
    assert.equal(cached.staged, 1);
    assert.equal(git.calls.length, callsBefore, "a fresh cache must not re-run git");

    nowMs = 6_001;
    const stale = getGitStatus(null, git.run);
    // The stale value stays on screen while the refresh runs — the bar never blanks.
    assert.equal(stale.branch, "main");
    assert.equal(stale.staged, 1);
    assert.deepEqual(git.verbsSince(callsBefore).sort(), ["branch", "status"]);
    await git.close();
  });

  it("does not stack up fetches while one is in flight", async () => {
    const git = fakeGit();
    getGitStatus(null, git.run);
    const before = git.calls.length;
    getGitStatus(null, git.run);
    getGitStatus(null, git.run);
    assert.equal(git.calls.length, before, "a repaint per frame must not spawn a fetch per frame");
    await git.close();
  });
});

describe("runGit", () => {
  /** A fake process: records the spawn, and the test drives its events. */
  function fakeProcess() {
    const emitter = new EventEmitter() as EventEmitter & { kill(): void; stdout: EventEmitter };
    const stdout = new EventEmitter();
    let killed = 0;
    emitter.stdout = stdout;
    emitter.kill = () => {
      killed++;
    };
    const spawns: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawnProc: GitSpawn = (args, options) => {
      spawns.push({ args, env: options.env });
      return emitter as unknown as GitProcess;
    };
    return {
      spawns,
      spawnProc,
      killed: () => killed,
      emitData: (chunk: string) => stdout.emit("data", Buffer.from(chunk)),
      close: (code: number | null) => emitter.emit("close", code),
      fail: () => emitter.emit("error", new Error("ENOENT")),
    };
  }

  it("asks git read-only and says so with GIT_OPTIONAL_LOCKS", async () => {
    const proc = fakeProcess();
    const result = runGit(["status", "--porcelain"], 500, proc.spawnProc);
    proc.emitData(" M a.txt\n");
    proc.close(0);

    assert.equal(await result, "M a.txt");
    assert.deepEqual(proc.spawns[0].args, ["status", "--porcelain"]);
    assert.equal(proc.spawns[0].env.GIT_OPTIONAL_LOCKS, "0", "a poll must not touch the index lock");
  });

  it("returns null when git exits non-zero", async () => {
    const proc = fakeProcess();
    const result = runGit(["branch", "--show-current"], 200, proc.spawnProc);
    proc.emitData("ignored\n");
    proc.close(128);

    assert.equal(await result, null);
  });

  it("returns null when the process cannot start", async () => {
    const proc = fakeProcess();
    const result = runGit(["status"], 200, proc.spawnProc);
    proc.fail();

    assert.equal(await result, null);
  });

  it("kills a process that outlives its deadline", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const proc = fakeProcess();
      const result = runGit(["status", "--porcelain"], 500, proc.spawnProc);

      await mock.timers.tick(499);
      assert.equal(proc.killed(), 0, "the deadline is 500ms, not sooner");
      await mock.timers.tick(1);

      assert.equal(proc.killed(), 1);
      assert.equal(await result, null);
    } finally {
      mock.timers.reset();
    }
  });
});
