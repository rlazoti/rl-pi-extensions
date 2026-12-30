/**
 * The pump over a fake store and recording runners.
 *
 * What is only visible here is the *order and the gate*: the advance must be
 * in the store before the runner is called (a crash between the two is the
 * double-fire this design exists to prevent); the idle gate must hold the
 * whole tick off the store; notifications obey the policy; and one record's
 * poison must not stop the tick. The rule itself (what a verdict means) is
 * `rule.test.ts`; what the runners really do is `fires.test.ts`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createPump, parseScheduleRecords, pauseReason, pumpMessages, type FireResult, type TickReport } from "./pump.ts";
import { StoreCorruptionError, type JsonArrayStore, type LoadedRecords, type MutationOutcome } from "./store.ts";
import { DEFAULT_MAX_RUNS, type ScheduleRecord } from "./types.ts";
import type { NotifyKind } from "./pump.ts";

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0); // a fixed "now": Thu 15 Jan 2026, UTC
const MIN = 60_000;

function record(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
	return {
		id: "standup",
		kind: "prompt",
		schedule: "30m",
		status: "active",
		createdAt: new Date(T0 - 86_400_000).toISOString(),
		sessionId: "s-1",
		cwd: "",
		nextFireAt: T0 - MIN, // due one minute before "now"
		runCount: 0,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		prompt: "post the standup",
		...overrides,
	};
}

/** The store, as an in-memory stand-in with the same handle the pump uses. */
function fakeStore(start: ScheduleRecord[] = []) {
	let records = structuredClone(start);
	const writes: number[] = [];
	const handle = {
		filePath: "/fake/tasks.json",
		load(): LoadedRecords<ScheduleRecord> {
			return { records: structuredClone(records) };
		},
		mutate<R>(callback: (records: ScheduleRecord[]) => MutationOutcome<R>): R {
			const draft = structuredClone(records);
			const outcome = callback(draft);
			if (outcome.write) {
				records = draft;
				writes.push(1);
			}
			return outcome.result;
		},
	} as unknown as JsonArrayStore<ScheduleRecord>;
	return {
		handle,
		get records() {
			return records;
		},
		set records(next: ScheduleRecord[]) {
			records = next;
		},
		writes,
	};
}

interface Harness {
	now: number;
	lastUserActivityAt: number;
	records: ScheduleRecord[];
	promptRuns: { record: ScheduleRecord; catchUp: boolean }[];
	commandRuns: ScheduleRecord[];
	notes: { message: string; kind: NotifyKind }[];
	pump: ReturnType<typeof createPump>;
	store: ReturnType<typeof fakeStore>;
	/** Override the fire result; default resolves ok immediately. */
	onPrompt?: (record: ScheduleRecord) => Promise<FireResult> | FireResult;
	onCommand?: (record: ScheduleRecord) => Promise<FireResult> | FireResult;
}

function makePump(options: {
	records?: ScheduleRecord[];
	now?: number;
	userQuietMs?: number;
	notify?: "failures" | "all" | "none";
	lastUserActivityAt?: number;
	onPrompt?: Harness["onPrompt"];
	onCommand?: Harness["onCommand"];
} = {}): Harness {
	const store = fakeStore(options.records ?? []);
	const harness: Harness = {
		now: options.now ?? T0,
		lastUserActivityAt: options.lastUserActivityAt ?? T0 - 60_000, // quiet for a minute: the gate is open
		records: [],
		promptRuns: [],
		commandRuns: [],
		notes: [],
		store,
		pump: null as unknown as ReturnType<typeof createPump>,
	};
	harness.pump = createPump({
		now: () => harness.now,
		store: store.handle,
		sessionId: "s-1",
		runners: {
			runPrompt(r, catchUp) {
				harness.promptRuns.push({ record: r, catchUp });
				return Promise.resolve(options.onPrompt ? options.onPrompt(r) : { ok: true });
			},
			runCommand(r) {
				harness.commandRuns.push(r);
				return Promise.resolve(options.onCommand ? options.onCommand(r) : { ok: true });
			},
		},
		notify: (message, kind) => harness.notes.push({ message, kind }),
		config: { notify: options.notify ?? "all", userQuietMs: options.userQuietMs ?? 0 },
		lastUserActivityAt: () => harness.lastUserActivityAt,
	});
	return harness;
}

const find = (h: Harness, id: string) => h.store.records.find((r) => r.id === id)!;

