/**
 * The session glue, driven through a fake Pi.
 *
 * The pump and the runners have their own tests; what is only visible here
 * is the *sequence*: which file a session opens, what the four tools answer,
 * when the clock starts and stops, and what happens when the config or the
 * store file is broken. Like `todos/implementation.test.ts`, most of this
 * file is about failures: a schedule file that breaks a Pi session is the
 * one outcome this extension must never produce.
 *
 * Everything external is aimed at temp dirs — `setHomeForTesting` moves the
 * config file and the default store, `PI_SCHEDULED_TASKS` is deleted from
 * the real environment for every test, and the interval is a captured
 * function, so no test sleeps and no test fires anything that outlives it.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";

import {
	setHomeForTesting,
	setSpawnForTesting,
	setTimerSeamsForTesting,
	slugifyName,
	nextFreeId,
	scheduleProblemText,
} from "./implementation.ts";
import scheduledTasksExtension from "./implementation.ts";
import { PANEL_HEIGHT_PERCENT } from "./viewer.ts";
import { WIDGET_KEY } from "./widget.ts";
import { configFilePath, ENV_VAR } from "./config.ts";
import type { ScheduleRecord } from "./types.ts";

// ── the fake Pi ──────────────────────────────────────────────────────────────

type Handler = (event: Record<string, unknown>, ctx: FakeCtx) => Promise<unknown> | unknown;

interface FakeTool {
	name: string;
	description: string;
	execute(...args: never[]): Promise<unknown>;
}

interface FakeCtx {
	cwd: string;
	mode: string;
	hasUI: boolean;
	sessionManager: { getSessionId(): string };
	ui: {
		notify(message: string, type?: string): void;
		setWidget(key: string, factory: unknown, options?: unknown): void;
		custom(factory: unknown, options?: unknown): Promise<undefined>;
	};
}

interface Options {
	cwd?: string;
	sessionId?: string;
	/** Raw text to write at the store path before session_start. */
	storeText?: string;
	/** Raw text for the config file before session_start. */
	config?: unknown;
}

function harness(options: Options = {}) {
	const cwd = options.cwd ?? tempDir();
	const home = tempDir();
	const storePath = join(home, ".pi", "scheduled-tasks", "tasks.json");
	if (options.storeText !== undefined) {
		mkdirSync(join(home, ".pi", "scheduled-tasks"), { recursive: true });
		writeFileSync(storePath, options.storeText);
	}
	if (options.config !== undefined) {
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(configFilePath(home), typeof options.config === "string" ? options.config : JSON.stringify(options.config));
	}
	setHomeForTesting(home);

	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, FakeTool>();
	const notes: { message: string; type?: string }[] = [];
	const sends: { message: Record<string, unknown>; options?: Record<string, unknown> }[] = [];
	// Wave 3 capture: the widget registrations and the opened panels, so the
	// seam's tests can read exactly what the host was handed.
	const widgets: { key: string; factory: unknown; options?: { placement?: string } }[] = [];
	const commands = new Map<string, { description: string; handler: (args: string, ctx: FakeCtx) => Promise<void> }>();
	const panels: { factory: unknown; options?: { overlay?: boolean; overlayOptions?: Record<string, unknown> } }[] = [];

	const pi = {
		on: (name: string, handler: Handler) => {
			// The host keeps every handler for one event (loader: list.push), and
			// the wave-3 lane registers its own session_start / tool_result /
			// session_shutdown after the engine's. The fake must hold both.
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerCommand: (name: string, definition: { description: string; handler: (args: string, ctx: FakeCtx) => Promise<void> }) => {
			commands.set(name, definition);
		},
		registerTool: (tool: FakeTool) => tools.set(tool.name, tool),
		sendMessage: (message: Record<string, unknown>, opts?: Record<string, unknown>) => sends.push({ message, options: opts }),
	};
	scheduledTasksExtension(pi as never);

	const ctx: FakeCtx = {
		cwd,
		mode: "tui",
		hasUI: true,
		sessionManager: { getSessionId: () => options.sessionId ?? "session-1" },
		ui: {
			notify: (message, type) => notes.push({ message, type }),
			setWidget: (key, factory, options) => widgets.push({ key, factory, options: options as { placement?: string } | undefined }),
			custom: (factory, options) => {
				panels.push({ factory, options: options as { overlay?: boolean; overlayOptions?: Record<string, unknown> } | undefined });
				return Promise.resolve(undefined);
			},
		},
	};

	const fire = async (name: string, event: Record<string, unknown> = {}) => {
		const list = handlers.get(name);
		assert.ok(list?.length, `the extension never subscribed to ${name}`);
		// Registration order, like the host dispatch: the engine's handler runs
		// before the wave-3 lane's.
		const results: unknown[] = [];
		for (const handler of list) results.push(await handler(event, ctx));
		return results;
	};

	async function runTool(name: string, params: Record<string, unknown> = {}) {
		const tool = tools.get(name);
		assert.ok(tool, `${name} is not registered`);
		const result = (await tool.execute(
			"call-1" as never,
			params as never,
			undefined as never,
			undefined as never,
			ctx as never,
		)) as { content: Array<{ type: string; text: string }>; details?: { records: ScheduleRecord[] } };
		return { text: result.content.map((part) => part.text).join(""), details: result.details };
	}

	const storeFile = (): ScheduleRecord[] =>
		existsSync(storePath) ? (JSON.parse(readFileSync(storePath, "utf8")) as ScheduleRecord[]) : [];
	const storeBytes = (): string | null => (existsSync(storePath) ? readFileSync(storePath, "utf8") : null);
	const warnings = () => notes.filter((note) => note.type === "warning").map((note) => note.message);

	return { cwd, home, storePath, ctx, tools, notes, sends, fire, runTool, storeFile, storeBytes, warnings, widgets, commands, panels };
}

// ── environment isolation ────────────────────────────────────────────────────

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "rex-impl-"));
	dirs.push(dir);
	return dir;
}

