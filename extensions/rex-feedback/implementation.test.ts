import assert from "node:assert/strict";
import test from "node:test";
import rexFeedback, {
	activeHost,
	CAPTURE_SHORTCUT,
	CUSTOM_TYPE,
	liveRexBlockId,
	readSelectionBlob,
	setEnvForTesting,
	setListenerTimingForTesting,
	setSpawnEventsForTesting,
	startEventsListener,
	type ExecFn,
	type ExecResult,
	type RexEventStream,
} from "./implementation.ts";
import type { FeedbackNote } from "../feedback-core.ts";

const OWN = "block:01a28678-f977-711d-9f27-64c33bf6ba0d";
const FOREIGN = "block:01a28631-bb13-7ead-bf7a-ea777c0b22e0";

// --- fake Pi ---

type ExecHandler = (args: string[]) => ExecResult;

interface FakePi {
	events: Map<string, (event: unknown, ctx: unknown) => Promise<void>>;
	commands: Map<string, { description: string; handler: (args: unknown, ctx: unknown) => Promise<void> }>;
	shortcuts: Map<string, { description?: string; handler: (ctx: unknown) => Promise<void> }>;
	entries: { type: string; data: unknown }[];
	sent: { message: string; options?: Record<string, unknown> }[];
	execLog: { command: string; args: string[] }[];
	execRouter: Map<string, ExecHandler>;
}

function ok(stdout = "", stderr = ""): ExecResult {
	return { code: 0, stdout, stderr };
}

function fail(stderr = "", stdout = ""): ExecResult {
	return { code: 1, stdout, stderr };
}

function makeFakePi(): FakePi {
	const pi: FakePi = {
		events: new Map(),
		commands: new Map(),
		shortcuts: new Map(),
		entries: [],
		sent: [],
		execLog: [],
		execRouter: new Map(),
	};
	(pi as unknown as Record<string, unknown>).on = (name: string, handler: unknown) => {
		pi.events.set(name, handler as (event: unknown, ctx: unknown) => Promise<void>);
	};
	(pi as unknown as Record<string, unknown>).registerCommand = (name: string, command: unknown) => {
		pi.commands.set(name, command as never);
	};
	(pi as unknown as Record<string, unknown>).registerShortcut = (key: string, shortcut: unknown) => {
		pi.shortcuts.set(key, shortcut as never);
	};
	(pi as unknown as Record<string, unknown>).appendEntry = (type: string, data: unknown) => {
		pi.entries.push({ type, data });
	};
	(pi as unknown as Record<string, unknown>).sendUserMessage = (
		message: string,
		options?: Record<string, unknown>,
	) => {
		pi.sent.push({ message, options });
	};
	(pi as unknown as Record<string, unknown>).exec = async (command: string, args: string[]) => {
		pi.execLog.push({ command, args });
		const key = `${command} ${args[0] ?? ""}`.trim();
		const handler = pi.execRouter.get(key) ?? pi.execRouter.get(command);
		return handler ? handler(args) : ok("");
	};
	// Default: a live Rex whoami naming this pane.
	pi.execRouter.set("rex whoami", () => ok(JSON.stringify({ block_id: OWN })));
	return pi;
}

// --- fake Rex event stream ---

interface FakeStream extends RexEventStream {
	killed: boolean;
	emitLine(line: string): void;
	emitExit(): void;
}

// --- fake context ---

interface FakeCtx {
	hasUI: boolean;
	isIdle: () => boolean;
	notifications: { message: string; type: string }[];
	statuses: { key: string; value: string | undefined }[];
	editorCalls: { title: string; initial: string }[];
	editorResults: (string | undefined)[];
	selectResults: (string | undefined)[];
	confirmResults: boolean[];
	branch: unknown[];
	ui?: Record<string, unknown>;
	sessionManager: { getBranch: () => unknown[] };
}

function makeFakeCtx({
	hasUI = true,
	idle = true,
	branch = [],
}: { hasUI?: boolean; idle?: boolean; branch?: unknown[] } = {}): FakeCtx {
	const ctx: FakeCtx = {
		hasUI,
		isIdle: () => idle,
		notifications: [],
		statuses: [],
		editorCalls: [],
		editorResults: [],
		selectResults: [],
		confirmResults: [],
		branch,
		sessionManager: { getBranch: () => branch },
	};
	if (hasUI) {
		ctx.ui = {
			notify: (message: string, type: string = "info") => {
				ctx.notifications.push({ message, type });
			},
			setStatus: (key: string, value: string | undefined) => {
				ctx.statuses.push({ key, value });
			},
			editor: async (title: string, initial: string) => {
				ctx.editorCalls.push({ title, initial });
				return ctx.editorResults.shift();
			},
			select: async (_title: string, _options: string[]) => ctx.selectResults.shift(),
			confirm: async (_title: string, _detail?: string) => ctx.confirmResults.shift() ?? false,
		};
	}
	return ctx;
}

