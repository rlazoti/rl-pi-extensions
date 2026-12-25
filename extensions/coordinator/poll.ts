/**
 * poll.ts — the coordinator poll's jittered reschedule rule, pure.
 *
 * The poll tick used to run on a fixed `setInterval`. Fixed timers fire in
 * lockstep with every other fixed timer, so the coordinator's probe traffic
 * lined up with its own other timers and with coordinators started at the
 * same moment. The scheduler now reschedules itself with `setTimeout`, and
 * this module holds the delay arithmetic as a pure function so the band and
 * the floor are testable without fake timers.
 */

/** No poll cycle is ever scheduled sooner than this after the previous one (ms). */
export const POLL_MIN_DELAY_MS = 250;

/**
 * A delay jittered by `jitterRatio` around `baseMs`:
 *
 *   baseMs * (1 + (rng() * 2 - 1) * jitterRatio)
 *
 * `rng` returns values in [0, 1], so the delay lives in the closed band
 * [base·(1−ratio), base·(1+ratio)]; `rng() = 0.5` yields exactly `baseMs`.
 * The result is clamped to a floor of `POLL_MIN_DELAY_MS` (250 ms), so a
 * tiny base stays schedulable. With base 2000 and the default ratio 0.25
 * the band is [1500, 2500] ms.
 */
export function jitteredInterval(
  baseMs: number,
  rng: () => number,
  jitterRatio = 0.25,
): number {
  const raw = baseMs * (1 + (rng() * 2 - 1) * jitterRatio);
  return Math.max(POLL_MIN_DELAY_MS, raw);
}
