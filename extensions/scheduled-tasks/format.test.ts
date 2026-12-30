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
	humanizeDuration,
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