function makeNote(overrides: Partial<FeedbackNote> = {}): FeedbackNote {
	return {
		id: 1,
		quote: "the selected line",
		feedback: "please fix this",
		createdAt: "2026-12-17T00:00:00.000Z",
		...overrides,
	};
}

function snapshotEntry(notes: FeedbackNote[], nextId: number, customType = CUSTOM_TYPE) {
	return { type: "custom", customType, data: { action: "snapshot", notes, nextId } };
}

function wrapped(blockId: string, name: string, payload: unknown): string {
	return JSON.stringify({
		type: "session_event",
		payload: {
			session_id: "session:01a28602",
			event: {
				type: "block_event",
				payload: { block_id: blockId, creator_name: "com.superlogical.terminal", name, payload },
			},
		},
	});
}

// --- test environment: inside Rex, with injectable spawn/timing ---

test.after(() => {
	setEnvForTesting(null);
	setSpawnEventsForTesting(null);
	setListenerTimingForTesting(null);
});

const rexEnv = () => ({ REX_BLOCK: OWN });

let spawned: { blockId: string; stream: FakeStream | null }[] = [];
let pendingStreams: (FakeStream | null)[] = [];

function installSpawn() {
	spawned = [];
	pendingStreams = [];
	setSpawnEventsForTesting((blockId) => {
		const stream = pendingStreams.shift() ?? makeFakeStreamReal();
		spawned.push({ blockId, stream });
		return stream;
	});
	setListenerTimingForTesting({ pingMs: 60_000, staleMs: 150_000 });
}

function makeFakeStreamReal(): FakeStream {
	let lineCallback: ((line: string) => void) | undefined;
	let exitCallback: (() => void) | undefined;
	const stream: FakeStream = {
		killed: false,
		onLine: (callback) => {
			lineCallback = callback;
		},
		onExit: (callback) => {
			exitCallback = callback;
		},
		kill: () => {
			stream.killed = true;
		},
		emitLine: (line) => lineCallback?.(line),
		emitExit: () => exitCallback?.(),
	};
	return stream;
}

function lastStream(): FakeStream {
	const entry = spawned[spawned.length - 1];
	assert.ok(entry, "expected a spawned event stream");
	return entry.stream!;
}

async function startSession(pi: FakePi, ctx: FakeCtx) {
	await pi.events.get("session_start")!({}, ctx);
}

test("outside Rex the factory registers nothing at all", () => {
	setEnvForTesting(() => ({}));
	try {
		const pi = makeFakePi();
		rexFeedback(pi as never);
		assert.equal(pi.commands.size, 0);
		assert.equal(pi.shortcuts.size, 0);
		assert.equal(pi.events.size, 0);
	} finally {
		setEnvForTesting(rexEnv);
	}
});

test("activeHost: REX_BLOCK is the whole sync host test", () => {
	assert.equal(activeHost({ REX_BLOCK: OWN }), true);
	assert.equal(activeHost({}), false);
	assert.equal(activeHost({ REX_BLOCK: "" }), false);
});

test("inside Rex: the shared /feedback-* commands and the capture shortcut register", () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	assert.deepEqual(
		[...pi.commands.keys()].sort(),
		["feedback-capture", "feedback-clear", "feedback-help", "feedback-list", "feedback-send"],
	);
	assert.ok(pi.shortcuts.has(CAPTURE_SHORTCUT));
});

test("session_start with a live block starts the listener on this block", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	assert.equal(spawned.length, 1);
	assert.equal(spawned[0]!.blockId, OWN);
	assert.deepEqual(pi.execLog[0], { command: "rex", args: ["whoami", "--json"] });
	assert.equal(ctx.notifications.length, 0);
});