const savedEnv = { ...process.env };

/** The interval the extension installed, as captured by the timer seam. */
interface Installed {
	fn: () => void;
	ms: number;
	unrefCalls: number;
	cleared: boolean;
}

let installed: Installed[] = [];

beforeEach(() => {
	delete process.env[ENV_VAR];
	savedEnv[ENV_VAR] = undefined;
	installed = [];
	setTimerSeamsForTesting(
		(fn, ms) => {
			const record: Installed = { fn, ms, unrefCalls: 0, cleared: false };
			installed.push(record);
			return {
				__installed: record,
				unref() {
					record.unrefCalls += 1;
				},
			};
		},
		(handle) => {
			// The seam handed the extension this exact object; find its entry.
			const entry = (handle as unknown as { __installed?: Installed }).__installed;
			if (entry) entry.cleared = true;
		},
	);
});

afterEach(() => {
	setTimerSeamsForTesting(null, null);
	setSpawnForTesting(null);
	setHomeForTesting(null);
	process.env = { ...savedEnv };
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Wait until `check` is true; fail with the caller's words instead of hanging. */
async function waitFor(what: string, check: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** A spawn seam that records calls and answers with a closing child. */
function spawnSeam(code: number) {
	const calls: { command: string; cwd: string }[] = [];
	setSpawnForTesting((command, options) => {
		calls.push({ command, cwd: options.cwd });
		const child = new EventEmitter() as EventEmitter & {
			pid: number;
			stdout: EventEmitter;
			stderr: EventEmitter;
			kill(): boolean;
		};
		child.pid = 4242;
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		setImmediate(() => child.emit("close", code, null));
		return child as unknown as ChildProcess;
	});
	return calls;
}

/** An active, due record written straight into the store file. */
function seed(h: ReturnType<typeof harness>, record: Partial<ScheduleRecord> & { id: string }): void {
	const full: ScheduleRecord = {
		kind: "prompt",
		schedule: "30m",
		status: "active",
		createdAt: new Date().toISOString(),
		sessionId: "session-1",
		cwd: "",
		nextFireAt: Date.now() - 60_000,
		runCount: 0,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		prompt: "do the thing",
		...record,
	};
	mkdirSync(join(h.home, ".pi", "scheduled-tasks"), { recursive: true });
	writeFileSync(h.storePath, JSON.stringify([full]));
}

// ── pure id vocabulary (exported, tested directly) ──────────────────────────

describe("id vocabulary", () => {
	it("a name becomes a lowercase slug; nothing left of it becomes 'task'", () => {
		assert.equal(slugifyName("Nightly CI Sweep"), "nightly-ci-sweep");
		assert.equal(slugifyName("  spaced  out!! "), "spaced-out");
		assert.equal(slugifyName("%%%"), "task");
	});

	it("a taken slug takes the next free slot beside it", () => {
		assert.equal(nextFreeId("sweep", new Set()), "sweep");
		assert.equal(nextFreeId("sweep", new Set(["sweep"])), "sweep-2");
		assert.equal(nextFreeId("sweep", new Set(["sweep", "sweep-2"])), "sweep-3");
	});

	it("every refusal names an example the human can copy", () => {
		assert.match(scheduleProblemText("six-field", "0 */15 * * * *"), /0 \*\/15 \* \* \* \*.*0 9 \* \* 1-5/s);
		assert.match(scheduleProblemText("interval-out-of-range", "900d"), /out of range/);
		assert.match(scheduleProblemText("invalid", "every tuesday"), /30m/);
	});
});

// ── startup ──────────────────────────────────────────────────────────────────

describe("startup", () => {
	it("registers the four tools the moment the extension loads", () => {
		const h = harness();
		assert.deepEqual([...h.tools.keys()], [
			"scheduled_task_create",
			"scheduled_task_list",
			"scheduled_task_update",
			"scheduled_task_delete",
		]);
	});

	it("tools before any session answer one honest line, not a crash", async () => {
		const h = harness();
		const result = await h.runTool("scheduled_task_list");
		assert.match(result.text, /not running in this session yet/);
	});

	it("session_start opens the default store under the home and says nothing", async () => {
		const h = harness();
		await h.fire("session_start");
		assert.ok(existsSync(join(h.home, ".pi", "scheduled-tasks")));
		assert.deepEqual(h.notes, []);
	});

	it("the clock runs on the configured interval and its handle is unref'd", async () => {
		const h = harness({ config: { intervalMs: 6_000 } });
		await h.fire("session_start");
		assert.equal(installed.length, 1);
		assert.equal(installed[0]!.ms, 6_000);
		assert.equal(installed[0]!.unrefCalls, 1, "an interval keeping Pi alive is a bug");
	});

	it("session_shutdown takes the clock back; a reload replaces it", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.fire("session_shutdown");
		assert.equal(installed[0]!.cleared, true);
		await h.fire("session_start"); // reload path: one stop, one start
		assert.equal(installed.length, 2);
		assert.equal(installed[1]!.cleared, false);
	});

	it("the empty-string environment switch disables the store and names itself in every refusal", async () => {
		process.env[ENV_VAR] = "";
		const h = harness();
		await h.fire("session_start");
		assert.deepEqual(h.notes, [], "a deliberate disable must not nag");
		const result = await h.runTool("scheduled_task_list");
		assert.match(result.text, new RegExp(ENV_VAR));
		assert.equal(h.storeBytes(), null, "a disabled store never touches the filesystem");
	});

	it('config "enabled": false refuses with the file a human can edit, and stays silent', async () => {
		const h = harness({ config: { enabled: false } });
		await h.fire("session_start");
		assert.deepEqual(h.notes, []);
		const result = await h.runTool("scheduled_task_create", { name: "x", schedule: "30m", kind: "prompt", prompt: "p" });
		assert.match(result.text, /disabled/);
		assert.match(result.text, /scheduled-tasks\.json/);
		assert.equal(installed.length, 0, "a disabled engine starts no clock");
	});

	it("a warning from the config file reaches the human exactly once at start", async () => {
		const h = harness({ config: { notify: "loud" } });
		await h.fire("session_start");
		assert.equal(h.warnings().length, 1);
		assert.match(h.warnings()[0]!, /"notify"/);
	});

	it("unreadable store bytes are preserved and reported, and the session keeps working", async () => {
		const h = harness({ storeText: "{ this is not json" });
		await h.fire("session_start");
		assert.equal(h.warnings().length, 1);
		assert.match(h.warnings()[0]!, /\.corrupt-/);
		const result = await h.runTool("scheduled_task_list");
		assert.match(result.text, /No scheduled tasks/);
	});

	it("selfHeal runs at start: an unresolvable schedule pauses before the clock does", async () => {
		const h = harness();
		seed(h, { id: "broken", schedule: "every tuesday" });
		await h.fire("session_start");
		const [record] = h.storeFile();
		assert.equal(record!.status, "paused");
		assert.match(record!.lastError!, /does not resolve/);
		assert.match(h.warnings()[0] ?? "", /broken.*paused/s);
	});

	it("before_agent_start is accepted without complaint (the idle-gate stamp)", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.fire("before_agent_start", { prompt: "hi" });
		assert.deepEqual(h.notes, []);
	});
});

// ── scheduled_task_create ────────────────────────────────────────────────────

describe("scheduled_task_create", () => {
	const valid = { name: "Standup Prompt", schedule: "30m", kind: "prompt", prompt: "post the standup" };

	async function started() {
		const h = harness();
		await h.fire("session_start");
		return h;
	}

	it("every refusal keeps the session alive and teaches the fix", async () => {
		const h = await started();
		const cases: [Record<string, unknown>, RegExp][] = [
			[{ ...valid, schedule: "0 */15 * * * *" }, /six fields.*0 9 \* \* 1-5/s],
			[{ ...valid, schedule: "every tuesday" }, /not a schedule.*30m/s],
			[{ ...valid, schedule: "400d" }, /out of range/],
			[{ ...valid, kind: "vibe" }, /kind must be "prompt" or "command"/],
			[{ ...valid, name: "   " }, /non-empty name/],
			[{ name: "x", schedule: "30m", kind: "prompt" }, /needs prompt text/],
			[{ name: "x", schedule: "30m", kind: "command" }, /needs a command/],
			[{ ...valid, maxRuns: 0 }, /positive integer/],
		];
		for (const [params, expectation] of cases) {
			const result = await h.runTool("scheduled_task_create", params);
			assert.match(result.text, expectation, `refusal for ${JSON.stringify(params)}`);
		}
		assert.deepEqual(h.storeFile(), [], "a refusal writes nothing");
	});

	it("a prompt task lands in the file with its budget, session and future slot", async () => {
		const h = await started();
		const result = await h.runTool("scheduled_task_create", valid);
		assert.match(result.text, /^Created standup-prompt:/);
		assert.match(result.text, /next fire in \d+[smh]/);
		const [record] = h.storeFile();
		assert.equal(record!.id, "standup-prompt");
		assert.equal(record!.kind, "prompt");
		assert.equal(record!.status, "active");
		assert.equal(record!.sessionId, "session-1");
		assert.equal(record!.maxRuns, 5);
		assert.equal(record!.prompt, "post the standup");
		assert.ok(record!.nextFireAt! > Date.now(), "the first slot is in the future");
	});

	it("a command task defaults to the 200-run budget and carries its command", async () => {
		const h = await started();
		await h.runTool("scheduled_task_create", { name: "test sweep", schedule: "1h", kind: "command", command: "npm test" });
		const [record] = h.storeFile();
		assert.equal(record!.kind, "command");
		assert.equal(record!.command, "npm test");
		assert.equal(record!.maxRuns, 200, "the command budget is written into the file it lands in");
	});

	it("a second task with the same name takes the next slot beside it", async () => {
		const h = await started();
		await h.runTool("scheduled_task_create", valid);
		const second = await h.runTool("scheduled_task_create", valid);
		assert.match(second.text, /^Created standup-prompt-2:/);
	});

	it("enabled:false creates it paused, and the answer says so", async () => {
		const h = await started();
		const result = await h.runTool("scheduled_task_create", { ...valid, enabled: false });
		assert.match(result.text, /paused/);
		assert.equal(h.storeFile()[0]!.status, "paused");
	});

	it("projectDir becomes an absolute cwd; nothing set leaves the precedence chain intact", async () => {
		const h = await started();
		await h.runTool("scheduled_task_create", { name: "with dir", schedule: "1h", kind: "command", command: "ls", projectDir: "sub" });
		await h.runTool("scheduled_task_create", { name: "no dir", schedule: "1h", kind: "command", command: "ls" });
		const [withDir, noDir] = h.storeFile();
		assert.equal(withDir!.cwd, join(h.cwd, "sub"));
		assert.equal(noDir!.cwd, "", "empty means: the runner's own defaultProjectDir chain");
	});
});

// ── scheduled_task_list ──────────────────────────────────────────────────────

describe("scheduled_task_list", () => {
	it("an empty store gets one line, not a header and a void", async () => {
		const h = harness();
		await h.fire("session_start");
		const result = await h.runTool("scheduled_task_list");
		assert.match(result.text, /No scheduled tasks/);
	});

	it("rows come from the shared summarize line; foreign sessions are tagged", async () => {
		const h = harness();
		seed(h, { id: "mine", schedule: "30m" });
		// seed overwrites; add the foreign record in a second pass.
		const seeded = JSON.parse(readFileSync(h.storePath, "utf8")) as ScheduleRecord[];
		writeFileSync(
			h.storePath,
			JSON.stringify([
				...seeded,
				{
					id: "theirs",
					kind: "prompt",
					schedule: "1h",
					status: "active",
					createdAt: new Date().toISOString(),
					sessionId: "session-2",
					cwd: "",
					nextFireAt: Date.now(),
					runCount: 0,
					skippedOverlaps: 0,
					consecutiveFailures: 0,
					prompt: "not yours",
				},
			]),
		);
		await h.fire("session_start");
		const result = await h.runTool("scheduled_task_list");
		assert.match(result.text, /^2 scheduled task\(s\):/m);
		assert.match(result.text, /mine\s+active\s+prompt\s+30m\s+next: .*runs 0\/200/);
		assert.match(result.text, /\[other session\]/);
	});
});

// ── scheduled_task_update ────────────────────────────────────────────────────

describe("scheduled_task_update", () => {
	async function withTask(record: Partial<ScheduleRecord> & { id: string } = { id: "sweep" }) {
		const h = harness();
		seed(h, record);
		await h.fire("session_start");
		return h;
	}

	it("an unknown id is refused and the file keeps every byte", async () => {
		const h = await withTask();
		const before = h.storeBytes();
		const result = await h.runTool("scheduled_task_update", { id: "nope", maxRuns: 2 });
		assert.match(result.text, /No scheduled task nope/);
		assert.equal(h.storeBytes(), before);
	});

	it("a new expression recomputes the slot; the prompt text stays", async () => {
		const h = await withTask();
		const before = h.storeFile()[0]!;
		const result = await h.runTool("scheduled_task_update", { id: "sweep", schedule: "2h", prompt: "changed words" });
		assert.match(result.text, /Updated sweep: schedule, prompt/);
		const after = h.storeFile()[0]!;
		assert.equal(after.schedule, "2h");
		assert.equal(after.prompt, "changed words");
		assert.ok(after.nextFireAt! > Date.now());
		assert.notEqual(after.nextFireAt, before.nextFireAt);
	});

	it("an invalid expression is refused mid-call and the whole update writes nothing", async () => {
		const h = await withTask();
		const before = h.storeBytes();
		const result = await h.runTool("scheduled_task_update", { id: "sweep", prompt: "fine", schedule: "wat" });
		assert.match(result.text, /not a schedule/);
		assert.equal(h.storeBytes(), before, "a rejected update must not land half of its fields");
	});

	it("pausing keeps the slot byte-identical; resuming recomputes from now", async () => {
		const future = Date.now() + 3_600_000;
		const h = await withTask({ id: "sweep", nextFireAt: future });
		await h.runTool("scheduled_task_update", { id: "sweep", enabled: false });
		assert.equal(h.storeFile()[0]!.status, "paused");
		assert.equal(h.storeFile()[0]!.nextFireAt, future, "a paused slot waits, unread");
		await h.runTool("scheduled_task_update", { id: "sweep", enabled: true });
		const after = h.storeFile()[0]!;
		assert.equal(after.status, "active");
		assert.notEqual(after.nextFireAt, future, "a resume never replays the paused stretch");
		assert.ok(after.nextFireAt! > Date.now());
	});

	it("text fields answer only their own kind", async () => {
		const h = await withTask({ id: "cmd", kind: "command", command: "ls", prompt: undefined });
		const wrong = await h.runTool("scheduled_task_update", { id: "cmd", prompt: "nope" });
		assert.match(wrong.text, /command task/);
		const right = await h.runTool("scheduled_task_update", { id: "cmd", command: "ls -la" });
		assert.match(right.text, /Updated cmd: command/);
	});

	it("a completed task is history", async () => {
		const h = await withTask({ id: "old", status: "completed", runCount: 5, maxRuns: 5 });
		const result = await h.runTool("scheduled_task_update", { id: "old", enabled: true });
		assert.match(result.text, /old is completed \(5 runs\)\. Create a new task/);
	});

	it("an update that changes nothing says so and rewrites nothing", async () => {
		const h = await withTask();
		const before = h.storeBytes();
		const result = await h.runTool("scheduled_task_update", { id: "sweep" });
		assert.match(result.text, /nothing to change/);
		assert.equal(h.storeBytes(), before);
	});
});

// ── scheduled_task_delete ────────────────────────────────────────────────────

describe("scheduled_task_delete", () => {
	it("unknown ids refuse, known ids leave", async () => {
		const h = harness();
		seed(h, { id: "doomed" });
		await h.fire("session_start");
		const missing = await h.runTool("scheduled_task_delete", { id: "ghost" });
		assert.match(missing.text, /No scheduled task ghost/);
		const gone = await h.runTool("scheduled_task_delete", { id: "doomed" });
		assert.match(gone.text, /Deleted doomed/);
		assert.deepEqual(h.storeFile(), []);
	});

	it("the answer after a delete lists what remains, for the renderer", async () => {
		const h = harness();
		seed(h, { id: "keep" });
		await h.fire("session_start");
		await h.runTool("scheduled_task_create", { name: "bye", schedule: "1h", kind: "command", command: "rm x" });
		const result = await h.runTool("scheduled_task_delete", { id: "bye" });
		assert.deepEqual(
			result.details!.records.map((r) => r.id),
			["keep"],
		);
	});
});

// ── the clock, wired ─────────────────────────────────────────────────────────

describe("the interval drives the pump", () => {
	it("a due command fire spawns the command and the file records the run", async () => {
		const calls = spawnSeam(0);
		const h = harness({ config: { userQuietMs: 0 } });
		seed(h, { id: "tests", kind: "command", command: "npm test", prompt: undefined, cwd: h.cwd });
		await h.fire("session_start");
		installed[0]!.fn();
		assert.deepEqual(calls, [{ command: "npm test", cwd: h.cwd }]);
		await waitFor("the outcome to land in the file", () => h.storeFile()[0]!.runCount === 1);
		assert.ok(h.storeFile()[0]!.nextFireAt! > Date.now(), "the slot moved on past this fire");
	});

	it("a due prompt fire wakes this session with the pinned shape", async () => {
		const h = harness({ config: { userQuietMs: 0 } });
		seed(h, { id: "standup", prompt: "post the standup" });
		await h.fire("session_start");
		installed[0]!.fn();
		await waitFor("the wake to reach the host", () => h.sends.length === 1);
		const send = h.sends[0]!;
		assert.equal(send.message["customType"], "scheduled-tasks-wake");
		assert.equal(send.message["display"], true);
		assert.deepEqual(send.options, { triggerTurn: true, deliverAs: "followUp" });
		assert.match(String(send.message["content"]), /^\[scheduled-task standup\] 30m\n\npost the standup$/);
	});

	it("a failure speaks as a warning under the default policy", async () => {
		spawnSeam(1);
		const h = harness({ config: { userQuietMs: 0 } });
		seed(h, { id: "flaky", kind: "command", command: "exit 1", prompt: undefined });
		await h.fire("session_start");
		installed[0]!.fn();
		await waitFor("the failure warning", () => h.warnings().some((w) => w.includes("flaky failed")));
	});

	it("the idle gate holds the tick: no spawn, no write, no word", async () => {
		const calls = spawnSeam(0);
		const h = harness({ config: { userQuietMs: 60_000 } });
		seed(h, { id: "tests", kind: "command", command: "npm test", prompt: undefined });
		const before = h.storeBytes();
		await h.fire("session_start"); // stamps lastUserActivityAt = now
		installed[0]!.fn();
		assert.deepEqual(calls, []);
		assert.equal(h.storeBytes(), before, "a held tick consumes nothing — the slot waits");
	});

	it("a tick after shutdown does nothing at all", async () => {
		const calls = spawnSeam(0);
		const h = harness({ config: { userQuietMs: 0 } });
		seed(h, { id: "tests", kind: "command", command: "npm test", prompt: undefined });
		await h.fire("session_start");
		const fn = installed[0]!.fn;
		await h.fire("session_shutdown");
		fn();
		assert.deepEqual(calls, []);
	});

	it("a poisoned tick never escapes the interval callback", async () => {
		const h = harness();
		await h.fire("session_start");
		// With the pump gone (shutdown), the captured tick body must not throw.
		await h.fire("session_shutdown");
		assert.doesNotThrow(() => installed[0]!.fn());
	});
});

// ── wave 3: the command, the panel and the widget row ───────────────────────────

/**
 * The seam wiring: the `/scheduled-tasks` command, the overlay it opens, and
 * the widget row. These tests drive the real extension over the real store
 * file — the panel and the widget have their own unit tests; what is only
 * visible here is that the seam reads through `store.load()` (a write behind
 * the panel shows), that actions go through `store.mutate` (pause keeps the
 * slot, resume recomputes), and that the row answers the file's shape.
 */

interface PanelLike {
	handleInput(data: string): void;
	render(width: number): string[];
	view: { closed: boolean; status: string | undefined; detailId: string | null };
}

const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

const panelTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	getBgAnsi: () => "",
	bold: (text: string) => text,
	strikethrough: (text: string) => text,
} as never;

