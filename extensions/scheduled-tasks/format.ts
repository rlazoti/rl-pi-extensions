/**
 * The pure text of a scheduled task: relative times and one-line summaries.
 *
 * Wave 3's panel and widget render from here, so every export is API and is
 * documented as such. Nothing imports Pi or the filesystem; `now` is always a
 * parameter, which is what lets the tests pin every boundary instant.
 */

import { DEFAULT_MAX_RUNS, type ScheduleRecord } from "./types.js";

/** Largest unit shown for a duration: days. */
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Below this magnitude a time reads "now" rather than "0s" / "in 0s". */
export const NOW_THRESHOLD_MS = 1_000;

/**
 * A duration as one unit, floored: `45s`, `2m`, `3h`, `10d`.
 *
 * One unit only — `2d 4h` invites a second column the panel has no room for.
 * A negative duration reads by its magnitude; callers pick the direction word.
 */
export function humanizeDuration(ms: number): string {
	const magnitude = Math.abs(Math.trunc(ms));
	if (magnitude >= DAY_MS) return `${Math.floor(magnitude / DAY_MS)}d`;
	if (magnitude >= HOUR_MS) return `${Math.floor(magnitude / HOUR_MS)}h`;
	if (magnitude >= MINUTE_MS) return `${Math.floor(magnitude / MINUTE_MS)}m`;
	return `${Math.floor(magnitude / 1_000)}s`;
}

/**
 * When an instant is, from `now`, in reading order: `in 3h` for the future,
 * `2m ago` for the past, `now` within {@link NOW_THRESHOLD_MS}.
 *
 * @param epochMs the instant to describe.
 * @param nowMs the reader's "now" (epoch ms) — always passed by the caller.
 */
export function formatRelativeTime(epochMs: number, nowMs: number): string {
	const delta = epochMs - nowMs;
	if (Math.abs(delta) < NOW_THRESHOLD_MS) return "now";
	return delta > 0 ? `in ${humanizeDuration(delta)}` : `${humanizeDuration(delta)} ago`;
}

/**
 * The `next fire` column for a record: a relative time for a live slot,
 * `no slot` for an exhausted one (null `nextFireAt`), and `paused` or
 * `done` for the stopped states, whose slot — if any — will not fire.
 */
export function formatNextFire(record: ScheduleRecord, nowMs: number): string {
	if (record.status === "paused") return "paused";
	if (record.status === "completed") return "done";
	if (record.nextFireAt === null) return "no slot";
	return formatRelativeTime(record.nextFireAt, nowMs);
}

/** The run budget as shown: `3/200`, or `3/5`. */
export function formatRunBudget(record: ScheduleRecord): string {
	return `${record.runCount}/${record.maxRuns ?? DEFAULT_MAX_RUNS}`;
}

/**
 * One line for one record, in a fixed field order the panel and the tool
 * results share: `id  status  kind  schedule  next: …  runs n/max`, with a
 * `+n skipped` tail when overlaps were skipped and a `n failing` tail while a
 * failure streak holds. Error text is deliberately absent — it belongs on a
 * detail row, not a list row.
 */
export function summarizeRecord(record: ScheduleRecord, nowMs: number): string {
	const parts = [
		record.id,
		record.status,
		record.kind,
		record.schedule,
		`next: ${formatNextFire(record, nowMs)}`,
		`runs ${formatRunBudget(record)}`,
	];
	if (record.skippedOverlaps > 0) parts.push(`+${record.skippedOverlaps} skipped`);
	if (record.consecutiveFailures > 0) parts.push(`${record.consecutiveFailures} failing`);
	return parts.join("  ");
}

/**
 * The header line of a prompt fire's wake text: the schedule id and the
 * expression as typed. `fires.ts` puts the prompt under it; the panel may
 * quote the same line. Catch-up framing is the runner's job, not the header's.
 */
export function wakeHeaderLine(record: ScheduleRecord): string {
	return `[scheduled-task ${record.id}] ${record.schedule}`;
}
