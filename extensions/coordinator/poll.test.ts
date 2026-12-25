import assert from "node:assert/strict";
import { test } from "node:test";
import { jitteredInterval, POLL_MIN_DELAY_MS } from "./poll.ts";

// Handoff criterion 1 — the pure-function table over jitteredInterval.
// rng() = 0.5 must yield exactly the base; the band for base 2000 and the
// default ratio 0.25 is the closed [1500, 2500] (rng returns [0, 1]); a tiny
// base clamps to the 250 floor.

test("rng 0.5 yields exactly the base interval", () => {
	assert.equal(jitteredInterval(2000, () => 0.5), 2000);
});

test("rng 0 yields the low edge of the band", () => {
	assert.equal(jitteredInterval(2000, () => 0), 1500);
});

test("rng 1 yields the high edge of the band", () => {
	assert.equal(jitteredInterval(2000, () => 1), 2500);
});

test("a mid-band rng drifts strictly between the edges", () => {
	const d = jitteredInterval(2000, () => 0.9);
	assert.ok(d > 1500 && d < 2500, `expected strictly inside (1500, 2500), got ${d}`);
	assert.equal(d, 2000 * (1 + (0.9 * 2 - 1) * 0.25));
});

test("a tiny base clamps to the 250 ms floor", () => {
	assert.equal(jitteredInterval(10, () => 0), POLL_MIN_DELAY_MS);
	assert.equal(jitteredInterval(10, () => 0.5), 250);
	assert.equal(jitteredInterval(0, () => 0.5), 250);
	assert.ok(jitteredInterval(1000, () => 0, 0.9) >= POLL_MIN_DELAY_MS);
});

test("a fixed 50-value rng sequence stays inside [1500, 2500]", () => {
	// Deterministic sequence (no clock, no Math.random): every value must land
	// in the band, and the set must be varied — a fixed interval would pass
	// the band check but not the variance line below.
	const values: number[] = [];
	for (let i = 0; i < 50; i++) {
		const rng = (i % 50) / 50; // 0.00, 0.02, …, 0.98
		const d = jitteredInterval(2000, () => rng);
		assert.ok(d >= 1500 && d <= 2500, `rng ${rng} produced ${d}, outside [1500, 2500]`);
		values.push(d);
	}
	assert.ok(new Set(values).size > 10, "delays must vary across the sequence");
});

test("the formula is baseMs * (1 + (rng * 2 - 1) * ratio) for any ratio", () => {
	assert.equal(jitteredInterval(1000, () => 0.25, 0.1), 1000 * (1 + (0.25 * 2 - 1) * 0.1));
	assert.equal(jitteredInterval(1000, () => 0.75, 0.1), 1000 * (1 + (0.75 * 2 - 1) * 0.1));
});
