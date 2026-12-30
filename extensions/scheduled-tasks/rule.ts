/**
 * The fire rule: given a record and "now", what should the pump do?
 *
 * Every function here is pure — no clocks (the caller passes `now`), no fs, no
 * Pi. The pump reads a verdict, persists the advanced record BEFORE dispatching
 * (so a crash cannot double-fire), then acts. Three failure shapes drive the
 * design:
 *
 * - **Missed storm.** Pi was closed over ten slots. `advanceAfterDispatch`
 *   moves to the first slot strictly after `now`, so ten missed fires become
 *   one dispatch, flagged `catchUp` when the lag exceeds one period.
 * - **Overlap.** A fire due while the previous fire is still running is skipped
 *   and counted (`advanceAfterSkip`), never queued behind it.
 * - **Failing fire.** After a failure the record holds its slot; the next
 *   dispatch waits `backoffDelayMs` past it. A success resets the counter, so a
 *   schedule that recovers stops paying the penalty.
 *
 * Strictness, pinned by tests: a slot is due at its instant (`now >= nextFireAt`);
 * backoff releases at its instant (`now >= earliestAt` dispatches); catch-up
 * flags a lag strictly greater than one period; a record is complete the moment
 * `runCount` reaches `maxRuns`.
 */

import { DEFAULT_MAX_RUNS, type ScheduleRecord } from "./types.js";
import type { Recurrence } from "./schedule.js";

/** What the pump tells the rule about the moment of decision. */
export interface FireOptions {
	/** The previous fire for this record is still running. */
	inFlight: boolean;
	/** The schedule's period, when it has one (interval schedules do). */
	periodMs?: number;
	/** Ceiling for one backoff delay, e.g. `DEFAULT_BACKOFF_CAP_MS`. */
	backoffCapMs: number;
}

/**
 * The verdict for one pump tick. `complete` means the record hit `maxRuns` and
 * the caller should mark it completed (and notify once); the rule itself never
 * rewrites `status`.
 */
export type FireDecision =
	| { action: "dispatch"; catchUp: boolean }
	| { action: "none" }
	| { action: "skip-overlap" }
	| { action: "backoff"; earliestAt: number }
	| { action: "complete" };

/**
 * How long a failed schedule waits past its slot after `consecutiveFailures`
 * failures: `min(periodMs × 2^n, capMs)`.
 *
 * The formula is defined at n = 0 (one period) for testability; `decideFire`
 * only consults it from n ≥ 1, because zero failures mean no penalty. A record
 * whose schedule has no period (cron) cannot halve-and-double anything, so its
 * penalty is the cap. `decideFire` applies this only while a slot is already
 * due; an unarrived slot is simply `none`.
 */
export function backoffDelayMs(consecutiveFailures: number, periodMs: number | undefined, capMs: number): number {
	const n = Math.max(0, consecutiveFailures);
	if (periodMs === undefined) return capMs;
	return Math.min(periodMs * 2 ** n, capMs);
}

/**
 * Decide what to do with one record at instant `now`.
 *
 * Precedence (each earlier line wins): not active or no slot → `none`; the run
 * budget is spent → `complete`; the slot has not arrived → `none`; a fire is in
 * flight → `skip-overlap`; a backoff still holds the slot → `backoff`; else
 * `dispatch`, flagged `catchUp` when `now` lags the slot by strictly more than
 * one period.
 */
export function decideFire(record: ScheduleRecord, now: number, opts: FireOptions): FireDecision {
	if (record.status !== "active") return { action: "none" };
	if (record.nextFireAt === null) return { action: "none" };

	const maxRuns = record.maxRuns ?? DEFAULT_MAX_RUNS;
	if (record.runCount >= maxRuns) return { action: "complete" };

	if (now < record.nextFireAt) return { action: "none" };
	// Due now. An in-flight fire outranks even a pending backoff: the slot is
	// being skipped either way, and the overlap count is what the panel shows.
	if (opts.inFlight) return { action: "skip-overlap" };

	if (record.consecutiveFailures > 0) {
		const delay = backoffDelayMs(record.consecutiveFailures, opts.periodMs, opts.backoffCapMs);
		const earliestAt = record.nextFireAt + delay;
		if (now < earliestAt) return { action: "backoff", earliestAt };
	}

	const lag = now - record.nextFireAt;
	const catchUp = opts.periodMs !== undefined && lag > opts.periodMs;
	return { action: "dispatch", catchUp };
}

/**
 * The record to persist for a dispatched fire: the next slot strictly after
 * `now` (ten missed slots collapse to one future slot), `runCount` up by one,
 * `lastFiredAt` at `now`. The caller persists this before dispatching.
 */
export function advanceAfterDispatch(record: ScheduleRecord, now: number, recurrence: Recurrence): ScheduleRecord {
	return {
		...record,
		nextFireAt: recurrence.nextFire(now),
		runCount: record.runCount + 1,
		lastFiredAt: now,
	};
}

/**
 * The record for a fire skipped on overlap: the same slot advance, but the
 * budget is not spent — only `skippedOverlaps` counts the loss.
 */
export function advanceAfterSkip(record: ScheduleRecord, now: number, recurrence: Recurrence): ScheduleRecord {
	return {
		...record,
		nextFireAt: recurrence.nextFire(now),
		skippedOverlaps: record.skippedOverlaps + 1,
	};
}

/** `applyFireOutcome`'s answer: the new record, and whether to notify the human. */
export interface FireOutcome {
	record: ScheduleRecord;
	/** True on the FIRST consecutive failure only — a still-failing schedule stays quiet. */
	notify: boolean;
}

/**
 * Fold a fire's result into the record. A success clears the failure streak and
 * its error. A failure extends the streak; with no error text the previous
 * error stays visible rather than being blanked.
 */
export function applyFireOutcome(record: ScheduleRecord, ok: boolean, errorText?: string): FireOutcome {
	if (ok) {
		return {
			record: { ...record, consecutiveFailures: 0, lastError: undefined },
			notify: false,
		};
	}
	const consecutiveFailures = record.consecutiveFailures + 1;
	return {
		record: {
			...record,
			consecutiveFailures,
			lastError: errorText ?? record.lastError,
		},
		notify: consecutiveFailures === 1,
	};
}