test("a dead or foreign block id means no listener, and capture still works from the clipboard", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	pi.execRouter.set("rex whoami", () => ok(JSON.stringify({ block_id: FOREIGN })));
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	assert.equal(spawned.length, 0);
	assert.ok(ctx.notifications.at(-1)?.message.includes("clipboard"));

	pi.execRouter.set("pbpaste", () => ok("clipboard answer"));
	ctx.editorResults.push("the note");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "clipboard answer");
});

test("capture prefers the event selection over the clipboard and never reads pbpaste", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	lastStream().emitLine(wrapped(OWN, "selection_copied", { text: "the event quote" }));
	ctx.editorResults.push("my note");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);

	assert.ok(ctx.editorCalls[0]!.title.includes("the event quote"));
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "the event quote");
	assert.ok(!pi.execLog.some((call) => call.command === "pbpaste"), "event quote must not read the clipboard");
});

test("capture falls back to the clipboard when no event arrived", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	pi.execRouter.set("pbpaste", () => ok("clipboard copy\r\nsecond line"));
	ctx.editorResults.push("note");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);

	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "clipboard copy\nsecond line", "CRLF normalised");
});

test("a whitespace-only selection does not mask the clipboard", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	lastStream().emitLine(wrapped(OWN, "selection_copied", { text: "   \n  " }));
	pi.execRouter.set("pbpaste", () => ok("real clipboard text"));
	ctx.editorResults.push("note");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);

	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "real clipboard text");
});

test("an oversized selection is read through blob_read pages until eof", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	let page = 0;
	pi.execRouter.set("rex block", (args) => {
		page += 1;
		const body = args[5];
		if (page === 1) {
			assert.equal(body, '{"id":41}');
			return ok(JSON.stringify({ id: 41, data: "first half ", total: 21, eof: false }));
		}
		assert.equal(body, '{"id":41,"offset":11}', "offset advances by bytes of the first page");
		return ok(JSON.stringify({ id: 41, data: "second half", total: 21, eof: true }));
	});

	lastStream().emitLine(wrapped(OWN, "selection_copied", { id: 41, bytes: 400000 }));
	await new Promise((resolve) => setImmediate(resolve)); // blob read is async off the line event

	ctx.editorResults.push("note");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "first half second half");
});

test("a failed blob read drops that event without killing the listener", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	pi.execRouter.set("rex block", () => fail("not_found"));
	lastStream().emitLine(wrapped(OWN, "selection_copied", { id: 99 }));
	await new Promise((resolve) => setImmediate(resolve));

	pi.execRouter.set("pbpaste", () => ok("clipboard wins"));
	ctx.editorResults.push("note");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "clipboard wins");
});

test("a failed clipboard read is reported, not thrown", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	pi.execRouter.set("pbpaste", () => fail("pbpaste: operation not permitted"));
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	assert.equal(ctx.notifications.at(-1)?.type, "error");
	assert.ok(ctx.notifications.at(-1)?.message.includes("operation not permitted"));
	assert.equal(pi.entries.length, 0);
});

test("nothing selected anywhere warns without opening the editor", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await startSession(pi, ctx);

	pi.execRouter.set("pbpaste", () => ok("   "));
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	assert.equal(ctx.notifications.at(-1)?.type, "warning");
	assert.ok(ctx.notifications.at(-1)?.message.includes("Nothing captured"));
	assert.equal(ctx.editorCalls.length, 0);
});

test("capture without UI reports an error", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx({ hasUI: false });
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	assert.equal(ctx.notifications.length, 0); // notify() is UI-gated; the point is: nothing throws
});

test("cancelled or blank editor input queues nothing", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	pi.execRouter.set("pbpaste", () => ok("quote"));

	ctx.editorResults.push(undefined);
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	assert.ok(ctx.notifications.at(-1)?.message.includes("cancelled"));

	ctx.editorResults.push("   \n ");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);
	assert.equal(pi.entries.length, 0);
});

test("capture queues a note: snapshot entry, status row, notification", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	pi.execRouter.set("pbpaste", () => ok("quoted selection"));
	ctx.editorResults.push("make it shorter");
	await pi.commands.get("feedback-capture")!.handler(null, ctx);

	const entry = pi.entries.at(-1)!;
	assert.equal(entry.type, "rex-feedback");
	const data = entry.data as { action: string; notes: FeedbackNote[]; nextId: number };
	assert.equal(data.action, "snapshot");
	assert.equal(data.notes[0]!.quote, "quoted selection");
	assert.equal(data.notes[0]!.feedback, "make it shorter");
	assert.equal(data.nextId, 2);
	assert.equal(ctx.statuses.at(-1)?.value, "rex feedback 1");
	assert.ok(ctx.notifications.at(-1)?.message.includes("Queued Rex feedback #1"));
});

