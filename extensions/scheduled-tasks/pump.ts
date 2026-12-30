/**
 * The pump: one tick over every record this session owns, deciding and acting.
 *
 * `createPump(deps)` wires the pure rule (`rule.ts`) to a locked store and two
 * injected runners; the *clock* (the interval) lives in `implementation.ts`,
 * so a test can drive any instant it likes through `deps.now`. Everything a
 * tick does to the file happens inside `store.mutate` — the store re-reads
 * under its lock, so a record changed by another Pi process is advanced from
 * what is on disk, not from this process's stale read.
 *
 * The tick's per-record order, in short:
 *
 * 1. resolve the expression; invalid → pause the record + `lastError` + notify
 *    (the same pass runs once at session start — a bad edit must not wedge it);
 * 2. ask `decideFire`; persist `advanceAfterSkip` / `advanceAfterDispatch` /
 *    `completed` BEFORE acting, so a crash cannot double-fire — the runner
 *    receives the already-advanced record;
 * 3. fold the runner's result with `applyFireOutcome` and notify per policy.
 *
 * Notify policy (`config.notify`): `failures` speaks only for problems (the
 * first failure of a streak, a self-heal pause); `all` adds successes and
 * completions; `none` is silence. Exactly one message per event — the guards
 * ("only from active", "first consecutive failure") make repeats impossible.
 *
 * Session-bound: a tick only ever considers records whose `sessionId` matches
 * `deps.sessionId`. Another session's records are another pump's duty.
 */

import {
	advanceAfterDispatch,
	advanceAfterSkip,
	applyFireOutcome,
	decideFire,
	type FireDecision,
} from "./rule.js";
import { resolveSchedule, type Recurrence, type ResolveProblem } from "./schedule.js";
import { StoreCorruptionError } from "./store.js";
import { DEFAULT_BACKOFF_CAP_MS, DEFAULT_MAX_RUNS, type ScheduleRecord } from "./types.js";
import type { NotifyPolicy } from "./config.js";

/** The only store surface the pump needs; `JsonArrayStore` satisfies it. */
export interface ScheduleStoreHandle {
	load(): { records: ScheduleRecord[]; preservedTo?: string };
	mutate<R>(fn: (records: ScheduleRecord[]) => { result: R; write: boolean }): R;
}

/** A fire's answer: did it run, and if not, what to show the human. */
export interface FireResult {
	ok: boolean;
	error?: string;
}

/** The two production seams (`fires.ts`) the pump dispatches through. */
export interface FireRunners {
	/** Deliver a prompt wake. Receives the record as already persisted. */
	runPrompt(record: ScheduleRecord, catchUp: boolean): FireResult | Promise<FireResult>;
	/** Run a command fire. Receives the record as already persisted. */
	runCommand(record: ScheduleRecord): FireResult | Promise<FireResult>;
}

/** What the pump calls out through `deps.notify`. */
export type NotifyKind = "problem" | "success" | "notice";

/** The settings a tick reads; `ScheduledTasksConfig` carries them all. */
export interface PumpConfig {
	notify: NotifyPolicy;
	userQuietMs: number;
}

export interface PumpDeps {
	/** The tick's single "now", taken once so one tick is one instant. */
	now(): number;
	store: ScheduleStoreHandle;
	/** Only records with this `sessionId` are pumped. */
	sessionId: string;
	runners: FireRunners;
	/** Delivery of a human-visible line (severity mapping is the caller's). */
	notify(message: string, kind: NotifyKind): void;
	config: PumpConfig;
	/** Epoch ms of the last user activity; the idle gate compares against it. */
	lastUserActivityAt(): number;
	/** Ceiling for one backoff delay; production passes `DEFAULT_BACKOFF_CAP_MS`. */
	backoffCapMs?: number;
}

/** What one tick did — for logs and tests, not for behavior. */
export interface TickReport {
	/** True when the idle gate kept the whole tick off the store. */
	idleSkipped: boolean;
	/** Record ids whose state changed (pause, complete, skip-advance). */
	handled: string[];
	/** Dispatches started this tick. */
	dispatched: string[];
}

