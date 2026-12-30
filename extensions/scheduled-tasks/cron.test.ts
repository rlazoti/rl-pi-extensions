/**
 * The cron grammar and the search, as a table.
 *
 * Every instant is built with `Date.UTC` and read through `utcCalendar`, so no
 * test depends on the runner's timezone or on the wall clock. `localCalendar`
 * is what production uses; the seam exists so these pins can be exact.
 *
 * The shapes each case exists to catch: a fire that replays inside its own
 * minute (strictness), a weekend schedule that fires on Saturday, a `7` nobody
 * maps to Sunday, a 13th-or-Friday schedule that silently narrows to AND, and a
 * February 30th that spins forever instead of returning null.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	nextMatchingMinute,
	parseCron,
	utcCalendar,
	type CronFields,
} from "./cron.ts";

/** Parse an expression that must be valid; returns its fields. */
function fields(expression: string): CronFields {
	const result = parseCron(expression);
	if (!result.ok) throw new Error(`expected "${expression}" to parse: ${result.message}`);
	return result.fields;
}

/** Next matching minute, in UTC. */
function next(expression: string, after: number): number | null {
	return nextMatchingMinute(fields(expression), after, utcCalendar);
}

/** A readable UTC instant: month is 1-based here, unlike Date.UTC. */
function utc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
	return Date.UTC(year, month - 1, day, hour, minute, second, ms);
}

// 2025-01-01 is a Wednesday. The pins below use: Jan 3 Fri, Jan 4 Sat,
// Jan 5 Sun, Jan 6 Mon; Feb 1 Sat, Feb 7 Fri, Feb 13 Thu.
const WED_JAN_1 = utc(2025, 1, 1);

