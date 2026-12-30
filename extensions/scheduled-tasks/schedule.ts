/**
 * One expression in, one `Recurrence` out: interval shorthand or 5-field cron.
 *
 * Interval shorthand is `^(\d+)(s|m|h|d)$` — lowercase, one unit, no compound
 * forms (`1h30m` is not an interval and not cron, so it is invalid). A legal
 * interval runs from 1 second to 365 days; anything in range fires every period
 * relative to each fire (`nextFire(after) = after + periodMs`), which needs no
 * anchor and cannot drift into the past.
 *
 * Everything that is not an interval is offered to the cron parser. A 6-field
 * expression gets its own problem code (`"six-field"`) instead of a generic
 * invalid, because "you typed a seconds field" is the most common mistake and
 * the tool error should say so.
 *
 * No clocks, no fs, no Pi. `resolveSchedule` takes the calendar as a seam;
 * production uses the local timezone, tests pin UTC.
 */

import {
	localCalendar,
	nextMatchingMinute,
	parseCron,
	type CalendarReader,
} from "./cron.js";

/** What a schedule does after each fire: the next slot, or nothing more. */
export interface Recurrence {
	/** The expression as typed, kept so a record can echo its own schedule back. */
	expression: string;
	/**
	 * The first slot strictly after `after` (epoch ms), or null when the
	 * recurrence is exhausted (a cron search found nothing within its horizon).
	 */
	nextFire(after: number): number | null;
	/**
	 * The period, for interval schedules only. Cron has no fixed period; the
	 * fire rule treats a missing period as "no catch-up judgement".
	 */
	periodMs?: number;
}

/** Why an expression was refused, each with its own tool message. */
export type ResolveProblem = "invalid" | "six-field" | "interval-out-of-range";

/** Outcome of `resolveSchedule`. */
export type ResolveResult = { ok: true; recurrence: Recurrence } | { ok: false; problem: ResolveProblem };

const INTERVAL = /^(\d+)(s|m|h|d)$/;

const INTERVAL_UNIT_MS: Record<string, number> = {
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/** Shortest legal interval: one second. */
export const MIN_INTERVAL_MS = 1_000;
/** Longest legal interval: 365 days. Longer belongs in cron. */
export const MAX_INTERVAL_MS = 365 * 86_400_000;

/** Examples the tool error quotes when an interval is out of range. */
export const INTERVAL_EXAMPLES = "30m, 2h, 1d";

function intervalRecurrence(expression: string, periodMs: number): Recurrence {
	return {
		expression,
		nextFire: (after: number) => after + periodMs,
		periodMs,
	};
}

/**
 * Resolve a schedule expression. Order: interval shorthand first (it is one
 * token and unambiguous), field count next (so 6 fields report `six-field`
 * before any field text is judged), then the cron grammar (`invalid`).
 */
export function resolveSchedule(expression: string, calendar: CalendarReader = localCalendar): ResolveResult {
	const trimmed = expression.trim();
	if (trimmed === "") return { ok: false, problem: "invalid" };

	const interval = INTERVAL.exec(trimmed);
	if (interval) {
		const value = Number(interval[1]);
		const periodMs = value * INTERVAL_UNIT_MS[interval[2]!]!;
		if (!Number.isFinite(periodMs) || periodMs < MIN_INTERVAL_MS || periodMs > MAX_INTERVAL_MS) {
			return { ok: false, problem: "interval-out-of-range" };
		}
		return { ok: true, recurrence: intervalRecurrence(trimmed, periodMs) };
	}

	const fieldCount = trimmed.split(/\s+/).length;
	if (fieldCount === 6) return { ok: false, problem: "six-field" };
	if (fieldCount !== 5) return { ok: false, problem: "invalid" };

	const parsed = parseCron(trimmed);
	if (!parsed.ok) return { ok: false, problem: "invalid" };
	const fields = parsed.fields;
	const recurrence: Recurrence = {
		expression: trimmed,
		nextFire: (after: number) => nextMatchingMinute(fields, after, calendar),
	};
	return { ok: true, recurrence };
}
