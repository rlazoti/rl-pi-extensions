/**
 * The lock, tested against real filesystems and real processes.
 *
 * Each case is a rule a store built on top of `withLock` relies on: two live
 * processes never share the guarded region (zero lost updates, with a sleep
 * between read and write that makes any gap visible); a lock whose owner died
 * is broken instead of wedging the file forever; a lock whose owner lives is
 * waited for and then reported, never stolen; a throwing section still
 * releases; and a lock path aimed through a symlink is refused, because a
 * lock whose removal can be pointed at any file on disk guards nothing.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

import { LockSymlinkError, LockTimeoutError, withLock } from "./lock.ts";

const dirs: string[] = [];
beforeEach(() => {
	dirs.push(mkdtempSync(join(tmpdir(), "st-lock-")));
});
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const dir = () => dirs[dirs.length - 1]!;
const at = (name: string) => join(dir(), name);
const lockModule = () => join(process.cwd(), "extensions/scheduled-tasks/lock.ts");
const sleepHelper = `const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);`;

/** A pid the OS has definitely seen leave: a child already reaped by spawnSync. */
function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
	assert.equal(child.status, 0);
	return child.pid;
}

function runHelper(script: string, args: string[]): Promise<void> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(process.execPath, [script, ...args], { stdio: "inherit" });
		child.on("error", rejectPromise);
		child.on("exit", (code) => {
			if (code === 0) resolvePromise();
			else rejectPromise(new Error(`helper exited ${code}`));
		});
	});
}

describe("mutual exclusion under real concurrent writers", () => {
	it("serialises increments across processes, losing none", async () => {
		const counterPath = at("counter");
		const lockPath = `${counterPath}.lock`;
		writeFileSync(counterPath, "0", "utf8");

		// Read, sleep, write: with the lock removed or broken, the sleep
		// guarantees the overlapping readers this test counts on.
		const helper = at("increment.mjs");
		writeFileSync(
			helper,
			`
			import { readFileSync, writeFileSync } from "node:fs";
			import { withLock } from ${JSON.stringify(lockModule())};
			${sleepHelper}
			const [counterPath, lockPath] = process.argv.slice(2);
			for (let i = 0; i < 5; i++) {
				withLock(lockPath, () => {
					const seen = Number(readFileSync(counterPath, "utf8"));
					sleep(3);
					writeFileSync(counterPath, String(seen + 1), "utf8");
				});
			}
			`,
			"utf8",
		);

		await Promise.all([
			runHelper(helper, [counterPath, lockPath]),
			runHelper(helper, [counterPath, lockPath]),
			runHelper(helper, [counterPath, lockPath]),
			runHelper(helper, [counterPath, lockPath]),
		]);

		assert.equal(readFileSync(counterPath, "utf8"), "20", "4 writers x 5 increments, zero lost updates");
		assert.equal(existsSync(lockPath), false, "every writer released");
	});
});

describe("stale locks", () => {
	it("breaks a lock whose pid is gone and proceeds", () => {
		const lockPath = at("thing.lock");
		writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), createdAt: Date.now() - 60_000 }), "utf8");

		const value = withLock(lockPath, () => "proceeded", { timeoutMs: 500 });
		assert.equal(value, "proceeded", "a crashed owner cannot wedge the file");
		assert.equal(existsSync(lockPath), false, "the stolen lock is released like any other");
	});

	it("breaks a bare-pid lock file left by another repo convention", () => {
		const lockPath = at("bare.lock");
		writeFileSync(lockPath, String(deadPid()), "utf8");

		assert.equal(withLock(lockPath, () => true, { timeoutMs: 500 }), true);
	});
});

describe("live locks", () => {
	it("waits for a live owner and then throws the named timeout error", () => {
		const lockPath = at("live.lock");
		const contents = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
		writeFileSync(lockPath, contents, "utf8");

		const started = Date.now();
		assert.throws(() => withLock(lockPath, () => "never", { timeoutMs: 150 }), LockTimeoutError);
		assert.ok(Date.now() - started >= 140, "it actually waited out the timeout");
		assert.equal(readFileSync(lockPath, "utf8"), contents, "a timed-out lock stays with its live owner");
	});

	it("waits for a live owner and the file is usable once that process releases", async () => {
		const lockPath = at("queued.lock");
		const holder = at("hold.mjs");
		writeFileSync(
			holder,
			`
			import { writeFileSync } from "node:fs";
			import { withLock } from ${JSON.stringify(lockModule())};
			${sleepHelper}
			const [lockPath, heldFlag] = process.argv.slice(2);
			withLock(lockPath, () => {
				writeFileSync(heldFlag, "held", "utf8");
				sleep(300);
			});
			`,
			"utf8",
		);

		// The parent waits asynchronously while the holder lives, and only
		// calls `withLock` once it is gone: a blocking sync wait here would
		// pin the test thread exactly while a spawned child is exiting — the
		// shape in which a lock.ts spin once hid from the reporter (every
		// loop path now respects the deadline, and this one does not need
		// to block). Cross-process queueing behind a live owner is proven by
		// the helpers above actually queueing in their own processes;
		// blocking-then-timeout on this thread is the test above.
		const heldFlag = at("holder-held");
		const child = spawn(process.execPath, [holder, lockPath, heldFlag], { stdio: "ignore" });
		const exited = new Promise<number | null>((resolvePromise, rejectPromise) => {
			child.on("error", rejectPromise);
			child.on("exit", (code) => resolvePromise(code));
		});

		const deadline = Date.now() + 3_000;
		while (!existsSync(heldFlag)) {
			if (Date.now() > deadline) throw new Error("holder never took the lock");
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
		}
		assert.equal(existsSync(lockPath), true, "the live holder's lock file stands while it lives");

		assert.equal(await exited, 0);
		assert.equal(existsSync(lockPath), false, "a process that exits cleanly releases its lock");
		const value = withLock(lockPath, () => "acquired after release", { timeoutMs: 500 });
		assert.equal(value, "acquired after release", "and the next writer goes straight through");
	});
});

describe("release", () => {
	it("releases the lock even when fn throws", () => {
		const lockPath = at("throw.lock");
		assert.throws(
			() =>
				withLock(lockPath, () => {
					throw new Error("boom in the section");
				}),
			/boom in the section/,
		);
		assert.equal(existsSync(lockPath), false, "finally released; the file is not wedged");
	});

	it("records the owner pid and a timestamp while held", () => {
		const lockPath = at("owned.lock");
		withLock(lockPath, () => {
			const owner = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; createdAt?: number };
			assert.equal(owner.pid, process.pid);
			assert.equal(typeof owner.createdAt, "number");
		});
	});
});

describe("symlink refusal", () => {
	it("refuses a lock path that is a symlink and touches neither link nor target", () => {
		const target = at("someone-elses-file");
		writeFileSync(target, "precious", "utf8");
		const lockPath = at("evil.lock");
		symlinkSync(target, lockPath);

		assert.throws(() => withLock(lockPath, () => "never", { timeoutMs: 200 }), LockSymlinkError);
		assert.equal(readFileSync(target, "utf8"), "precious", "the target was never opened or replaced");
		assert.equal(existsSync(target), true, "the target was never unlinked");
	});

	it("refuses a symlink pointing at nothing", () => {
		const lockPath = at("dangling.lock");
		symlinkSync(at("does-not-exist"), lockPath);

		assert.throws(() => withLock(lockPath, () => "never", { timeoutMs: 200 }), LockSymlinkError);
	});
});
