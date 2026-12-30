/**
 * The shapes a scheduled task takes on disk and in memory.
 *
 * Nothing here imports anything — the store lane reads and writes these records,
 * the rule lane decides over them, and neither needs Pi or the filesystem to
 * type-check. Times are epoch milliseconds except `createdAt`, which is an ISO
 * string so a hand-edited `schedules.json` stays readable.
 */

/** What a fire does: wake the session with a prompt, or run a shell command. */
export type ScheduleKind = "prompt" | "command";

/**
 * `paused` and `completed` both stop firing; they differ in why, which the panel
 * shows. Only `active` records are ever dispatched.
 */
export type ScheduleStatus = "active" | "paused" | "completed";

/**
 * One schedule as stored. Exactly one of `prompt`/`command` is set by the
 * creator, matching `kind`; the rule lane never inspects their contents.
 */
export interface ScheduleRecord {
	/** Stable id shown in the panel and in wake headers. */
	id: string;
	kind: ScheduleKind;
	/** Prompt text delivered on a fire. Set when `kind` is `"prompt"`. */
	prompt?: string;
	/** Shell command run on a fire. Set when `kind` is `"command"`. */
	command?: string;
	/** The schedule expression as its owner typed it: interval shorthand or 5-field cron. */
	schedule: string;
	status: ScheduleStatus;
	/** ISO timestamp of creation (display only; firing never reads it). */
	createdAt: string;
	/** The session whose extension instance pumps this record. */
	sessionId: string;
	/** Working directory a command fire runs in. */
	cwd: string;
	/**
	 * The next slot due, epoch ms, or `null` when the recurrence is exhausted
	 * (a cron horizon was exceeded). A pending backoff does NOT move this field;
	 * `decideFire` computes the earliest dispatch from it.
	 */
	nextFireAt: number | null;
	/** Instant the last fire was dispatched, epoch ms. */
	lastFiredAt?: number;
	/** Fires actually dispatched (overlap skips are counted separately). */
	runCount: number;
	/** Fires skipped because the previous fire was still in flight. */
	skippedOverlaps: number;
	/** Failures since the last success. Drives the backoff delay. */
	consecutiveFailures: number;
	/** Fires after which the record is done. Defaults to `DEFAULT_MAX_RUNS`. */
	maxRuns?: number;
	/** Error text from the most recent failed fire (cleared by a success). */
	lastError?: string;
}

/** Fires a schedule may dispatch before it marks itself `completed`. */
export const DEFAULT_MAX_RUNS = 200;

/** Ceiling for one backoff delay: exponential growth is fine, waiting days is not. */
export const DEFAULT_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;

/** Kill window for a command fire: SIGTERM, grace, SIGKILL (engine lane enforces). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