describe("tick gates", () => {
	it("the idle gate holds the whole tick off the store and says so", () => {
		const h = makePump({ records: [record()], userQuietMs: 30_000, lastUserActivityAt: T0 - 5_000 });
		const report = h.pump.tick();
		assert.equal(report.idleSkipped, true);
		assert.equal(h.promptRuns.length, 0);
		assert.equal(h.store.writes.length, 0);
	});

	it("a zero quiet window opens the gate (the config's documented 0)", () => {
		const h = makePump({ records: [record()], userQuietMs: 0, lastUserActivityAt: T0 });
		h.pump.tick();
		assert.equal(h.promptRuns.length, 1);
	});

	it("another session's schedule is that session's clock, not this one's", () => {
		const h = makePump({ records: [record({ sessionId: "s-2" })] });
		const report = h.pump.tick();
		assert.equal(h.promptRuns.length, 0);
		assert.deepEqual(report, { idleSkipped: false, handled: [], dispatched: [] });
	});

	it("paused and completed records are not even decided", () => {
		const h = makePump({ records: [record({ status: "paused" }), record({ id: "done", status: "completed" })] });
		const report = h.pump.tick();
		assert.equal(h.promptRuns.length, 0);
		assert.deepEqual(report.handled, []);
	});
});

describe("advance-before-dispatch", () => {
	it("the store already holds the next slot while the runner is called", () => {
		let seenAtDispatch: ScheduleRecord | undefined;
		const store = fakeStore([record()]);
		const pump = createPump({
			now: () => T0,
			store: store.handle,
			sessionId: "s-1",
			runners: {
				runPrompt(r) {
					// What the FILE would show if we crashed right here: the
					// advance, not the old slot. A crash cannot double-fire.
					seenAtDispatch = store.records[0];
					return Promise.resolve({ ok: true });
				},
				runCommand: () => Promise.resolve({ ok: true }),
			},
			notify: () => undefined,
			config: { notify: "all", userQuietMs: 0 },
			lastUserActivityAt: () => 0,
		});
		pump.tick();
		assert.ok(seenAtDispatch);
		assert.ok(seenAtDispatch!.nextFireAt! > T0, "next slot must be strictly after now");
		assert.equal(seenAtDispatch!.runCount, 1);
		assert.equal(seenAtDispatch!.lastFiredAt, T0);
	});

	it("ten missed slots collapse to one dispatch — and the prompt says catch-up", () => {
		// 30m interval, slot overdue by 4 periods: ONE fire, flagged.
		const h = makePump({ records: [record({ nextFireAt: T0 - 4 * 30 * MIN })] });
		const report = h.pump.tick();
		assert.equal(h.promptRuns.length, 1);
		assert.equal(h.promptRuns[0]!.catchUp, true);
		assert.deepEqual(report.dispatched, ["standup"]);
		// The stored slot is the single next one after now, not the second missed.
		assert.ok(find(h, "standup").nextFireAt! > T0);
	});

	it("a slot lagging by less than a period dispatches without the catch-up flag", () => {
		const h = makePump({ records: [record({ nextFireAt: T0 - MIN })] });
		h.pump.tick();
		assert.equal(h.promptRuns[0]!.catchUp, false);
	});

	it("an unarrived slot is left alone, byte for byte", () => {
		const h = makePump({ records: [record({ nextFireAt: T0 + MIN })] });
		h.pump.tick();
		assert.equal(h.store.writes.length, 0);
	});
});

