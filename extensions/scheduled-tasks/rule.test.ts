/**
 * The fire rule, as a table. No clocks: every call passes its own `now`, and
 * every instant is a plain number.
 *
 * Each branch exists to stop one accident: a `paused` record that keeps firing,
 * a closed laptop unleashing ten catch-up wakes at once, a slow command being
 * re-launched under itself, a broken schedule hammering every minute, and a
 * finished schedule running forever. The strictness edges (due AT the instant,
 * backoff released AT the instant, catch-up strictly past one period, complete
 * AT maxRuns) are pinned because a minute of drift in either direction changes
 * what the user sees.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	applyFireOutcome,
	advanceAfterDispatch,
	advanceAfterSkip,
	backoffDelayMs,
	decideFire,
	type FireOptions,
} from "./rule.ts";
import { resolveSchedule } from "./schedule.ts";
import { DEFAULT_MAX_RUNS, type ScheduleRecord } from "./types.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

function makeRecord(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
	return {
		id: "s1",
		kind: "prompt",
		prompt: "run the standup",
		schedule: "1h",
		status: "active",
		createdAt: "2025-01-01T00:00:00.000Z",
		sessionId: "sess-1",
		cwd: "/tmp/work",
		nextFireAt: 1_000,
		runCount: 0,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		...overrides,
	};
}

const baseOpts: FireOptions = { inFlight: false, periodMs: MINUTE_MS, backoffCapMs: HOUR_MS };

/** A recurrence stub with a controllable answer. */
function stubRecurrence(next: number | null) {
	return { expression: "stub", nextFire: (_after: number) => next };
}

describe("decideFire: nothing to do", () => {
	it("leaves paused and completed records alone", () => {
		assert.deepEqual(decideFire(makeRecord({ status: "paused" }), 10_000, baseOpts), { action: "none" });
		assert.deepEqual(decideFire(makeRecord({ status: "completed" }), 10_000, baseOpts), { action: "none" });
	});

	it("leaves a record with no slot alone", () => {
		// A cron horizon exhausted: there is no next slot to be due for.
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: null }), Number.MAX_SAFE_INTEGER, baseOpts), {
			action: "none",
		});
	});

	it("waits for a slot that has not arrived, one millisecond and one hour alike", () => {
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: 1_000 }), 999, baseOpts), { action: "none" });
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: 1_000 }), 0, baseOpts), { action: "none" });
	});

	it("never touches the record it judged", () => {
		const record = makeRecord({ consecutiveFailures: 2 });
		const snapshot = { ...record };
		decideFire(record, 10 ** 12, baseOpts);
		assert.deepEqual(record, snapshot);
	});
});

describe("decideFire: dispatch", () => {
	it("is due at the very instant of the slot", () => {
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: 1_000 }), 1_000, baseOpts), {
			action: "dispatch",
			catchUp: false,
		});
	});

	it("flags catch-up only strictly past one period of lag", () => {
		const record = makeRecord({ nextFireAt: 1_000 });
		// lag == period → a fire, not a rescue.
		assert.deepEqual(decideFire(record, 1_000 + MINUTE_MS, baseOpts), { action: "dispatch", catchUp: false });
		// lag == period + 1 → the machine was closed over a slot.
		assert.deepEqual(decideFire(record, 1_000 + MINUTE_MS + 1, baseOpts), { action: "dispatch", catchUp: true });
	});

	it("never flags catch-up when the schedule has no period to lag by", () => {
		const opts: FireOptions = { inFlight: false, backoffCapMs: HOUR_MS };
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: 0 }), 10 ** 12, opts), {
			action: "dispatch",
			catchUp: false,
		});
	});
});

describe("decideFire: complete", () => {
	it("completes at the default budget the moment it is reached", () => {
		const at = makeRecord({ runCount: DEFAULT_MAX_RUNS });
		assert.deepEqual(decideFire(at, 1_000, baseOpts), { action: "complete" });
		const oneShort = makeRecord({ runCount: DEFAULT_MAX_RUNS - 1 });
		assert.deepEqual(decideFire(oneShort, 1_000, baseOpts), { action: "dispatch", catchUp: false });
	});

	it("honours a per-record maxRuns and outranks overlap", () => {
		const spent = makeRecord({ maxRuns: 3, runCount: 3, nextFireAt: 1_000 });
		assert.deepEqual(decideFire(spent, 5_000, { ...baseOpts, inFlight: true }), { action: "complete" });
	});
});

describe("decideFire: overlap", () => {
	it("skips a fire due while the previous one still runs", () => {
		const opts: FireOptions = { ...baseOpts, inFlight: true };
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: 1_000 }), 1_000, opts), { action: "skip-overlap" });
	});

	it("stays silent while the previous fire runs and no slot is due", () => {
		const opts: FireOptions = { ...baseOpts, inFlight: true };
		assert.deepEqual(decideFire(makeRecord({ nextFireAt: 1_000 }), 999, opts), { action: "none" });
	});

	it("ranks overlap above a pending backoff — the slot is being lost either way", () => {
		const opts: FireOptions = { ...baseOpts, inFlight: true };
		const record = makeRecord({ nextFireAt: 1_000, consecutiveFailures: 2 });
		assert.deepEqual(decideFire(record, 1_000, opts), { action: "skip-overlap" });
	});
});