describe("parse: field sets", () => {
	it("reads every and star-step forms", () => {
		assert.deepEqual([...fields("*/15 * * * *").minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
		assert.deepEqual([...fields("* * * * *").hours].length, 24);
	});

	it("reads lists, ranges and a stepped range", () => {
		assert.deepEqual([...fields("0,30 * * * *").minutes], [0, 30]);
		assert.deepEqual([...fields("0 1-5 * * *").hours], [1, 2, 3, 4, 5]);
		// 1-30/5 is 1,6,11,16,21,26 — the step starts at the range start, not 0.
		assert.deepEqual([...fields("1-30/5 * * * *").minutes], [1, 6, 11, 16, 21, 26]);
	});

	it("maps day-of-week 7 to Sunday, alone and inside lists and ranges", () => {
		assert.deepEqual([...fields("0 0 * * 7").daysOfWeek], [0]);
		assert.deepEqual([...fields("0 0 * * 0,7").daysOfWeek], [0]);
		assert.deepEqual([...fields("0 0 * * 6-7").daysOfWeek].sort((a, b) => a - b), [0, 6]);
	});

	it("keeps leading zeros as plain numbers", () => {
		const f = fields("09 08 * * *");
		assert.deepEqual([...f.minutes], [9]);
		assert.deepEqual([...f.hours], [8]);
	});

	it("records which day fields are restricted", () => {
		const both = fields("0 0 13 * 5");
		assert.equal(both.domRestricted, true);
		assert.equal(both.dowRestricted, true);
		const unrestricted = fields("0 9 * * *");
		assert.equal(unrestricted.domRestricted, false);
		assert.equal(unrestricted.dowRestricted, false);
		const domOnly = fields("0 0 1 * *");
		assert.equal(domOnly.domRestricted, true);
		assert.equal(domOnly.dowRestricted, false);
		// A star-step still counts as restricted — it is not a plain `*`.
		assert.equal(fields("0 0 */2 * *").domRestricted, true);
	});

	it("refuses bad fields and names the field in the message", () => {
		const bad: Array<[string, RegExp]> = [
			["60 * * * *", /minute/],
			["* 24 * * *", /hour/],
			["* * 0 * *", /day-of-month/],
			["* * 32 * *", /day-of-month/],
			["* * * 13 *", /month/],
			["* * * * 8", /day-of-week/],
			["-5 * * * *", /minute/],
			["MON * * * *", /minute/],
			["5-1 * * * *", /backwards/],
			["1-70 * * * *", /outside/],
			["*/0 * * * *", /step 0/],
			["5/10 * * * *", /step/],
			["*/2-4 * * * *", /step/],
			["1,,2 * * * *", /empty list item/],
			["0 9 * *", /expected 5 fields/],
			["0 9 * * * *", /expected 5 fields/],
			["", /expected 5 fields/],
		];
		for (const [expression, problem] of bad) {
			const result = parseCron(expression);
			assert.equal(result.ok, false, `"${expression}" must be refused`);
			if (!result.ok) assert.match(result.message, problem, `"${expression}" message should name the problem`);
		}
	});
});

describe("nextFire: the search", () => {
	it("is strictly after the given instant, to the minute", () => {
		// 09:00 matches `0 9 * * *`; being inside that minute is not "after" it.
		assert.equal(next("0 9 * * *", utc(2025, 1, 1, 9, 0, 0)), utc(2025, 1, 2, 9));
		assert.equal(next("0 9 * * *", utc(2025, 1, 1, 9, 0, 30)), utc(2025, 1, 2, 9));
		// The last millisecond before a slot still reaches that slot.
		assert.equal(next("0 9 * * *", utc(2025, 1, 1, 8, 59, 59, 999)), utc(2025, 1, 1, 9));
	});

	it("carries a weekday 9am schedule across the weekend", () => {
		// Friday 09:00 exactly → Monday 09:00; the weekend days match no field.
		assert.equal(next("0 9 * * 1-5", utc(2025, 1, 3, 9)), utc(2025, 1, 6, 9));
		// Midweek it just takes tomorrow.
		assert.equal(next("0 9 * * 1-5", utc(2025, 1, 1, 12)), utc(2025, 1, 2, 9));
	});

	it("steps quarter hours and rolls over the hour", () => {
		assert.equal(next("*/15 * * * *", utc(2025, 1, 1, 10, 7, 23)), utc(2025, 1, 1, 10, 15));
		assert.equal(next("*/15 * * * *", utc(2025, 1, 1, 10, 15)), utc(2025, 1, 1, 10, 30));
		assert.equal(next("*/15 * * * *", utc(2025, 1, 1, 10, 50)), utc(2025, 1, 1, 11));
	});

	it("walks a list and crosses midnight to the next day's list head", () => {
		assert.equal(next("0,30 8 * * *", utc(2025, 1, 1, 8, 0)), utc(2025, 1, 1, 8, 30));
		assert.equal(next("0,30 8 * * *", utc(2025, 1, 1, 8, 30)), utc(2025, 1, 2, 8));
	});

	it("ends a stepped range at the range end, then jumps the hour", () => {
		assert.equal(next("1-30/5 * * * *", utc(2025, 1, 1, 0, 0)), utc(2025, 1, 1, 0, 1));
		assert.equal(next("1-30/5 * * * *", utc(2025, 1, 1, 0, 25)), utc(2025, 1, 1, 0, 26));
		// 26 is the last member of 1-30/5; the next member is 1 of the next hour.
		assert.equal(next("1-30/5 * * * *", utc(2025, 1, 1, 0, 26)), utc(2025, 1, 1, 1, 1));
	});

	it("treats 7 as Sunday in the search", () => {
		// Jan 5 2025 is a Sunday; noon Sunday → next Sunday midnight.
		assert.equal(next("0 0 * * 7", utc(2025, 1, 5, 12)), utc(2025, 1, 12));
		assert.equal(next("0 0 * * 7", WED_JAN_1), utc(2025, 1, 5));
	});

	it("combines day-of-month and month", () => {
		assert.equal(next("0 0 1 1 *", utc(2025, 6, 1)), utc(2026, 1, 1));
		assert.equal(next("0 0 15 * *", utc(2025, 1, 1)), utc(2025, 1, 15));
	});

	it("applies the Vixie rule: both day fields restricted means EITHER matches", () => {
		// February 2025: the 13th is a Thursday, the Fridays are the 7th and 14th.
		// An AND reading would skip Feb 7 and hunt for a Friday the 13th elsewhere;
		// the OR reading fires on the first Friday.
		assert.equal(next("0 0 13 * 5", utc(2025, 2, 1)), utc(2025, 2, 7));
		// From Friday the 7th, the next match is the 13th (day-of-month alone).
		assert.equal(next("0 0 13 * 5", utc(2025, 2, 7)), utc(2025, 2, 13));
	});

	it("finds February 29th three years out but gives up on February 30th", () => {
		assert.equal(next("0 0 29 2 *", utc(2025, 3, 1)), utc(2028, 2, 29));
		// A minute that never exists must return null, not spin.
		assert.equal(next("0 0 30 2 *", WED_JAN_1), null);
		assert.equal(next("0 0 31 4 *", WED_JAN_1), null); // April has 30 days.
	});
});