describe("outcomes fold after the runner settles", () => {
	it("a success clears the streak, speaks when policy allows, and is quiet under failures", async () => {
		// The slot must sit PAST the backoff hold a streak-1 record earns
		// (one period), or `decideFire` holds it in backoff and nothing runs.
		const all = makePump({ records: [record({ consecutiveFailures: 1, nextFireAt: T0 - 61 * MIN })] });
		all.pump.tick();
		await all.pump.settle();
		assert.equal(find(all, "standup").consecutiveFailures, 0);
		assert.deepEqual(all.notes.map((n) => n.message), [pumpMessages.succeeded("standup")]);

		const strict = makePump({ records: [record()], notify: "failures" });
		strict.pump.tick();
		await strict.pump.settle();
		assert.deepEqual(strict.notes, []);
	});

	it("a failure records the error, extends the streak, and notifies once per failure", async () => {
		const h = makePump({ records: [record()], onCommand: () => ({ ok: false, error: "exit code 1" }) });
		const cmd = record({ id: "tests", kind: "command", command: "npm test", prompt: undefined });
		h.store.records = [cmd];
		h.pump.tick();
		await h.pump.settle();
		const after = find(h, "tests");
		assert.equal(after.consecutiveFailures, 1);
		assert.equal(after.lastError, "exit code 1");
		assert.deepEqual(h.notes, [{ message: pumpMessages.failed("tests", "exit code 1"), kind: "problem" }]);
	});

	it("a rejected runner is a failed fire, never a lost tick", async () => {
		const h = makePump({ records: [record()], onPrompt: () => Promise.reject(new Error("host gone")) });
		h.pump.tick();
		await h.pump.settle();
		assert.equal(find(h, "standup").consecutiveFailures, 1);
		assert.equal(find(h, "standup").lastError, "host gone");
	});

	it("a synchronously throwing runner is the same story", async () => {
		const store = fakeStore([record({ kind: "command", command: "x", prompt: undefined })]);
		const pump = createPump({
			now: () => T0,
			store: store.handle,
			sessionId: "s-1",
			runners: {
				runPrompt: () => Promise.resolve({ ok: true }),
				runCommand: () => {
					throw new Error("spawn exploded");
				},
			},
			notify: () => undefined,
			config: { notify: "all", userQuietMs: 0 },
			lastUserActivityAt: () => 0,
		});
		pump.tick();
		await pump.settle();
		assert.equal(store.records[0]!.lastError, "spawn exploded");
	});

	it("a runner that resolves with nothing is a failure, not a success", async () => {
		const store = fakeStore([record()]);
		const pump = createPump({
			now: () => T0,
			store: store.handle,
			sessionId: "s-1",
			runners: {
				runPrompt: () => Promise.resolve(undefined as never),
				runCommand: () => Promise.resolve({ ok: true }),
			},
			notify: () => undefined,
			config: { notify: "all", userQuietMs: 0 },
			lastUserActivityAt: () => 0,
		});
		pump.tick();
		await pump.settle();
		assert.equal(store.records[0]!.consecutiveFailures, 1);
	});
});

describe("backoff, overlap, completion", () => {
	it("a held backoff leaves the record untouched this tick", () => {
		// 30m period, one failure: earliestAt = slot + 60m; now is slot + 1m.
		const h = makePump({ records: [record({ consecutiveFailures: 1, nextFireAt: T0 - MIN })] });
		const report = h.pump.tick();
		assert.equal(h.promptRuns.length, 0);
		assert.equal(h.store.writes.length, 0);
		assert.deepEqual(report.handled, []);
	});

	it("a due record with a fire in flight skips the slot without spending the budget", async () => {
		let release!: (result: FireResult) => void;
		const store = fakeStore([record({ kind: "command", command: "long", prompt: undefined })]);
		// The clock moves: the second tick must find a DUE slot while the
		// first fire is still open — at the same instant, the advanced slot
		// is simply not due yet, and there is nothing to skip.
		let currentNow = T0;
		const pump = createPump({
			now: () => currentNow,
			store: store.handle,
			sessionId: "s-1",
			runners: {
				runPrompt: () => Promise.resolve({ ok: true }),
				runCommand: () => new Promise<FireResult>((resolve) => (release = resolve)),
			},
			notify: () => undefined,
			config: { notify: "all", userQuietMs: 0 },
			lastUserActivityAt: () => 0,
		});
		pump.tick(); // dispatches; the promise stays open
		assert.deepEqual(pump.inFlight(), ["standup"]);
		const before = store.records[0]!;
		currentNow = T0 + 31 * MIN; // the advanced slot (T0 + 30m) is due again
		const report = pump.tick(); // second tick sees it in flight
		assert.equal(report.handled[0], "standup");
		const after = store.records[0]!;
		assert.equal(after.skippedOverlaps, before.skippedOverlaps + 1);
		assert.equal(after.runCount, before.runCount, "a skipped slot never spends the budget");
		assert.ok(after.nextFireAt! > before.nextFireAt!, "and the slot still moves on");
		release({ ok: true });
		await pump.settle();
		assert.deepEqual(pump.inFlight(), []);
	});

	it("a spent budget completes once and says the numbers", () => {
		const h = makePump({ records: [record({ runCount: 5, maxRuns: 5 })] });
		h.pump.tick();
		assert.equal(find(h, "standup").status, "completed");
		assert.deepEqual(h.notes, [{ message: pumpMessages.completedRuns("standup", 5, 5), kind: "notice" }]);
	});

	it("a fire whose schedule has no future slot completes in the same fold", async () => {
		// Feb 30 never exists: the expression is valid, but the advance after
		// this fire has nowhere to go. The outcome fold completes alongside —
		// one line of news, the completion, not the success.
		const h = makePump({ records: [record({ schedule: "0 0 30 2 *" })] });
		h.pump.tick();
		await h.pump.settle();
		const after = find(h, "standup");
		assert.equal(after.status, "completed");
		assert.equal(after.nextFireAt, null);
		assert.equal(after.runCount, 1);
		assert.deepEqual(h.notes.map((n) => n.message), [pumpMessages.completedExhausted("standup")]);
	});

	it("an active record with no slot left is finished, once", () => {
		const h = makePump({ records: [record({ nextFireAt: null })] });
		const report = h.pump.tick();
		assert.equal(find(h, "standup").status, "completed");
		assert.deepEqual(report.handled, ["standup"]);
		// Second tick: already completed, nothing new.
		h.pump.tick();
		assert.equal(h.notes.filter((n) => n.message.includes("completed")).length, 1);
	});
});

