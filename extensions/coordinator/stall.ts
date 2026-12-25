/**
 * Pure stall rule (lane stall-tag, T5).
 *
 * A child is *stalled* when its pane is alive but its recorded activity has
 * been quiet for longer than `stallAfterMs`. The tag is advisory: it decorates
 * the children table and the status line and logs one event per stall episode.
 * It never changes a child's status and never triggers an action.
 *
 * The rule is pure so the table can be tested without a filesystem. The caller
 * collects the activity candidates — the child record's `updatedAt`, the
 * session-file mtime when statable, and the newest coordinator-log entry ts
 * for that child — and passes their maximum as `lastActivityMs`. The threshold
 * default is derived in `docs/cadence-measurement.md`.
 */

/** Log event emitted once when a child newly enters the stalled state. */
export const STALL_FLAG_EVENT = "child_stall_flagged";

export type StallVerdict = "stalled" | "active";

/**
 * The newest of the activity candidates. Null, undefined, and NaN entries are
 * dropped (a failed stat, an unparseable timestamp). Nothing left means null:
 * the child has no observable activity point at all.
 */
export function maxActivityMs(candidates: readonly (number | null | undefined)[]): number | null {
	let best: number | null = null;
	for (const c of candidates) {
		if (typeof c !== "number" || Number.isNaN(c)) continue;
		if (best === null || c > best) best = c;
	}
	return best;
}

/**
 * One verdict per cycle: has the silence outlasted the threshold?
 *
 * - Exactly at the threshold is `active`: stalled requires *strictly* more
 *   silence than `thresholdMs`. The boundary is pinned so a child is never
 *   tagged on the threshold's own minute.
 * - `lastActivityMs === null` is `active`. A child with zero candidates (no
 *   parseable record time, no statable session file, no log entry) has nothing
 *   to compare against, and an advisory tag must not fire on absent evidence —
 *   the same reading discipline that keeps a failed liveness probe from
 *   becoming a verdict.
 * - `thresholdMs <= 0` answers `active` as a guard. Callers must not evaluate
 *   at 0 at all: 0 disables the check (no stats, no tags, no log events).
 */
export function decideStall(input: {
	nowMs: number;
	lastActivityMs: number | null;
	thresholdMs: number;
}): StallVerdict {
	const { nowMs, lastActivityMs, thresholdMs } = input;
	if (thresholdMs <= 0) return "active";
	if (lastActivityMs === null) return "active";
	return nowMs - lastActivityMs > thresholdMs ? "stalled" : "active";
}

/**
 * Episode edge: is this stall a *new* episode that deserves a flag?
 *
 * `true` when the child was never flagged, or when its newest activity is
 * after the last flag — activity resumed, then the silence outlasted the
 * threshold again. `false` while the child stays stalled with no new activity
 * since the flag: the episode is already recorded, and a per-tick repeat would
 * turn one stall into a log spam.
 */
export function isNewStallEpisode(input: {
	lastActivityMs: number | null;
	stallFlaggedAtMs: number | null;
}): boolean {
	if (input.stallFlaggedAtMs === null) return true;
	if (input.lastActivityMs === null) return false;
	return input.lastActivityMs > input.stallFlaggedAtMs;
}

/**
 * The display question: does this child currently earn the ` stalled` tag?
 *
 * Stalled state alone is not enough — the flag must exist, because the flag
 * is what recorded the live-pane check. And when activity is newer than the
 * flag, the old episode is over: the tag stays off until the next cycle
 * records the new episode. `stallFlaggedAtMs >= lastActivityMs` is exactly
 * the complement of the episode edge.
 */
export function isStallTagged(input: {
	nowMs: number;
	lastActivityMs: number | null;
	thresholdMs: number;
	stallFlaggedAtMs: number | null;
}): boolean {
	const { lastActivityMs } = input;
	if (lastActivityMs === null) return false;
	if (decideStall(input) !== "stalled") return false;
	if (input.stallFlaggedAtMs === null) return false;
	return lastActivityMs <= input.stallFlaggedAtMs;
}
