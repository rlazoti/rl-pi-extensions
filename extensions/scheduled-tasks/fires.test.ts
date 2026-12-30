/**
 * The two production runners, against the real thing where it exists.
 *
 * The wake is pinned as a string because the model reads it: a header naming
 * the task and its expression, the prompt under it, and the catch-up line on
 * top when missed slots collapsed into one fire. The command half runs REAL
 * child processes — `AGENTS.md`: a component that produces a command is
 * tested by running it. Timeouts, stderr capture, cwd precedence and the log
 * cap are only proven when a real `sleep` really dies and a real `seq` really
 * writes a capped file.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";

import {
	CATCH_UP_PREFIX,
	MAX_ERROR_CHARS,
	MAX_LOG_BYTES,
	WAKE_CUSTOM_TYPE,
	createCommandRunner,
	createPromptRunner,
	wakeContent,
	type SpawnLike,
} from "./fires.ts";
import type { ScheduleRecord } from "./types.ts";

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

function record(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
	return {
		id: "ci-sweep",
		kind: "prompt",
		schedule: "30m",
		status: "active",
		createdAt: new Date(T0 - 86_400_000).toISOString(),
		sessionId: "s-1",
		cwd: "",
		nextFireAt: T0,
		runCount: 0,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		prompt: "summarize last night's CI runs",
		...overrides,
	};
}

const dirs: string[] = [];
function tempDir(): string {
	// realpath up front: macOS /tmp is a symlink and `pwd` in a child prints
	// the resolved path.
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "rex-fires-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// ── the prompt runner ────────────────────────────────────────────────────────

describe("wakeContent", () => {
	it("is header, blank line, prompt — exactly what the model will read", () => {
		assert.equal(
			wakeContent(record(), false),
			"[scheduled-task ci-sweep] 30m\n\nsummarize last night's CI runs",
		);
	});

	it("the catch-up line rides on top, so the model knows the wake replaces a storm", () => {
		const catchUp = wakeContent(record(), true);
		assert.ok(catchUp.startsWith(CATCH_UP_PREFIX));
		assert.ok(catchUp.includes("[scheduled-task ci-sweep] 30m\n\n"));
	});
});

describe("createPromptRunner", () => {
	it("sends the wake as a custom message that triggers a turn", async () => {
		const sent: { message: unknown; options: unknown }[] = [];
		const pi = {
			sendMessage(message: unknown, options: unknown) {
				sent.push({ message, options });
			},
		};
		const run = createPromptRunner(pi as never);
		const result = await run(record(), false);
		assert.deepEqual(result, { ok: true });
		assert.deepEqual(sent, [
			{
				message: {
					customType: WAKE_CUSTOM_TYPE,
					content: wakeContent(record(), false),
					display: true,
				},
				options: { triggerTurn: true, deliverAs: "followUp" },
			},
		]);
	});

	it("a host that refuses the wake is a failed fire, not a rejection", async () => {
		const pi = {
			sendMessage() {
				throw new Error("no session to wake");
			},
		};
		const result = await createPromptRunner(pi as never)(record(), false);
		assert.deepEqual(result, { ok: false, error: "no session to wake" });
	});
});

// ── the command runner, with real children ───────────────────────────────────

const command = (text: string, overrides: Partial<ScheduleRecord> = {}) =>
	record({ kind: "command", command: text, prompt: undefined, ...overrides });

/** The one log file in `dir`, asserted to exist, with its text. */
function onlyLog(dir: string): { name: string; text: string; bytes: Buffer } {
	const names = readdirSync(dir);
	assert.equal(names.length, 1, `expected exactly one log file, got: ${names.join(", ")}`);
	const bytes = readFileSync(join(dir, names[0]!));
	return { name: names[0]!, text: bytes.toString("utf8"), bytes };
}