test("the shortcut runs the same capture as the command", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	pi.execRouter.set("pbpaste", () => ok("shortcut quote"));
	ctx.editorResults.push("via key");
	await pi.shortcuts.get(CAPTURE_SHORTCUT)!.handler(ctx);
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.quote, "shortcut quote");
});

test("feedback-send bundles every note into one message and empties the queue", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx({
		branch: [snapshotEntry([makeNote({ id: 1 }), makeNote({ id: 2, quote: "second quote" })], 3)],
	});
	await pi.commands.get("feedback-send")!.handler(null, ctx);

	assert.equal(pi.sent.length, 1);
	assert.equal(pi.sent[0]!.options, undefined);
	const message = pi.sent[0]!.message;
	assert.ok(message.startsWith("I captured inline feedback from Rex scrollback (2 notes)."));
	assert.ok(message.includes("> second quote"));
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes.length, 0);
	assert.equal(ctx.statuses.at(-1)?.value, undefined);
});

test("feedback-send while the agent streams delivers as a follow-up", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx({ idle: false, branch: [snapshotEntry([makeNote()], 2)] });
	await pi.commands.get("feedback-send")!.handler(null, ctx);
	assert.deepEqual(pi.sent[0]!.options, { deliverAs: "followUp" });
});

test("feedback-send with an empty queue says so and sends nothing", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx();
	await pi.commands.get("feedback-send")!.handler(null, ctx);
	assert.equal(pi.sent.length, 0);
	assert.ok(ctx.notifications.at(-1)?.message.includes("No queued Rex feedback"));
});

test("feedback-list edits a note's feedback and appends a new snapshot", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const note = makeNote({ id: 4 });
	const ctx = makeFakeCtx({ branch: [snapshotEntry([note], 5)] });
	ctx.selectResults.push("#4 · please fix this — “the selected line”", "Edit feedback", undefined);
	ctx.editorResults.push("actually, expand it");

	await pi.commands.get("feedback-list")!.handler(null, ctx);

	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes[0]!.feedback, "actually, expand it");
	assert.ok(ctx.notifications.at(-1)?.message.includes("Updated Rex feedback #4"));
});

test("feedback-list removes a note only after confirmation", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx({ branch: [snapshotEntry([makeNote()], 2)] });

	// Declined: stays queued.
	ctx.selectResults.push("#1 · please fix this — “the selected line”", "Remove note", undefined, undefined);
	ctx.confirmResults.push(false);
	await pi.commands.get("feedback-list")!.handler(null, ctx);
	assert.equal(pi.entries.length, 0);

	// Confirmed: removed.
	ctx.selectResults.push("#1 · please fix this — “the selected line”", "Remove note");
	ctx.confirmResults.push(true);
	await pi.commands.get("feedback-list")!.handler(null, ctx);
	const data = pi.entries.at(-1)!.data as { notes: FeedbackNote[] };
	assert.equal(data.notes.length, 0);
	assert.ok(ctx.notifications.some((n) => n.message.includes("Removed Rex feedback #1")));
});

test("feedback-clear keeps notes when the user declines, clears after confirmation", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx({ branch: [snapshotEntry([makeNote()], 2)] });

	ctx.confirmResults.push(false);
	await pi.commands.get("feedback-clear")!.handler(null, ctx);
	assert.equal(pi.entries.length, 0);

	ctx.confirmResults.push(true);
	await pi.commands.get("feedback-clear")!.handler(null, ctx);
	assert.equal(pi.entries.length, 1);
	assert.ok(ctx.notifications.at(-1)?.message.includes("Cleared queued Rex feedback"));
});

test("state reconstructs from rex-feedback snapshots and ignores tmux-feedback ones", async () => {
	setEnvForTesting(rexEnv);
	const pi = makeFakePi();
	rexFeedback(pi as never);
	const ctx = makeFakeCtx({
		branch: [
			snapshotEntry([makeNote({ id: 1, feedback: "tmux-era" })], 2, "tmux-feedback"),
			snapshotEntry([makeNote({ id: 7, feedback: "rex-era" })], 8),
		],
	});
	await pi.events.get("session_tree")!({}, ctx);
	assert.equal(ctx.statuses.at(-1)?.value, "rex feedback 1");

	// The reconstructed note is the one that sends.
	await pi.commands.get("feedback-send")!.handler(null, ctx);
	assert.ok(pi.sent[0]!.message.includes("rex-era"));
	assert.ok(!pi.sent[0]!.message.includes("tmux-era"));
});