describe("decideFire: backoff", () => {
	it("holds a due slot for period × 2^failures and names the release instant", () => {
		const record = makeRecord({ nextFireAt: 0, consecutiveFailures: 1 });
		const late = decideFire(record, 2 * MINUTE_MS - 1, baseOpts);
		assert.deepEqual(late, { action: "backoff", earliestAt: 2 * MINUTE_MS });
	});

	it("releases at the earliest instant — exactly at it, not a millisecond rule", () => {
		const record = makeRecord({ nextFireAt: 0, consecutiveFailures: 1 });
		// Lag at release is 2 periods, so the release fire is also a catch-up.
		assert.deepEqual(decideFire(record, 2 * MINUTE_MS, baseOpts), { action: "dispatch", catchUp: true });
	});

	it("stays silent before the slot arrives even with failures stacked", () => {
		// Backoff delays a DUE slot; it never makes an unarrived slot actionable.
		const record = makeRecord({ nextFireAt: 10_000, consecutiveFailures: 5 });
		assert.deepEqual(decideFire(record, 5_000, baseOpts), { action: "none" });
	});

	it("treats a cron record with no period as backing off to the cap", () => {
		const opts: FireOptions = { inFlight: false, backoffCapMs: HOUR_MS };
		const record = makeRecord({ nextFireAt: 0, consecutiveFailures: 1 });
		assert.deepEqual(decideFire(record, HOUR_MS - 1, opts), { action: "backoff", earliestAt: HOUR_MS });
		assert.deepEqual(decideFire(record, HOUR_MS, opts), { action: "dispatch", catchUp: false });
	});

	it("treats a zero cap as no backoff at all", () => {
		const opts: FireOptions = { inFlight: false, periodMs: MINUTE_MS, backoffCapMs: 0 };
		const record = makeRecord({ nextFireAt: 0, consecutiveFailures: 4 });
		assert.deepEqual(decideFire(record, 0, opts), { action: "dispatch", catchUp: false });
	});
});

describe("backoffDelayMs", () => {
	it("is min(period × 2^n, cap) — pinned at n = 0, 1, 3 and where the cap bites", () => {
		assert.equal(backoffDelayMs(0, MINUTE_MS, HOUR_MS), MINUTE_MS);
		assert.equal(backoffDelayMs(1, MINUTE_MS, HOUR_MS), 2 * MINUTE_MS);
		assert.equal(backoffDelayMs(3, MINUTE_MS, HOUR_MS), 8 * MINUTE_MS);
		assert.equal(backoffDelayMs(5, MINUTE_MS, HOUR_MS), 32 * MINUTE_MS);
		// 60_000 × 2^6 = 64 min > 60 min cap.
		assert.equal(backoffDelayMs(6, MINUTE_MS, HOUR_MS), HOUR_MS);
		assert.equal(backoffDelayMs(1100, MINUTE_MS, HOUR_MS), HOUR_MS, "2^1100 overflows to Infinity; the cap still holds");
	});

	it("falls back to the cap when the schedule has no period, and to zero below n = 0", () => {
		assert.equal(backoffDelayMs(1, undefined, HOUR_MS), HOUR_MS);
		assert.equal(backoffDelayMs(0, undefined, HOUR_MS), HOUR_MS, "no period means the cap at every n");
		assert.equal(backoffDelayMs(-3, MINUTE_MS, HOUR_MS), MINUTE_MS);
	});
});

describe("advanceAfterDispatch", () => {
	it("collapses a missed storm to one slot after now", () => {
		const hourly = resolveSchedule("1h");
		if (!hourly.ok) throw new Error("1h must resolve");
		const fiveHoursAgo = 10 ** 12 - 5 * HOUR_MS;
		const now = 10 ** 12;
		const record = makeRecord({ nextFireAt: fiveHoursAgo });

		const advanced = advanceAfterDispatch(record, now, hourly.recurrence);
		// Not fiveHoursAgo + period — the ten missed slots are gone.
		assert.equal(advanced.nextFireAt, now + HOUR_MS);
		assert.equal(advanced.runCount, 1);
		assert.equal(advanced.lastFiredAt, now);
	});

	it("keeps every field the fire does not own", () => {
		const record = makeRecord({ nextFireAt: 0, consecutiveFailures: 2, lastError: "boom", skippedOverlaps: 3 });
		const advanced = advanceAfterDispatch(record, 100, stubRecurrence(500));
		assert.equal(advanced.consecutiveFailures, 2, "a dispatch is not a success; the streak survives");
		assert.equal(advanced.lastError, "boom");
		assert.equal(advanced.skippedOverlaps, 3);
		assert.equal(advanced.id, "s1");
		assert.equal(advanced.nextFireAt, 500);
	});

	it("stores null when the recurrence is exhausted", () => {
		const advanced = advanceAfterDispatch(makeRecord(), 100, stubRecurrence(null));
		assert.equal(advanced.nextFireAt, null);
	});

	it("does not mutate the record it advanced", () => {
		const record = makeRecord({ nextFireAt: 0 });
		const snapshot = { ...record };
		advanceAfterDispatch(record, 100, stubRecurrence(500));
		assert.deepEqual(record, snapshot);
	});
});