describe("createCommandRunner: real children", () => {
	it("a zero exit is a success", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir() });
		assert.deepEqual(await run(command("echo done")), { ok: true });
	});

	it("a non-zero exit with silence on stderr names the code", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir() });
		assert.deepEqual(await run(command("exit 3")), { ok: false, error: "exit code 3" });
	});

	it("stderr is the error text when there is one", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir() });
		const result = await run(command("echo oops 1>&2; exit 4"));
		assert.equal(result.ok, false);
		assert.equal(result.error, "oops");
	});

	it("the error text carries at most 2000 characters of stderr", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir() });
		const result = await run(command(`printf 'x%.0s' $(seq 1 3000) 1>&2; exit 1`));
		assert.equal(result.ok, false);
		assert.equal(result.error, "x".repeat(MAX_ERROR_CHARS));
	});

	it("a missing command is a failed fire before any spawn", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir() });
		const result = await run(record({ kind: "command", command: undefined, prompt: undefined }));
		assert.equal(result.ok, false);
		assert.match(result.error!, /no command/);
	});

	it("a command the shell cannot find fails the ordinary way", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir() });
		const result = await run(command("definitely-not-a-command-xyz"));
		assert.equal(result.ok, false);
		// What the shell calls it ("command not found" on macOS, an exit code
		// elsewhere) is the shell's business; a failed fire with words is the
		// contract.
		assert.ok(result.error && result.error.length > 0, "a silent failure is not a report");
	});

	it("a timeout kills the fire and says so — a live sleep really dies", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir(), timeoutMs: 150, killGraceMs: 80 });
		const started = Date.now();
		const result = await run(command("sleep 30"));
		const elapsed = Date.now() - started;
		assert.equal(result.ok, false);
		assert.match(result.error!, /^timed out after 150 ms/);
		assert.ok(elapsed < 5_000, `the kill took ${elapsed} ms; the process group was not reached`);
	});

	it("a timeout keeps the stderr the command left behind", async () => {
		const run = createCommandRunner({ fallbackCwd: tempDir(), timeoutMs: 150, killGraceMs: 80 });
		const result = await run(command("echo half-way 1>&2; sleep 30"));
		assert.match(result.error!, /timed out after 150 ms/);
		assert.match(result.error!, /half-way/);
	});

	it("the kill reaches the whole process group — a grandchild dies with the shell", async () => {
		// `sleep 30 &` backgrounds a grandchild; a DIRECT kill of the shell
		// would orphan it and leave it running. The fire records its pid, and
		// after the timeout that pid must be gone.
		const work = tempDir();
		const run = createCommandRunner({ fallbackCwd: work, timeoutMs: 150, killGraceMs: 80 });
		const started = Date.now();
		const result = await run(command("sleep 30 & echo $! > sleeper.pid; wait", { cwd: work }));
		assert.match(result.error!, /timed out/);
		const grandchild = Number(readFileSync(join(work, "sleeper.pid"), "utf8").trim());
		assert.ok(Number.isInteger(grandchild) && grandchild > 0, "the fire never recorded the grandchild");
		assert.throws(
			() => process.kill(grandchild, 0),
			{ code: "ESRCH" },
			`grandchild ${grandchild} survived the timeout — the direct kill was not enough`,
		);
		assert.ok(Date.now() - started < 5_000, "close waited on the streams, not just the shell");
	});
});

describe("createCommandRunner: cwd precedence", () => {
	it("the record's own cwd wins over the configured default", async () => {
		const own = tempDir();
		const configured = tempDir();
		const logs = tempDir();
		const run = createCommandRunner({ defaultProjectDir: configured, logDir: logs });
		await run(command("pwd", { cwd: own }));
		assert.equal(onlyLog(logs).text.trim(), own);
	});

	it("without a record cwd, the configured default applies", async () => {
		const configured = tempDir();
		const logs = tempDir();
		const run = createCommandRunner({ defaultProjectDir: configured, logDir: logs });
		await run(command("pwd"));
		assert.equal(onlyLog(logs).text.trim(), configured);
	});

	it("with neither, the process's own directory runs the command", async () => {
		const logs = tempDir();
		const run = createCommandRunner({ logDir: logs });
		await run(command("pwd"));
		assert.equal(onlyLog(logs).text.trim(), process.cwd());
	});
});

