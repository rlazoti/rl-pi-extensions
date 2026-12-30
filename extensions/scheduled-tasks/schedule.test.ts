/**
 * `resolveSchedule`, as a table: what parses, what each refusal means, and what
 * a resolved recurrence actually produces.
 *
 * Each problem code exists because the tool answer differs: `six-field` says
 * "seconds are not a field here", `interval-out-of-range` says "the unit is
 * fine, the number is not", and `invalid` covers everything else. A test pins
 * which code a shape gets so an error message cannot rot into "invalid" for all.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	resolveSchedule,
	MIN_INTERVAL_MS,
	MAX_INTERVAL_MS,
	type Recurrence,
	type ResolveProblem,
} from "./schedule.ts";
import { utcCalendar } from "./cron.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Resolve an expression that must be valid. */
function recurrence(expression: string): Recurrence {
	const result = resolveSchedule(expression, utcCalendar);
	if (!result.ok) throw new Error(`expected "${expression}" to resolve, got: ${result.problem}`);
	return result.recurrence;
}

function problem(expression: string): ResolveProblem {
	const result = resolveSchedule(expression, utcCalendar);
	if (result.ok) throw new Error(`expected "${expression}" to be refused`);
	return result.problem;
}

function utc(year: number, month: number, day: number, hour = 0, minute = 0): number {
	return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
}

describe("interval shorthand", () => {
	it("accepts single lowercase units across the whole legal band", () => {
		const cases: Array<[string, number]> = [
			["1s", 1_000],
			["45s", 45_000],
			["10m", 10 * MINUTE_MS],
			["1h", HOUR_MS],
			["2d", 2 * DAY_MS],
			["365d", MAX_INTERVAL_MS],
			["05m", 5 * MINUTE_MS], // a leading zero is still a number
		];
		for (const [expression, periodMs] of cases) {
			const r = recurrence(expression);
			assert.equal(r.periodMs, periodMs, `"${expression}" period`);
			assert.equal(r.expression, expression, `"${expression}" echoes back`);
		}
	});

	it("fires one period after whatever instant it is asked about", () => {
		const hourly = recurrence("1h");
		assert.equal(hourly.nextFire(0), HOUR_MS);
		// Off-minute instants are kept honest: relative period, no wall-clock grid.
		assert.equal(hourly.nextFire(12_345), 12_345 + HOUR_MS);
	});

	it("draws the range edges at 1s and 365d", () => {
		assert.equal(MIN_INTERVAL_MS, 1_000);
		assert.equal(MAX_INTERVAL_MS, 365 * DAY_MS);
		assert.equal(problem("0s"), "interval-out-of-range");
		assert.equal(problem("0m"), "interval-out-of-range", "0 matches the shape but is below the floor");
		assert.equal(problem("366d"), "interval-out-of-range");
		assert.equal(problem("99999999999999999999d"), "interval-out-of-range", "absurd digits are a range miss");
	});

	it("refuses anything that is not a single unit as invalid, not as a range miss", () => {
		// These are shape failures: they fall through to cron and fail the field count.
		for (const expression of ["999ms", "1h30m", "1M", "1 S", "s", "5", "-5m", "1.5h", "1 h", "1w"]) {
			assert.equal(problem(expression), "invalid", `"${expression}"`);
		}
	});
});

describe("cron path", () => {
	it("resolves five fields and keeps the trimmed expression", () => {
		const r = recurrence("  */5 * * * *  ");
		assert.equal(r.expression, "*/5 * * * *");
		assert.equal(r.periodMs, undefined, "cron has no fixed period");
	});

	it("searches cron through the injected calendar", () => {
		// Same weekend pin as the cron table, proving resolveSchedule wired the seam.
		const weekday9 = recurrence("0 9 * * 1-5");
		assert.equal(weekday9.nextFire(utc(2025, 1, 3, 9)), utc(2025, 1, 6, 9));
	});

	it("gives a six-field expression its own problem code", () => {
		assert.equal(problem("0 0 9 * * 1-5"), "six-field");
		assert.equal(problem("*/5 * * * * *"), "six-field");
		// Counted before the fields are judged, so even nonsense with six tokens is six-field.
		assert.equal(problem("a b c d e f"), "six-field");
	});

	it("reports a bad cron field as invalid, not as an interval miss", () => {
		assert.equal(problem("* * * 32 *"), "invalid");
		assert.equal(problem("60 * * * *"), "invalid");
		assert.equal(problem("0 9 * * 1-5 extra here"), "invalid", "seven fields is not six-field");
		assert.equal(problem(""), "invalid");
		assert.equal(problem("   "), "invalid");
	});
});
