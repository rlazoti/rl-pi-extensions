/**
 * Five-field cron: `minute hour day-of-month month day-of-week`.
 *
 * Supported per field: `*`, lists (`1,2`), ranges (`1-5`), and steps — a step is
 * a `*` or a range followed by a slash and a count (`*`/15, `1-30`/5). No names
 * (`MON`, `JAN`), no seconds field, no `?`/`L`/`#`. A step
 * is legal only on `*` or on a range; `5/10` is not a thing here. Ranges must
 * not wrap (`5-1` is invalid, not "5 through 1").
 *
 * Day-of-week accepts 0-7 and both 0 and 7 mean Sunday. When BOTH day-of-month
 * and day-of-week are restricted (neither is plain `*`), a day matches when
 * EITHER matches — the Vixie-cron rule, which is what makes `0 0 13 * 5` mean
 * "the 13th, and also every Friday".
 *
 * Timezone: calendar parts are read through a `CalendarReader`. Production uses
 * `localCalendar` (the machine's zone, per the design). Tests pin instants with
 * `utcCalendar` so they never depend on the runner's timezone. Around a DST
 * transition (local zone only) a slot may shift or be skipped: JS `Date` maps a
 * nonexistent local time forward and an ambiguous one to its first occurrence.
 * Tests stay clear of DST boundaries and nothing here promises more.
 *
 * No clocks, no fs, no Pi: `nextMatchingMinute` takes `after` as a number.
 */

/** One minute in milliseconds. */
export const MINUTE_MS = 60_000;
/** One hour in milliseconds. */
export const HOUR_MS = 60 * MINUTE_MS;
/** One day in milliseconds (a cron day may be 23 or 25 hours long in a DST zone; this is only the search bound). */
export const DAY_MS = 24 * HOUR_MS;

/**
 * How far `nextMatchingMinute` searches before giving up: five years, with room
 * for the two leap days any five calendar years can contain. `0 0 29 2 *` is
 * reachable; `0 0 30 2 *` never is and returns null.
 */
export const MAX_SEARCH_MS = (5 * 365 + 2) * DAY_MS;

/** The calendar position of an instant, in whatever zone a reader was built for. */
export interface DateParts {
	/** Full year, e.g. 2026. */
	year: number;
	/** 1-12. */
	month: number;
	/** 1-31. */
	day: number;
	/** 0-23. */
	hour: number;
	/** 0-59. */
	minute: number;
	/** 0-6, Sunday is 0. */
	dayOfWeek: number;
}

/** The local-calendar view cron searches through. */
export interface CalendarReader {
	/** Calendar parts of an instant. */
	parts(ms: number): DateParts;
	/**
	 * The instant of a local calendar time, minutes exact. Out-of-range
	 * components roll over (month 13 is next January), which the search uses to
	 * step across month ends.
	 */
	toEpoch(parts: Pick<DateParts, "year" | "month" | "day" | "hour" | "minute">): number;
}

/** The machine's local timezone — what a schedule typed by a human means. */
export const localCalendar: CalendarReader = {
	parts(ms) {
		const d = new Date(ms);
		return {
			year: d.getFullYear(),
			month: d.getMonth() + 1,
			day: d.getDate(),
			hour: d.getHours(),
			minute: d.getMinutes(),
			dayOfWeek: d.getDay(),
		};
	},
	toEpoch({ year, month, day, hour, minute }) {
		return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
	},
};

/** UTC — the pin tests use so results never depend on the runner's zone. */
export const utcCalendar: CalendarReader = {
	parts(ms) {
		const d = new Date(ms);
		return {
			year: d.getUTCFullYear(),
			month: d.getUTCMonth() + 1,
			day: d.getUTCDate(),
			hour: d.getUTCHours(),
			minute: d.getUTCMinutes(),
			dayOfWeek: d.getUTCDay(),
		};
	},
	toEpoch({ year, month, day, hour, minute }) {
		return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
	},
};

/** A parsed field as a member set. Day-of-week values are normalised to 0-6. */
export interface CronFields {
	/** 0-59. */
	minutes: Set<number>;
	/** 0-23. */
	hours: Set<number>;
	/** 1-31. */
	daysOfMonth: Set<number>;
	/** 1-12. */
	months: Set<number>;
	/** 0-6, Sunday is 0 (a typed 7 lands here). */
	daysOfWeek: Set<number>;
	/** True when the day-of-month token was not plain `*`. */
	domRestricted: boolean;
	/** True when the day-of-week token was not plain `*`. */
	dowRestricted: boolean;
}

/** Outcome of `parseCron`. `message` names the offending field for the tool error. */
export type CronParseResult = { ok: true; fields: CronFields } | { ok: false; message: string };

interface FieldSpec {
	/** Field name for error messages. */
	name: string;
	min: number;
	/** Highest legal value. Day-of-week is 7 so `7` parses; membership stores 0. */
	max: number;
}

const FIELD_SPECS: readonly FieldSpec[] = [
	{ name: "minute", min: 0, max: 59 },
	{ name: "hour", min: 0, max: 23 },
	{ name: "day-of-month", min: 1, max: 31 },
	{ name: "month", min: 1, max: 12 },
	{ name: "day-of-week", min: 0, max: 7 },
];