function plainTui() {
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender: () => void tui.paints.push(1), paints: [] as number[] };
	return tui;
}

async function openPanel(h: ReturnType<typeof harness>): Promise<PanelLike> {
	const command = h.commands.get("scheduled-tasks");
	assert.ok(command, "the extension registered no /scheduled-tasks command");
	await command!.handler("", h.ctx);
	assert.equal(h.panels.length, 1, "the command opened exactly one panel");
	const factory = h.panels[0]!.factory as (tui: unknown, theme: unknown, kb: unknown, done: () => void) => PanelLike;
	return factory(plainTui(), panelTheme, {}, () => {});
}

const panelText = (panel: PanelLike): string =>
	panel
		.render(80)
		.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""))
		.join("\n");

describe("wave 3: the command, the panel and the widget row", () => {
	it("registers /scheduled-tasks the moment the extension loads", () => {
		const h = harness();
		const command = h.commands.get("scheduled-tasks");
		assert.ok(command);
		assert.match(command!.description, /panel/i);
	});

	it("a session without a UI answers the list in one message and opens no panel", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.runTool("scheduled_task_create", { name: "standup", schedule: "30m", kind: "command", command: "echo hi" });
		h.ctx.hasUI = false;
		await h.commands.get("scheduled-tasks")!.handler("", h.ctx);
		assert.equal(h.panels.length, 0);
		const answer = h.notes.at(-1)!;
		assert.equal(answer.type, "info");
		assert.match(answer.message, /standup/);
		assert.match(answer.message, /30m/);
		assert.equal(answer.message.includes("\n"), false, "a message, not a pasted panel");
	});

	it("while the guard refuses, the command answers one warning line", async () => {
		const h = harness({ config: { enabled: false } });
		await h.fire("session_start");
		const command = h.commands.get("scheduled-tasks")!;
		await command.handler("", h.ctx);
		assert.equal(h.panels.length, 0, "no panel over a store that was never opened");
		assert.equal(h.widgets.length, 0, "no row over a store that was never opened");
		const refusal = h.notes.at(-1)!;
		assert.equal(refusal.type, "warning");
		assert.match(refusal.message, /scheduled-tasks/);
	});

	it("tells the host the overlay cap the viewer budgets its rows with", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.runTool("scheduled_task_create", { name: "sweep", schedule: "1h", kind: "command", command: "npm test" });
		await openPanel(h);
		const options = h.panels[0]!.options!;
		assert.equal(options.overlay, true);
		assert.equal(options.overlayOptions?.maxHeight, `${PANEL_HEIGHT_PERCENT}%`, "one number for the cap and the budget");
	});

	it("reads the file on every render: a write behind the panel shows without a reload", async () => {
		const h = harness();
		seed(h, { id: "alpha" });
		await h.fire("session_start");
		const panel = await openPanel(h);
		assert.match(panelText(panel), /alpha/);
		seed(h, { id: "beta" }); // another Pi process rewrote the store
		assert.match(panelText(panel), /beta/);
		assert.equal(panelText(panel).includes("alpha"), false);
	});

	it("p pauses and keeps the stored slot byte-identical", async () => {
		const h = harness();
		const slot = Date.now() - 3_600_000;
		seed(h, { id: "alpha", nextFireAt: slot });
		await h.fire("session_start");
		const panel = await openPanel(h);
		panel.handleInput("p");
		await flushAsync();
		const [record] = h.storeFile();
		assert.equal(record!.status, "paused");
		assert.equal(record!.nextFireAt, slot, "the pause keeps the slot, unread, for the resume");
		assert.match(panel.view.status ?? "", /Paused alpha/);
	});

	it("resume recomputes the slot from now: a paused stretch never replays", async () => {
		const h = harness();
		const oldSlot = Date.now() - 7_200_000;
		seed(h, { id: "alpha", status: "paused", nextFireAt: oldSlot });
		await h.fire("session_start");
		const panel = await openPanel(h);
		const beforeResume = Date.now();
		panel.handleInput("p"); // paused record → resume
		await flushAsync();
		const [record] = h.storeFile();
		assert.equal(record!.status, "active");
		assert.ok(record!.nextFireAt! >= beforeResume, "the slot starts from now, not from the stale one");
		assert.ok(record!.nextFireAt! <= beforeResume + 30 * 60_000 + 5_000, "one 30m period is the most it can promise");
	});

	it("x deletes through the store; the emptied panel is inert, not thrown", async () => {
		const h = harness();
		seed(h, { id: "alpha" });
		await h.fire("session_start");
		const panel = await openPanel(h);
		panel.handleInput("x");
		await flushAsync();
		assert.deepEqual(h.storeFile(), []);
		assert.match(panel.view.status ?? "", /Deleted alpha/);
		assert.doesNotThrow(() => panel.handleInput("x")); // nothing left to act on
		assert.deepEqual(h.storeFile(), []);
		assert.equal(panel.view.closed, false, "deleting the last record leaves the panel open on an empty list");
	});

	it("a refused action is a status line in the panel, not a throw", async () => {
		const h = harness();
		seed(h, { id: "broken", status: "paused", schedule: "this does not parse anymore" });
		await h.fire("session_start");
		const panel = await openPanel(h);
		assert.doesNotThrow(() => panel.handleInput("p"));
		await flushAsync();
		assert.match(panel.view.status ?? "", /Cannot resume broken/);
		const [record] = h.storeFile();
		assert.equal(record!.status, "paused", "a refused resume writes nothing");
	});

	it("the row appears when the agent creates a schedule and repaints on tool_result", async () => {
		const h = harness();
		await h.fire("session_start");
		assert.equal(h.widgets.length, 0, "an empty store registers no row");
		await h.runTool("scheduled_task_create", { name: "standup", schedule: "30m", kind: "prompt", prompt: "stretch" });
		await h.fire("tool_result", { toolName: "scheduled_task_create" });
		const registration = h.widgets.at(-1)!;
		assert.equal(registration.key, WIDGET_KEY);
		assert.equal(registration.options?.placement, "aboveEditor");
		const factory = registration.factory as (tui: unknown, theme: unknown) => { render(width: number): string[] };
		assert.match(factory(plainTui(), panelTheme).render(80)[1]!, /standup in/);

		const tui = plainTui();
		factory(tui, panelTheme); // the widget remembers this tui for repaints
		await h.fire("tool_result", { toolName: "scheduled_task_update" });
		assert.equal(tui.paints.length, 1, "an agent change repaints the row without waiting for the poll");
		const before = tui.paints.length;
		await h.fire("tool_result", { toolName: "bash" });
		assert.equal(tui.paints.length, before, "an unrelated tool result does not repaint the row");
	});

	it("the row is taken back when the store empties and again on shutdown", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.runTool("scheduled_task_create", { name: "standup", schedule: "30m", kind: "prompt", prompt: "stretch" });
		await h.fire("tool_result", { toolName: "scheduled_task_create" });
		assert.equal(h.widgets.at(-1)!.factory !== undefined, true);
		await h.runTool("scheduled_task_delete", { id: "standup" });
		await h.fire("tool_result", { toolName: "scheduled_task_delete" });
		assert.equal(h.widgets.at(-1)!.factory, undefined, "no countdown left: the row goes back");
		await h.runTool("scheduled_task_create", { name: "again", schedule: "1h", kind: "prompt", prompt: "x" });
		await h.fire("tool_result", { toolName: "scheduled_task_create" });
		assert.equal(h.widgets.at(-1)!.factory !== undefined, true, "a new countdown shows the row again");
		await h.fire("session_shutdown");
		assert.equal(h.widgets.at(-1)!.factory, undefined, "shutdown takes the row with it");
	});
});