describe("advanceAfterSkip", () => {
	it("moves the slot and counts the loss without spending the budget", () => {
		const record = makeRecord({ nextFireAt: 0, runCount: 7, skippedOverlaps: 2, lastFiredAt: -50 });
		const skipped = advanceAfterSkip(record, 100, stubRecurrence(500));
		assert.equal(skipped.skippedOverlaps, 3);
		assert.equal(skipped.runCount, 7, "a skipped fire never happened; the budget is untouched");
		assert.equal(skipped.nextFireAt, 500);
		assert.equal(skipped.lastFiredAt, -50, "no fire, no new firing time");
	});

	it("does not mutate the record it advanced", () => {
		const record = makeRecord({ nextFireAt: 0 });
		const snapshot = { ...record };
		advanceAfterSkip(record, 100, stubRecurrence(500));
		assert.deepEqual(record, snapshot);
	});
});

describe("applyFireOutcome", () => {
	it("resets the streak and clears the error on success", () => {
		const record = makeRecord({ consecutiveFailures: 3, lastError: "exit 1" });
		const outcome = applyFireOutcome(record, true);
		assert.equal(outcome.record.consecutiveFailures, 0);
		assert.equal(outcome.record.lastError, undefined);
		assert.equal(outcome.notify, false);
	});

	it("notifies on the first consecutive failure only", () => {
		const fresh = applyFireOutcome(makeRecord({ lastError: undefined }), false, "spawn ENOENT");
		assert.equal(fresh.record.consecutiveFailures, 1);
		assert.equal(fresh.record.lastError, "spawn ENOENT");
		assert.equal(fresh.notify, true, "the human should hear about a schedule that just broke");

		const stillBroken = applyFireOutcome(fresh.record, false, "still broken");
		assert.equal(stillBroken.record.consecutiveFailures, 2);
		assert.equal(stillBroken.notify, false, "a schedule that has been failing stays quiet");

		// Recovery, then a new break: the next first failure notifies again.
		const recovered = applyFireOutcome(stillBroken.record, true);
		const brokenAgain = applyFireOutcome(recovered.record, false, "again");
		assert.equal(brokenAgain.notify, true);
	});

	it("keeps the previous error text when a failure carries none", () => {
		const record = makeRecord({ consecutiveFailures: 1, lastError: "exit 2" });
		const outcome = applyFireOutcome(record, false);
		assert.equal(outcome.record.consecutiveFailures, 2);
		assert.equal(outcome.record.lastError, "exit 2");
	});

	it("does not mutate the record it folded", () => {
		const record = makeRecord({ consecutiveFailures: 1, lastError: "x" });
		const snapshot = { ...record };
		applyFireOutcome(record, false, "y");
		applyFireOutcome(record, true);
		assert.deepEqual(record, snapshot);
	});
});

describe("a failing hour, end to end", () => {
	it("dispatches, fails, backs off, retries at the release instant, recovers", () => {
		const hourly = resolveSchedule("1h");
		if (!hourly.ok) throw new Error("1h must resolve");
		const recurrence = hourly.recurrence;
		const opts: FireOptions = { inFlight: false, periodMs: HOUR_MS, backoffCapMs: 10 * HOUR_MS };

		// Fire at T, fail.
		let record = makeRecord({ nextFireAt: 0 });
		record = advanceAfterDispatch(record, 0, recurrence); // nextFireAt = 1h, runCount = 1
		const failed = applyFireOutcome(record, false, "exit 1");
		assert.equal(failed.notify, true);
		record = failed.record;

		// The next slot (1h) is due, but one failure means waiting 2h past it.
		assert.deepEqual(decideFire(record, HOUR_MS, opts), { action: "backoff", earliestAt: 3 * HOUR_MS });
		// Released at 3h — and the slot is now 2 periods old, so the wake says so.
		assert.deepEqual(decideFire(record, 3 * HOUR_MS, opts), { action: "dispatch", catchUp: true });

		// Retry at the release instant, succeed: the streak and its error are gone.
		record = advanceAfterDispatch(record, 3 * HOUR_MS, recurrence); // nextFireAt = 4h
		record = applyFireOutcome(record, true).record;
		assert.equal(record.consecutiveFailures, 0);
		assert.equal(record.lastError, undefined);
		assert.equal(record.runCount, 2, "the failed fire spent budget — it ran and failed, unlike a skip");

		// And the next slot is a normal fire.
		assert.deepEqual(decideFire(record, 4 * HOUR_MS, opts), { action: "dispatch", catchUp: false });
	});
});