const UNSIGNED_INT = /^\d+$/;

/** Parse one field token into its member set, or a message naming the field. */
function parseField(token: string, spec: FieldSpec): Set<number> | string {
	const members = new Set<number>();
	for (const item of token.split(",")) {
		if (item === "") return `${spec.name}: empty list item in "${token}"`;
		let body = item;
		let step = 1;
		const slash = item.indexOf("/");
		if (slash !== -1) {
			body = item.slice(0, slash);
			const stepText = item.slice(slash + 1);
			if (!UNSIGNED_INT.test(stepText)) return `${spec.name}: step "${stepText}" is not a positive integer`;
			step = Number(stepText);
			if (step < 1) return `${spec.name}: step 0 matches nothing`;
		}

		let from: number;
		let to: number;
		if (body === "*") {
			// `*` spans the field; `*/n` takes every n-th value from its minimum.
			from = spec.min;
			to = spec.max;
		} else if (body.includes("-")) {
			const dash = body.indexOf("-");
			const fromText = body.slice(0, dash);
			const toText = body.slice(dash + 1);
			if (!UNSIGNED_INT.test(fromText) || !UNSIGNED_INT.test(toText)) {
				return `${spec.name}: range "${body}" needs plain numbers`;
			}
			from = Number(fromText);
			to = Number(toText);
			if (from < spec.min || to > spec.max) {
				return `${spec.name}: range "${body}" is outside ${spec.min}-${spec.max}`;
			}
			if (from > to) return `${spec.name}: range "${body}" counts backwards`;
		} else {
			if (slash !== -1) {
				return `${spec.name}: "${item}" — a step needs "*" or a range, as */${step} or a-b/${step}`;
			}
			if (!UNSIGNED_INT.test(body)) return `${spec.name}: "${body}" is not a number`;
			from = Number(body);
			to = from;
			if (from < spec.min || from > spec.max) {
				return `${spec.name}: ${from} is outside ${spec.min}-${spec.max}`;
			}
		}

		for (let v = from; v <= to; v += step) {
			// Day-of-week 7 is Sunday, the same day as 0.
			members.add(spec.name === "day-of-week" && v === 7 ? 0 : v);
		}
	}
	return members;
}

/**
 * Parse a 5-field cron expression. Does not check the field count — that is
 * `resolveSchedule`'s job, so a 6-field input can be reported as its own
 * problem before any field text is judged.
 */
export function parseCron(expression: string): CronParseResult {
	const tokens = expression.trim().split(/\s+/);
	if (tokens.length !== 5 || tokens[0] === "") {
		return { ok: false, message: `expected 5 fields, got "${expression}"` };
	}
	const parsed: Set<number>[] = [];
	for (let i = 0; i < 5; i++) {
		const result = parseField(tokens[i]!, FIELD_SPECS[i]!);
		if (typeof result === "string") return { ok: false, message: result };
		parsed.push(result);
	}
	return {
		ok: true,
		fields: {
			minutes: parsed[0]!,
			hours: parsed[1]!,
			daysOfMonth: parsed[2]!,
			months: parsed[3]!,
			daysOfWeek: parsed[4]!,
			domRestricted: tokens[2] !== "*",
			dowRestricted: tokens[4] !== "*",
		},
	};
}

/** Whether the calendar day matches, applying the Vixie OR rule when both day fields are restricted. */
function dayMatches(fields: CronFields, p: DateParts): boolean {
	const domOk = fields.daysOfMonth.has(p.day);
	const dowOk = fields.daysOfWeek.has(p.dayOfWeek);
	if (fields.domRestricted && fields.dowRestricted) return domOk || dowOk;
	return domOk && dowOk;
}

/**
 * The first minute that matches, strictly after `after` (an instant is floored
 * to its minute first, so a match inside `after`'s own minute does not count).
 * Returns null when no minute matches within `MAX_SEARCH_MS`.
 */
export function nextMatchingMinute(fields: CronFields, after: number, calendar: CalendarReader): number | null {
	const horizon = after + MAX_SEARCH_MS;
	// Candidate minutes start at the first whole minute strictly after `after`.
	let t = Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
	// Days never move backwards even when a DST fold makes a calendar step land
	// earlier, so the loop terminates; the bound only guards a hostile `after`.
	const stepCap = Math.ceil(MAX_SEARCH_MS / MINUTE_MS) + 2;
	for (let steps = 0; t <= horizon && steps < stepCap; steps++) {
		const p = calendar.parts(t);
		if (!fields.months.has(p.month)) {
			t = later(t, calendar.toEpoch({ ...p, day: p.day + 1, hour: 0, minute: 0 }));
			continue;
		}
		if (!dayMatches(fields, p)) {
			t = later(t, calendar.toEpoch({ ...p, day: p.day + 1, hour: 0, minute: 0 }));
			continue;
		}
		if (!fields.hours.has(p.hour)) {
			t = later(t, calendar.toEpoch({ ...p, hour: p.hour + 1, minute: 0 }));
			continue;
		}
		if (fields.minutes.has(p.minute)) return t;
		t += MINUTE_MS;
	}
	return null;
}

/** Keep the search monotonic even when a DST mapping lands earlier. */
function later(t: number, candidate: number): number {
	return candidate > t ? candidate : t + MINUTE_MS;
}