/** The pump handle the session wires the interval and shutdown to. */
export interface ScheduledTaskPump {
	/** One pass over this session's records. Synchronous; dispatches run on. */
	tick(): TickReport;
	/** One repair pass (invalid → paused, exhausted → completed). Session start. */
	selfHeal(): { paused: string[]; completed: string[] };
	/** Resolves when every dispatched fire has settled. Test + shutdown seam. */
	settle(): Promise<void>;
	/** Ids currently dispatched and unresolved. */
	inFlight(): string[];
}

/** The cause stored in `lastError` when a schedule stops resolving. */
export function pauseReason(expression: string, problem: ResolveProblem): string {
	return `schedule "${expression}" does not resolve (${problem})`;
}

/** The message vocabulary, in one place so tests and humans see the same line. */
export const pumpMessages = {
	paused: (id: string, expression: string, problem: ResolveProblem): string =>
		`scheduled-task ${id} paused: ${pauseReason(expression, problem)}.`,
	completedRuns: (id: string, runCount: number, maxRuns: number): string =>
		`scheduled-task ${id} completed: ${runCount}/${maxRuns} runs used.`,
	completedExhausted: (id: string): string => `scheduled-task ${id} completed: no future slot remains.`,
	failed: (id: string, error: string | undefined): string =>
		`scheduled-task ${id} failed${error ? `: ${error}` : "."}`,
	succeeded: (id: string): string => `scheduled-task ${id} ran.`,
};

function messageFrom(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Validate the parsed JSON of `tasks.json` into records. Lenient where a
 * hand-edit is plausible (absent counters read as zero), strict on the fields
 * a fire needs (identity, kind, status, slot shape): anything else is
 * corruption, and the store preserves the bytes aside rather than firing over
 * them.
 */
export function parseScheduleRecords(data: unknown): ScheduleRecord[] {
	if (!Array.isArray(data)) throw new StoreCorruptionError("schedule file must contain a JSON array of records");
	return data.map((item, index) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new StoreCorruptionError(`record ${index} is not an object`);
		}
		const raw = item as Record<string, unknown>;
		const id = raw.id;
		if (typeof id !== "string" || id === "") throw new StoreCorruptionError(`record ${index} has no string id`);
		const kind = raw.kind;
		if (kind !== "prompt" && kind !== "command") {
			throw new StoreCorruptionError(`record ${id} has kind ${JSON.stringify(kind)}, expected "prompt" or "command"`);
		}
		const status = raw.status;
		if (status !== "active" && status !== "paused" && status !== "completed") {
			throw new StoreCorruptionError(`record ${id} has status ${JSON.stringify(status)}`);
		}
		if (typeof raw.schedule !== "string" || raw.schedule === "") {
			throw new StoreCorruptionError(`record ${id} has no schedule expression`);
		}
		const nextFireAt = raw.nextFireAt === undefined ? null : raw.nextFireAt;
		if (nextFireAt !== null && (typeof nextFireAt !== "number" || !Number.isFinite(nextFireAt))) {
			throw new StoreCorruptionError(`record ${id} has a non-numeric nextFireAt`);
		}
		const counter = (field: string): number => {
			const value = raw[field];
			if (value === undefined) return 0;
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				throw new StoreCorruptionError(`record ${id} has a bad ${field}`);
			}
			return value;
		};
		let maxRuns: number | undefined;
		if (raw.maxRuns !== undefined) {
			if (typeof raw.maxRuns !== "number" || !Number.isInteger(raw.maxRuns) || raw.maxRuns < 1) {
				throw new StoreCorruptionError(`record ${id} has a bad maxRuns`);
			}
			maxRuns = raw.maxRuns;
		}
		const record: ScheduleRecord = {
			id,
			kind,
			schedule: raw.schedule,
			status,
			createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
			sessionId: typeof raw.sessionId === "string" ? raw.sessionId : "",
			cwd: typeof raw.cwd === "string" ? raw.cwd : "",
			nextFireAt,
			runCount: counter("runCount"),
			skippedOverlaps: counter("skippedOverlaps"),
			consecutiveFailures: counter("consecutiveFailures"),
		};
		if (raw.prompt !== undefined) {
			if (typeof raw.prompt !== "string") throw new StoreCorruptionError(`record ${id} has a non-string prompt`);
			record.prompt = raw.prompt;
		}
		if (raw.command !== undefined) {
			if (typeof raw.command !== "string") throw new StoreCorruptionError(`record ${id} has a non-string command`);
			record.command = raw.command;
		}
		if (maxRuns !== undefined) record.maxRuns = maxRuns;
		if (typeof raw.lastFiredAt === "number" && Number.isFinite(raw.lastFiredAt)) record.lastFiredAt = raw.lastFiredAt;
		if (typeof raw.lastError === "string") record.lastError = raw.lastError;
		return record;
	});
}

