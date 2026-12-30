/**
 * The text of a scheduled task, pinned at every boundary.
 *
 * Wave 3 renders from these functions, so the strings here are API: the
 * "now" window, the one-unit floor, the double-space field order, and the
 * tails that only appear while a counter is non-zero.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	NOW_THRESHOLD_MS,
	formatNextFire,
	formatRelativeTime,
	formatRunBudget,
	formatWidgetRow,
	humanizeDuration,
	oneDisplayLine,
	summarizeRecord,
	wakeHeaderLine,
} from "./format.ts";
import { DEFAULT_MAX_RUNS, type ScheduleRecord } from "./types.ts";

const NOW = 1_700_000_000_000;

function record(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
	return {
		id: "nightly-ci",
		kind: "command",
		schedule: "0 9 * * 1-5",
		status: "active",
		createdAt: new Date(NOW - 86_400_000).toISOString(),
		sessionId: "session-1",
		cwd: "/work",
		nextFireAt: NOW + 3_600_000,
		runCount: 2,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		...overrides,
	};
}

describe("humanizeDuration", () => {
	it("floors to one unit", () => {
		assert.equal(humanizeDuration(999), "0s");
		assert.equal(humanizeDuration(45_000), "45s");
		assert.equal(humanizeDuration(119_999), "1m");
		assert.equal(humanizeDuration(90 * 60_000), "1h");
		assert.equal(humanizeDuration(25 * 3_600_000), "1d");
	});

	it("reads a negative duration by magnitude — the caller picks the word", () => {
		assert.equal(humanizeDuration(-7_000), "7s");
	});
});

describe("formatRelativeTime", () => {
	it("reads the now-window from both sides", () => {
		assert.equal(NOW_THRESHOLD_MS, 1_000);
		assert.equal(formatRelativeTime(NOW, NOW), "now");
		assert.equal(formatRelativeTime(NOW + 999, NOW), "now");
		assert.equal(formatRelativeTime(NOW - 999, NOW), "now");
	});

	it("puts the direction word on the reading side", () => {
		assert.equal(formatRelativeTime(NOW + 1_000, NOW), "in 1s");
		assert.equal(formatRelativeTime(NOW - 1_000, NOW), "1s ago");
		assert.equal(formatRelativeTime(NOW + 3 * 3_600_000, NOW), "in 3h");
	});
});

describe("formatNextFire", () => {
	it("a stopped state outranks its slot: paused still shows the word, not a time", () => {
		assert.equal(formatNextFire(record({ status: "paused" }), NOW), "paused");
		assert.equal(formatNextFire(record({ status: "completed", nextFireAt: NOW + 60_000 }), NOW), "done");
	});

	it("an exhausted live slot reads as spent, not as a time", () => {
		assert.equal(formatNextFire(record({ nextFireAt: null }), NOW), "no slot");
		assert.equal(formatNextFire(record({ nextFireAt: NOW + 120_000 }), NOW), "in 2m");
	});
});

describe("formatRunBudget", () => {
	it("names the default budget when the record carries none", () => {
		assert.equal(formatRunBudget(record({ maxRuns: undefined })), `2/${DEFAULT_MAX_RUNS}`);
		assert.equal(formatRunBudget(record({ maxRuns: 5 })), "2/5");
	});
});

describe("summarizeRecord", () => {
	it("joins the fixed fields with double spaces", () => {
		assert.equal(summarizeRecord(record(), NOW), "nightly-ci  active  command  0 9 * * 1-5  next: in 1h  runs 2/200");
	});

	it("adds the tails only while a counter says something", () => {
		const quiet = summarizeRecord(record({ skippedOverlaps: 0, consecutiveFailures: 0 }), NOW);
		assert.ok(!quiet.includes("skipped"));
		assert.ok(!quiet.includes("failing"));
		const noisy = summarizeRecord(record({ skippedOverlaps: 3, consecutiveFailures: 2 }), NOW);
		assert.match(noisy, /\+3 skipped/);
		assert.match(noisy, /2 failing/);
	});

	it("keeps error text off the row — it belongs on a detail row", () => {
		const line = summarizeRecord(record({ lastError: "traceback: everything broke" }), NOW);
		assert.ok(!line.includes("traceback"));
	});
});

describe("wakeHeaderLine", () => {
	it("names the id and the expression exactly as typed", () => {
		assert.equal(wakeHeaderLine(record({ id: "ci-sweep", schedule: "30m" })), "[scheduled-task ci-sweep] 30m");
	});
});

describe("oneDisplayLine", () => {
	it("passes plain text through", () => {
		assert.equal(oneDisplayLine("standup 0 9 * * 1-5"), "standup 0 9 * * 1-5");
	});

	it("folds a multi-line paste into one terminal row", () => {
		const pasted = Array.from({ length: 480 }, (_unused, index) => `line ${index}`).join("\n");
		const line = oneDisplayLine(pasted);
		assert.equal(line.includes("\n"), false);
		assert.match(line, /^line 0 line 1 /);
	});

	it("strips tabs and carriage returns as spaces, escape sequences as nothing", () => {
		const line = oneDisplayLine("a\tb\rc\u001b[31md\u0007\u0000e");
		assert.equal(
			line,
			"a b cd e",
			"a CSI sequence painted no glyph, so it leaves no gap; control characters separated words, so they do",
		);
	});

	it("collapses runs and trims the ends", () => {
		assert.equal(oneDisplayLine("  a \n\n  b  "), "a b");
	});

	it("maps an all-control string to empty, not to invisible whitespace", () => {
		assert.equal(oneDisplayLine("\n\t\u0000"), "");
	});
});

describe("formatWidgetRow", () => {
	it("is null for an empty store — no row before there is something to count down to", () => {
		assert.equal(formatWidgetRow([], NOW), null);
	});

	it("is null when no ACTIVE record has a slot", () => {
		assert.equal(formatWidgetRow([record({ status: "paused" }), record({ id: "done", status: "completed" })], NOW), null);
		assert.equal(formatWidgetRow([record({ nextFireAt: null })], NOW), null, "an exhausted recurrence is not a countdown");
	});

	it("shows the earliest slot among the active records", () => {
		const row = formatWidgetRow(
			[record({ id: "late", nextFireAt: NOW + 7_200_000 }), record({ id: "soon", nextFireAt: NOW + 720_000 })],
			NOW,
		);
		assert.equal(row?.text, "⏰ soon in 12m");
		assert.equal(row?.failing, false);
	});

	it("reads an overdue slot as waiting, not as negative time", () => {
		const row = formatWidgetRow([record({ id: "held", nextFireAt: NOW - 1_800_000 })], NOW);
		assert.equal(row?.text, "⏰ held 30m ago");
	});

	it("marks the streak only when the SHOWN record is the failing one", () => {
		const shown = formatWidgetRow([record({ id: "bad", nextFireAt: NOW + 600_000, consecutiveFailures: 2 })], NOW);
		assert.equal(shown?.text, "⏰ bad in 10m · 2 failing");
		assert.equal(shown?.failing, true, "the widget paints this row in the alert colour");

		const quietShown = formatWidgetRow(
			[record({ id: "next", nextFireAt: NOW + 600_000 }), record({ id: "bad", nextFireAt: NOW + 6_000_000, consecutiveFailures: 2 })],
			NOW,
		);
		assert.equal(quietShown?.text, "⏰ next in 10m", "the row shows the next fire; the panel shows everything");
		assert.equal(quietShown?.failing, false);
	});

	it("sanitises a hostile id — one element of render() is one terminal row", () => {
		const row = formatWidgetRow([record({ id: "evil\n\u001b[31mid", nextFireAt: NOW + 60_000 })], NOW);
		assert.equal(row?.text, "⏰ evil id in 1m");
	});

	it("ignores records from the other statuses when picking the slot", () => {
		const row = formatWidgetRow(
			[
				record({ id: "paused-soon", status: "paused", nextFireAt: NOW + 60_000 }),
				record({ id: "live-later", nextFireAt: NOW + 3_600_000 }),
			],
			NOW,
		);
		assert.equal(row?.text, "⏰ live-later in 1h", "a paused slot will not fire; it is not the next fire");
	});
});