describe("createCommandRunner: the fire's log file", () => {
	it("combined output lands in one capped file named after the task", async () => {
		const logs = tempDir();
		const run = createCommandRunner({ fallbackCwd: tempDir(), logDir: logs });
		await run(command("echo logged-out; echo logged-err 1>&2"));
		const log = onlyLog(logs);
		assert.ok(log.name.startsWith("ci-sweep-"));
		assert.ok(log.name.endsWith(".log"));
		assert.match(log.text, /logged-out/);
		assert.match(log.text, /logged-err/);
	});

	it("a past-cap output is cut at the cap and says so — the fire's verdict is untouched", async () => {
		const logs = tempDir();
		const run = createCommandRunner({ fallbackCwd: tempDir(), logDir: logs });
		const result = await run(command("seq 1 40000")); // ~230 KB of digits
		assert.deepEqual(result, { ok: true });
		const CAP_MARKER = "\n… (output log capped)\n";
		const log = onlyLog(logs);
		assert.equal(log.bytes.length, MAX_LOG_BYTES + Buffer.byteLength(CAP_MARKER));
		assert.ok(log.text.endsWith(CAP_MARKER));
	});

	it("two fires in the same millisecond take the next free slot, not each other's bytes", async () => {
		const logs = tempDir();
		const run = createCommandRunner({ fallbackCwd: tempDir(), logDir: logs });
		const fixed = T0;
		const realNow = Date.now;
		Date.now = () => fixed;
		try {
			await run(command("echo first"));
			await run(command("echo second"));
		} finally {
			Date.now = realNow;
		}
		const names = readdirSync(logs).sort();
		assert.equal(names.length, 2);
		assert.ok(names[1]!.endsWith(".log-2"), `second log took an odd name: ${names[1]}`);
		assert.match(readFileSync(join(logs, names[0]!), "utf8"), /first/);
		assert.match(readFileSync(join(logs, names[1]!), "utf8"), /second/);
	});

	it("an unwritable log directory does not fail a running command", async () => {
		const blockFile = join(tempDir(), "blocker");
		writeFileSync(blockFile, "not a directory");
		const run = createCommandRunner({ fallbackCwd: tempDir(), logDir: blockFile });
		assert.deepEqual(await run(command("echo fine")), { ok: true });
	});
});

// ── the spawn seam: argv and hostile children, without a shell ───────────────

/** A child stand-in with the three surfaces the runner touches. */
function fakeChild() {
	const child = new EventEmitter() as EventEmitter & { pid?: number; stdout: EventEmitter; stderr: EventEmitter; kill(s?: string): boolean };
	child.pid = 4242;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.kill = () => true;
	return child;
}

describe("createCommandRunner: spawn seam", () => {
	it("spawns through a shell, in its own process group, with pipes only", async () => {
		const calls: { command: string; options: unknown }[] = [];
		const spawn: SpawnLike = (cmd, options) => {
			calls.push({ command: cmd, options });
			const child = fakeChild();
			setImmediate(() => child.emit("close", 0, null));
			return child as unknown as ChildProcess;
		};
		const run = createCommandRunner({ fallbackCwd: "/work/dir", spawn });
		const result = await run(command("npm test", { cwd: "/special" }));
		assert.deepEqual(result, { ok: true });
		assert.deepEqual(calls, [
			{
				command: "npm test",
				options: { shell: true, cwd: "/special", detached: true, stdio: ["ignore", "pipe", "pipe"] },
			},
		]);
	});

	it("a spawn that throws arrives as a failed fire, never a rejection", async () => {
		const spawn: SpawnLike = () => {
			throw new Error("fork exhausted");
		};
		const result = await createCommandRunner({ spawn, fallbackCwd: "/w" })(command("ls"));
		assert.deepEqual(result, { ok: false, error: "fork exhausted" });
	});

	it("a child that errors instead of closing is a failed fire with that error", async () => {
		const spawn: SpawnLike = () => {
			const child = fakeChild();
			setImmediate(() => child.emit("error", Object.assign(new Error("spawn /bin/sh ENOENT"), { code: "ENOENT" })));
			return child as unknown as ChildProcess;
		};
		const result = await createCommandRunner({ spawn, fallbackCwd: "/w" })(command("ls"));
		assert.equal(result.ok, false);
		assert.match(result.error!, /ENOENT/);
	});

	it("a child killed by a signal, silent on stderr, names the signal", async () => {
		const spawn: SpawnLike = () => {
			const child = fakeChild();
			setImmediate(() => child.emit("close", null, "SIGKILL"));
			return child as unknown as ChildProcess;
		};
		const result = await createCommandRunner({ spawn, fallbackCwd: "/w" })(command("who-killed-the"));
		assert.deepEqual(result, { ok: false, error: "killed by SIGKILL" });
	});
});