/**
 * Build the pump over its injected world. The interval is not here: the
 * session calls `tick()` from its timer, `selfHeal()` once at start, and
 * `settle()` before shutdown if it wants the in-flight fires to land.
 */
export function createPump(deps: PumpDeps): ScheduledTaskPump {
	const inFlight = new Set<string>();
	/** A rejection-free chain of every fire started so far; `settle()` drains it. */
	let pending: Promise<void> = Promise.resolve();

	/** Apply the notify policy once, in one place. */
	function speak(kind: NotifyKind, message: string): void {
		const policy = deps.config.notify;
		if (policy === "none") return;
		if (policy === "failures" && kind !== "problem") return;
		deps.notify(message, kind);
	}

	/** Pause an active record whose expression stopped resolving. */
	function pauseInvalid(record: ScheduleRecord, problem: ResolveProblem): void {
		const changed = deps.store.mutate((records) => {
			const live = records.find((r) => r.id === record.id && r.status === "active");
			if (!live) return { result: false, write: false };
			live.status = "paused";
			live.lastError = pauseReason(record.schedule, problem);
			return { result: true, write: true };
		});
		if (changed) speak("problem", pumpMessages.paused(record.id, record.schedule, problem));
	}

	/** Mark an active record completed (budget spent) and tell the human once. */
	function completeRecord(id: string, runCount: number, maxRuns: number): void {
		const changed = deps.store.mutate((records) => {
			const live = records.find((r) => r.id === id && r.status === "active");
			if (!live) return { result: false, write: false };
			live.status = "completed";
			return { result: true, write: true };
		});
		if (changed) speak("notice", pumpMessages.completedRuns(id, runCount, maxRuns));
	}

	/**
	 * The pump's duty after any persist: an active record with no slot left
	 * (`decideFire` answers `none` forever) is finished — usually a one-shot
	 * whose single fire just ran, or a cron horizon that ended.
	 */
	function completeIfSlotless(id: string): boolean {
		const completed = deps.store.mutate((records) => {
			const live = records.find((r) => r.id === id && r.status === "active");
			if (!live || live.nextFireAt !== null) return { result: false, write: false };
			live.status = "completed";
			return { result: true, write: true };
		});
		if (completed) speak("notice", pumpMessages.completedExhausted(id));
		return completed;
	}

	/** Persist the outcome of a settled fire, notify per policy, then release. */
	function finishFire(id: string, result: FireResult): void {
		const outcome = deps.store.mutate((records) => {
			const live = records.find((r) => r.id === id);
			if (!live) return { result: null, write: false };
			const folded = applyFireOutcome(live, result.ok, result.error);
			Object.assign(live, folded.record);
			// A fire that exhausted the recurrence completes alongside its
			// outcome; the completion line replaces a success line (one wake
			// worth of news) but a failure still speaks when policy allows.
			if (live.status === "active" && live.nextFireAt === null) {
				live.status = "completed";
				return { result: { notifyFailure: folded.notify, completed: true }, write: true };
			}
			return { result: { notifyFailure: folded.notify, completed: false }, write: true };
		});
		if (outcome) {
			if (!result.ok && outcome.notifyFailure) speak("problem", pumpMessages.failed(id, result.error));
			if (outcome.completed) speak("notice", pumpMessages.completedExhausted(id));
			else if (result.ok) speak("success", pumpMessages.succeeded(id));
		}
		inFlight.delete(id);
	}

	/** Start one fire: persist the advance first, then hand off to the runner. */
	function dispatch(record: ScheduleRecord, now: number, recurrence: Recurrence, catchUp: boolean): boolean {
		const advanced = deps.store.mutate((records) => {
			const live = records.find((r) => r.id === record.id && r.status === "active");
			if (!live) return { result: null, write: false };
			Object.assign(live, advanceAfterDispatch(live, now, recurrence));
			return { result: { ...live }, write: true };
		});
		if (!advanced) return false;

		inFlight.add(advanced.id);
		let fired: Promise<FireResult>;
		try {
			fired = Promise.resolve(
				advanced.kind === "prompt" ? deps.runners.runPrompt(advanced, catchUp) : deps.runners.runCommand(advanced),
			);
		} catch (error) {
			fired = Promise.resolve({ ok: false, error: messageFrom(error) });
		}
		const tracked = fired
			.then((result) => result ?? { ok: false, error: "runner returned no result" })
			.catch((error) => ({ ok: false, error: messageFrom(error) }))
			.then((result) => {
				try {
					finishFire(advanced.id, result);
				} finally {
					inFlight.delete(advanced.id);
				}
			})
			.catch(() => undefined); // a poisoned outcome must not reject the chain
		pending = pending.then(() => tracked);
		return true;
	}

	function oneRecord(record: ScheduleRecord, now: number, report: TickReport): void {
		const resolved = resolveSchedule(record.schedule);
		if (!resolved.ok) {
			pauseInvalid(record, resolved.problem);
			report.handled.push(record.id);
			return;
		}
		const recurrence = resolved.recurrence;
		const decision: FireDecision = decideFire(record, now, {
			inFlight: inFlight.has(record.id),
			periodMs: recurrence.periodMs,
			backoffCapMs: deps.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS,
		});
		switch (decision.action) {
			case "none":
				// Slotless-but-active records are finished; everything else
				// (not due yet) is simply left alone.
				if (record.nextFireAt === null && completeIfSlotless(record.id)) report.handled.push(record.id);
				return;
			case "backoff":
				return;
			case "skip-overlap": {
				const skipped = deps.store.mutate((records) => {
					const live = records.find((r) => r.id === record.id && r.status === "active");
					if (!live) return { result: false, write: false };
					Object.assign(live, advanceAfterSkip(live, now, recurrence));
					return { result: true, write: true };
				});
				if (skipped) report.handled.push(record.id);
				return;
			}
			case "complete":
				completeRecord(record.id, record.runCount, record.maxRuns ?? DEFAULT_MAX_RUNS);
				report.handled.push(record.id);
				return;
			case "dispatch":
				if (dispatch(record, now, recurrence, decision.catchUp)) report.dispatched.push(record.id);
				return;
		}
	}

	function tick(): TickReport {
		const report: TickReport = { idleSkipped: false, handled: [], dispatched: [] };
		const now = deps.now();
		const quietMs = deps.config.userQuietMs;
		if (quietMs > 0 && now - deps.lastUserActivityAt() < quietMs) {
			report.idleSkipped = true;
			return report;
		}
		let records: ScheduleRecord[];
		try {
			records = deps.store.load().records;
		} catch {
			// A store the OS refuses (permissions, dying disk) is reported by
			// whatever wrote it; the clock just ticks again later.
			return report;
		}
		for (const record of records) {
			if (record.sessionId !== deps.sessionId) continue;
			if (record.status !== "active") continue;
			try {
				oneRecord(record, now, report);
			} catch {
				// One record's poison must not stop the rest of the tick. The
				// store transaction rolled back; the next tick retries.
			}
		}
		return report;
	}

	function selfHeal(): { paused: string[]; completed: string[] } {
		const paused: { id: string; expression: string; problem: ResolveProblem }[] = [];
		const completed: string[] = [];
		deps.store.mutate((records) => {
			for (const live of records) {
				if (live.sessionId !== deps.sessionId || live.status !== "active") continue;
				const resolved = resolveSchedule(live.schedule);
				if (!resolved.ok) {
					live.status = "paused";
					live.lastError = pauseReason(live.schedule, resolved.problem);
					paused.push({ id: live.id, expression: live.schedule, problem: resolved.problem });
					continue;
				}
				if (live.nextFireAt === null) {
					live.status = "completed";
					completed.push(live.id);
				}
			}
			return { result: undefined, write: paused.length + completed.length > 0 };
		});
		for (const hit of paused) speak("problem", pumpMessages.paused(hit.id, hit.expression, hit.problem));
		for (const id of completed) speak("notice", pumpMessages.completedExhausted(id));
		return { paused: paused.map((h) => h.id), completed };
	}

	return {
		tick,
		selfHeal,
		settle: async () => {
			// Chain-drain: wait for everything queued so far; re-check once the
			// wait lands, because a finishing fire cannot queue another.
			for (;;) {
				const target = pending;
				await target;
				if (target === pending) return;
			}
		},
		inFlight: () => [...inFlight],
	};
}