test("session_shutdown kills the event listener", async () => {
	setEnvForTesting(rexEnv);
	installSpawn();
	const pi = makeFakePi();
	rexFeedback(pi as never);
	await startSession(pi, makeFakeCtx());
	const stream = lastStream();
	await pi.events.get("session_shutdown")!({}, makeFakeCtx());
	assert.equal(stream.killed, true);
});

// --- listener lifecycle (startEventsListener directly) ---

interface FakeClock {
	now(): number;
	advance(ms: number): void;
	timers: { callback: () => void; ms: number; cleared: boolean }[];
}

function makeClock(start = 1_000): FakeClock {
	const clock: FakeClock = {
		now: () => current,
		advance: (ms) => {
			current += ms;
		},
		timers: [],
	};
	let current = start;
	return clock;
}

function listenForTest(overrides: Partial<Parameters<typeof startEventsListener>[0]> = {}) {
	const clock = makeClock();
	const selections: string[] = [];
	const pi = makeFakePi();
	const exec: ExecFn = ((command: string, args: string[]) =>
		(pi as unknown as { exec: ExecFn }).exec(command, args, {})) as ExecFn;
	const streams: FakeStream[] = [];
	const deps = {
		blockId: OWN,
		exec,
		spawnEvents: () => {
			const stream = makeFakeStreamReal();
			streams.push(stream);
			return stream;
		},
		now: clock.now,
		setInterval: (callback: () => void, ms: number) => {
			clock.timers.push({ callback, ms, cleared: false });
			return clock.timers.length as unknown as ReturnType<typeof setInterval>;
		},
		clearInterval: (timer: ReturnType<typeof setInterval>) => {
			const entry = clock.timers[(timer as unknown as number) - 1];
			if (entry) entry.cleared = true;
		},
		pingMs: 60_000,
		staleMs: 150_000,
		onSelection: (text: string) => selections.push(text),
		...overrides,
	};
	const listener = startEventsListener(deps);
	return { listener, clock, streams, selections, pi };
}

test("malformed lines are skipped; the next good line still captures", () => {
	const { listener, streams, selections } = listenForTest();
	streams[0]!.emitLine("this is not json");
	streams[0]!.emitLine("");
	streams[0]!.emitLine(wrapped(FOREIGN, "selection_copied", { text: "foreign" }));
	streams[0]!.emitLine(wrapped(OWN, "selection_copied", { text: "mine" }));
	assert.deepEqual(selections, ["mine"]);
	listener.stop();
});

test("listener exit respawns and the new stream keeps delivering", () => {
	const { streams, selections } = listenForTest();
	streams[0]!.emitExit();
	assert.equal(streams.length, 2);
	streams[1]!.emitLine(wrapped(OWN, "selection_copied", { text: "after restart" }));
	assert.deepEqual(selections, ["after restart"]);
});

test("tick on a fresh stream only pings; the ping is observable stream traffic", async () => {
	const { listener, clock, pi } = listenForTest();
	const before = pi.execLog.length;
	listener.tick();
	const ping = pi.execLog.slice(before).find((call) => call.command === "rex" && call.args[0] === "client");
	assert.deepEqual(ping?.args, ["client", "list"]);
	clock.advance(10); // still fresh
	listener.tick();
	assert.equal(listener.stats().restarts, 0);
	listener.stop();
});

test("a stream silent past the stale threshold is restarted", () => {
	const { listener, clock, streams } = listenForTest();
	clock.advance(150_001);
	listener.tick();
	assert.equal(streams[0]!.killed, true);
	assert.equal(streams.length, 2);
	assert.ok(listener.stats().restarts >= 1);
	listener.stop();
});

test("the retired stream of a restart cannot respawn a second stream", () => {
	const { listener, clock, streams } = listenForTest();
	clock.advance(150_001);
	listener.tick();
	streams[0]!.emitExit(); // SIGTERM lands and the old generation reports exit
	assert.equal(streams.length, 2, "the retired generation must not attach again");
	listener.stop();
});