describe("invalid schedules", () => {
	it("an expression that stopped resolving pauses the record with its reason", () => {
		const h = makePump({ records: [record({ schedule: "every 30 mins" })] });
		const report = h.pump.tick();
		const after = find(h, "standup");
		assert.equal(after.status, "paused");
		assert.equal(after.lastError, pauseReason("every 30 mins", "invalid"));
		assert.match(h.notes[0]!.message, /paused: schedule "every 30 mins" does not resolve \(invalid\)/);
		assert.deepEqual(report.handled, ["standup"]);
	});

	it("a six-field hand-edit pauses with the six-field reason", () => {
		const h = makePump({ records: [record({ schedule: "0 0 * * 1-5" + " *" })] });
		h.pump.tick();
		assert.match(find(h, "standup").lastError!, /\(six-field\)/);
	});
});

describe("tick resilience", () => {
	it("one record's poison does not stop the records after it", () => {
		// The first record's advance-mutate throws (a store wedged on that one
		// path); the second record must still dispatch.
		let calls = 0;
		const store = fakeStore([record({ id: "poisoned" }), record({ id: "healthy" })]);
		const realMutate = store.handle.mutate.bind(store.handle);
		(store.handle as unknown as { mutate: never }).mutate = ((callback: never) => {
			calls += 1;
			if (calls === 1) throw new Error("disk on fire");
			return realMutate(callback as never);
		}) as never;
		const pump = createPump({
			now: () => T0,
			store: store.handle,
			sessionId: "s-1",
			runners: {
				runPrompt: () => Promise.resolve({ ok: true }),
				runCommand: () => Promise.resolve({ ok: true }),
			},
			notify: () => undefined,
			config: { notify: "all", userQuietMs: 0 },
			lastUserActivityAt: () => 0,
		});
		const report = pump.tick();
		assert.ok(report.dispatched.includes("healthy"), "the healthy record still fired");
	});

	it("a store that refuses to load just ticks again later", () => {
		const pump = createPump({
			now: () => T0,
			store: {
				filePath: "/fake",
				load() {
					throw new Error("EIO");
				},
				mutate: () => undefined as never,
			} as unknown as JsonArrayStore<ScheduleRecord>,
			sessionId: "s-1",
			runners: {
				runPrompt: () => Promise.resolve({ ok: true }),
				runCommand: () => Promise.resolve({ ok: true }),
			},
			notify: () => undefined,
			config: { notify: "all", userQuietMs: 0 },
			lastUserActivityAt: () => 0,
		});
		const report: TickReport = pump.tick();
		assert.equal(report.idleSkipped, false);
		assert.deepEqual(report.dispatched, []);
	});
});

