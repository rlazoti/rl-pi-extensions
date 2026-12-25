import assert from "node:assert/strict";
import test from "node:test";
import {
	STALL_FLAG_EVENT,
	decideStall,
	isNewStallEpisode,
	isStallTagged,
	maxActivityMs,
} from "./stall.ts";

// Pure-rule table (lane stall-tag, T5). Timestamps are plain ms numbers;
// nothing here touches a filesystem — the call-site wiring is tested in
// implementation.test.ts.

/** The derived default from docs/cadence-measurement.md, used across this table. */
const THRESHOLD = 840_000;
const T0 = 1_700_000_000_000;

test("decideStall: boundary at exactly the threshold is active, one ms over is stalled", () => {
	assert.equal(decideStall({ nowMs: T0 + THRESHOLD - 1, lastActivityMs: T0, thresholdMs: THRESHOLD }), "active");
	// Pinned: silence == threshold stays active; stalled needs strictly more.
	assert.equal(decideStall({ nowMs: T0 + THRESHOLD, lastActivityMs: T0, thresholdMs: THRESHOLD }), "active");
	assert.equal(decideStall({ nowMs: T0 + THRESHOLD + 1, lastActivityMs: T0, thresholdMs: THRESHOLD }), "stalled");
	assert.equal(decideStall({ nowMs: T0 + 10 * THRESHOLD, lastActivityMs: T0, thresholdMs: THRESHOLD }), "stalled");
});

test("decideStall: a future activity stamp or fresh activity is active", () => {
	assert.equal(decideStall({ nowMs: T0, lastActivityMs: T0, thresholdMs: THRESHOLD }), "active");
	// Clock skew (mtime ahead of now): silence is negative, never a stall.
	assert.equal(decideStall({ nowMs: T0, lastActivityMs: T0 + 5_000, thresholdMs: THRESHOLD }), "active");
});

test("decideStall: zero candidates (null) is active — nothing to compare against", () => {
	// Pinned choice: a child with no parseable updatedAt, no statable session
	// file, and no log entry is NOT stalled. Absent evidence never tags.
	assert.equal(decideStall({ nowMs: T0 + 100 * THRESHOLD, lastActivityMs: null, thresholdMs: THRESHOLD }), "active");
});

test("decideStall: thresholdMs <= 0 answers active as a guard (the call site must not evaluate at 0)", () => {
	assert.equal(decideStall({ nowMs: T0 + THRESHOLD, lastActivityMs: T0, thresholdMs: 0 }), "active");
	assert.equal(decideStall({ nowMs: T0 + THRESHOLD, lastActivityMs: T0, thresholdMs: -1 }), "active");
});

test("maxActivityMs: max of candidates, dropping null/undefined/NaN; empty means null", () => {
	assert.equal(maxActivityMs([5, 9, 7]), 9);
	assert.equal(maxActivityMs([5, null, undefined, Number.NaN, 3]), 5);
	assert.equal(maxActivityMs([Number.NaN]), null);
	assert.equal(maxActivityMs([]), null);
	assert.equal(maxActivityMs([null, undefined]), null);
	assert.equal(maxActivityMs([-1, 0]), 0);
});

test("isNewStallEpisode: first stall flags; no new activity does not; newer activity re-arms", () => {
	// Never flagged: the first stall is an episode.
	assert.equal(isNewStallEpisode({ lastActivityMs: T0, stallFlaggedAtMs: null }), true);
	// Still stalled, nothing newer than the flag: same episode, do not re-log.
	assert.equal(isNewStallEpisode({ lastActivityMs: T0, stallFlaggedAtMs: T0 + 60_000 }), false);
	assert.equal(isNewStallEpisode({ lastActivityMs: T0, stallFlaggedAtMs: T0 }), false);
	// Activity resumed after the flag, then stalled again: new episode.
	assert.equal(isNewStallEpisode({ lastActivityMs: T0 + 120_000, stallFlaggedAtMs: T0 + 60_000 }), true);
	// Already flagged but no evidence at all: never claim a new episode.
	assert.equal(isNewStallEpisode({ lastActivityMs: null, stallFlaggedAtMs: T0 }), false);
	// Unflagged with no evidence: the rule would flag, but decideStall(null)
	// is active, so the caller never reaches this. Guard value only.
	assert.equal(isNewStallEpisode({ lastActivityMs: null, stallFlaggedAtMs: null }), true);
});

test("isStallTagged: needs stalled state AND a flag not older than the newest activity", () => {
	// Stalled, flagged during this episode, no newer activity: show the tag.
	assert.equal(
		isStallTagged({ nowMs: T0 + THRESHOLD + 1, lastActivityMs: T0, thresholdMs: THRESHOLD, stallFlaggedAtMs: T0 + 1_000 }),
		true,
	);
	// Stalled but never flagged (flag comes from the next cycle's write): no tag yet.
	assert.equal(
		isStallTagged({ nowMs: T0 + THRESHOLD + 1, lastActivityMs: T0, thresholdMs: THRESHOLD, stallFlaggedAtMs: null }),
		false,
	);
	// Activity resumed and outlasted the threshold again while the flag still
	// points at the OLD episode: untag until the cycle records the new flag.
	assert.equal(
		isStallTagged({ nowMs: T0 + 3 * THRESHOLD, lastActivityMs: T0 + 2 * THRESHOLD, thresholdMs: THRESHOLD, stallFlaggedAtMs: T0 + 1_000 }),
		false,
	);
	// Not stalled: no tag, flag or not.
	assert.equal(
		isStallTagged({ nowMs: T0 + 10, lastActivityMs: T0, thresholdMs: THRESHOLD, stallFlaggedAtMs: T0 + 1_000 }),
		false,
	);
	// Disabled threshold: no tag.
	assert.equal(
		isStallTagged({ nowMs: T0 + THRESHOLD + 1, lastActivityMs: T0, thresholdMs: 0, stallFlaggedAtMs: T0 + 1_000 }),
		false,
	);
	// No evidence: no tag.
	assert.equal(
		isStallTagged({ nowMs: T0 + THRESHOLD + 1, lastActivityMs: null, thresholdMs: THRESHOLD, stallFlaggedAtMs: T0 + 1_000 }),
		false,
	);
});

test("the stall flag event name is the exact log vocabulary", () => {
	assert.equal(STALL_FLAG_EVENT, "child_stall_flagged");
});