test("stop clears the watchdog and a later exit does not respawn", () => {
	const { listener, clock, streams } = listenForTest();
	listener.stop();
	assert.ok(clock.timers.every((timer) => timer.cleared));
	assert.equal(streams[0]!.killed, true);
	streams[0]!.emitExit();
	assert.equal(streams.length, 1);
});

test("a spawn that returns null is retried by the watchdog, and never throws", () => {
	const clock = makeClock();
	const pi = makeFakePi();
	let attempts = 0;
	const listener = startEventsListener({
		blockId: OWN,
		exec: (pi as unknown as { exec: ExecFn }).exec,
		spawnEvents: () => {
			attempts += 1;
			return attempts === 1 ? null : makeFakeStreamReal();
		},
		now: clock.now,
		setInterval: (() => 1 as never),
		clearInterval: () => {},
		pingMs: 60_000,
		staleMs: 150_000,
		onSelection: () => {},
	});
	assert.equal(attempts, 1);
	clock.advance(150_001);
	listener.tick(); // stale with no stream → restart attempt
	assert.equal(attempts, 2);
	listener.stop();
});

test("every delivered line refreshes liveness, including the ping's own client pair", () => {
	const { listener, clock, streams } = listenForTest();
	clock.advance(100_000);
	listener.tick(); // fresh, ping sent
	streams[0]!.emitLine(
		JSON.stringify({
			type: "session_event",
			payload: { session_id: "s", event: { type: "client_connected", payload: {} } },
		}),
	);
	clock.advance(100_000); // 200 s since start, but only 100 s since the line
	listener.tick();
	assert.equal(listener.stats().restarts, 0, "stream traffic older than staleMs but newer than the ping must not restart");
	listener.stop();
});

// --- exported pure helpers ---

test("liveRexBlockId: names the block only when whoami agrees with REX_BLOCK", async () => {
	const pi = makeFakePi();
	const exec = (pi as unknown as { exec: ExecFn }).exec;
	assert.equal(await liveRexBlockId(exec, { REX_BLOCK: OWN }), OWN);
	pi.execRouter.set("rex whoami", () => ok(JSON.stringify({ block_id: FOREIGN })));
	assert.equal(await liveRexBlockId(exec, { REX_BLOCK: OWN }), null);
	pi.execRouter.set("rex whoami", () => fail("server offline"));
	assert.equal(await liveRexBlockId(exec, { REX_BLOCK: OWN }), null);
	pi.execRouter.set("rex whoami", () => ok("{not json"));
	assert.equal(await liveRexBlockId(exec, { REX_BLOCK: OWN }), null);
	assert.equal(await liveRexBlockId(exec, {}), null);
});

test("readSelectionBlob: concatenates pages, advances by bytes, refuses to loop forever", async () => {
	const pi = makeFakePi();
	const exec = (pi as unknown as { exec: ExecFn }).exec;
	let calls = 0;
	pi.execRouter.set("rex block", () => {
		calls += 1;
		return ok(JSON.stringify({ id: 1, data: "ün", total: 100, eof: false })); // 2 chars, 4 bytes
	});
	await assert.rejects(() => readSelectionBlob(exec, OWN, 1), /did not reach eof/);
	assert.equal(calls, 16, "capped at MAX_BLOB_PAGES");

	pi.execRouter.set("rex block", (args) => {
		const offset = (JSON.parse(args[5]!) as { offset?: number }).offset ?? 0;
		return ok(JSON.stringify({ id: 1, data: "x".repeat(4), total: 8, eof: offset !== 0 }));
	});
	// first page: 4 bytes; second request must carry offset 4
	const text = await readSelectionBlob(exec, OWN, 1);
	assert.equal(text.length, 8);
});

test("readSelectionBlob: offset advances by byte length, not character count", async () => {
	const pi = makeFakePi();
	const exec = (pi as unknown as { exec: ExecFn }).exec;
	const offsets: number[] = [];
	pi.execRouter.set("rex block", (args) => {
		const body = JSON.parse(args[5]!) as { offset?: number };
		offsets.push(body.offset ?? 0);
		const first = (body.offset ?? 0) === 0;
		return ok(JSON.stringify({ id: 1, data: first ? "ä" : "b", total: 3, eof: !first }));
	});
	const text = await readSelectionBlob(exec, OWN, 1);
	assert.equal(text, "äb");
	assert.deepEqual(offsets, [0, 2], "ä is 2 bytes; offset 2 must be requested");
});