describe("selfHeal", () => {
	it("pauses the unresolvable and completes the slotless, once each, this session only", () => {
		const h = makePump({
			records: [
				record({ id: "broken", schedule: "nonsense" }),
				record({ id: "spent", nextFireAt: null }),
				record({ id: "healthy", nextFireAt: T0 + MIN }),
				record({ id: "other", sessionId: "s-2", schedule: "nonsense" }),
			],
		});
		const outcome = h.pump.selfHeal();
		assert.deepEqual(outcome, { paused: ["broken"], completed: ["spent"] });
		assert.equal(find(h, "broken").status, "paused");
		assert.equal(find(h, "spent").status, "completed");
		assert.equal(find(h, "healthy").status, "active");
		assert.equal(find(h, "other").status, "active", "another session's damage is not ours to repair");
		// The second pass changes nothing and says nothing.
		const second = h.pump.selfHeal();
		assert.deepEqual(second, { paused: [], completed: [] });
	});

	it("the pause it wrote carries the reason a human can read", () => {
		const h = makePump({ records: [record({ id: "broken", schedule: "0 0 30 2 nonsense" })] });
		h.pump.selfHeal();
		assert.match(find(h, "broken").lastError!, /does not resolve/);
	});
});

describe("notify policy", () => {
	it("none silences even a failure", async () => {
		const h = makePump({
			records: [record({ kind: "command", command: "c", prompt: undefined })],
			notify: "none",
			onCommand: () => ({ ok: false, error: "boom" }),
		});
		h.pump.tick();
		await h.pump.settle();
		assert.deepEqual(h.notes, []);
	});

	it("failures speaks the problem and nothing else", async () => {
		const h = makePump({
			records: [record({ kind: "command", command: "c", prompt: undefined })],
			notify: "failures",
			onCommand: () => ({ ok: false, error: "boom" }),
		});
		h.pump.tick();
		await h.pump.settle();
		assert.deepEqual(h.notes, [{ message: pumpMessages.failed("standup", "boom"), kind: "problem" }]);
	});
});

describe("parseScheduleRecords", () => {
	const base = {
		id: "x",
		kind: "command",
		schedule: "1h",
		status: "active",
		createdAt: "2026-01-01T00:00:00.000Z",
		sessionId: "s",
		cwd: "",
		nextFireAt: 1,
	};

	it("rejects a top level that is not an array", () => {
		assert.throws(() => parseScheduleRecords({}), StoreCorruptionError);
	});

	it("rejects records without an id or with an unknown kind or status", () => {
		assert.throws(() => parseScheduleRecords([{ ...base, id: "" }]), /no string id/);
		assert.throws(() => parseScheduleRecords([{ ...base, kind: "vibe" }]), /expected "prompt" or "command"/);
		assert.throws(() => parseScheduleRecords([{ ...base, status: "sleeping" }]), /status/);
	});

	it("a missing counter reads as zero, not as corruption — counters are the safe default", () => {
		const [only] = parseScheduleRecords([{ id: "x", kind: "prompt", prompt: "p", schedule: "1h", status: "active" }]);
		assert.equal(only!.runCount, 0);
		assert.equal(only!.skippedOverlaps, 0);
		assert.equal(only!.consecutiveFailures, 0);
		assert.equal(only!.nextFireAt, null);
		assert.equal(only!.sessionId, "");
	});

	it("a poisoned field is corruption, not a default", () => {
		assert.throws(() => parseScheduleRecords([{ ...base, runCount: -1 }]), /bad runCount/);
		assert.throws(() => parseScheduleRecords([{ ...base, nextFireAt: "soon" }]), /non-numeric nextFireAt/);
		assert.throws(() => parseScheduleRecords([{ ...base, maxRuns: 0 }]), /bad maxRuns/);
		assert.throws(() => parseScheduleRecords([{ ...base, prompt: 7 }]), /non-string prompt/);
	});

	it("keeps what a fire needs: prompt, command, maxRuns, lastError, lastFiredAt", () => {
		const [rec] = parseScheduleRecords([
			{ ...base, kind: "prompt", prompt: "go", maxRuns: 3, lastError: "err", lastFiredAt: 42 },
		]);
		assert.equal(rec!.prompt, "go");
		assert.equal(rec!.maxRuns, 3);
		assert.equal(rec!.lastError, "err");
		assert.equal(rec!.lastFiredAt, 42);
	});

	it("a bare record defaults the budget only when it is read, not stored — absent stays absent", () => {
		const [rec] = parseScheduleRecords([{ ...base, kind: "prompt", prompt: "p" }]);
		assert.equal(rec!.maxRuns, undefined);
		// …and the formatter/pump supply DEFAULT_MAX_RUNS at the point of use.
		assert.equal(DEFAULT_MAX_RUNS, 200);
	});
});
