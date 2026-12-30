/**
 * scheduled-tasks — run prompts and shell commands on a schedule while Pi is open.
 *
 * v1 is an in-Pi clock: schedules fire only while a session runs this
 * extension, and a missed stretch of slots collapses into ONE catch-up fire
 * (the rule lane guarantees the collapse; the wake says so). Nothing is
 * scheduled to the operating system; closing Pi stops the clock.
 *
 * ## What is wired where
 *
 * - `schedule.ts` / `cron.ts` / `rule.ts` — the pure parse and the pure fire
 *   rule. No clock, no fs, no Pi.
 * - `store.ts` / `lock.ts` — the locked file; every mutation re-reads inside
 *   the lock, so two Pi processes cannot lose a schedule to each other.
 * - `pump.ts` — one tick over this session's records, persisting the advance
 *   BEFORE dispatching so a crash cannot double-fire.
 * - `fires.ts` — the two production runners (Pi wake, shell command).
 * - This file — the session: which store is open, when the interval runs,
 *   when the idle gate holds it back, and what the four tools answer.
 *
 * ## Two rules the hooks follow
 *
 * - **A broken schedule file must not break the session.** A corrupt store,
 *   an unwritable directory or a refused path never propagates out of a hook:
 *   the extension says once what it could not do and stays inert.
 * - **A busy human is not interrupted.** While the session has heard no user
 *   input for shorter than `userQuietMs`, ticks do not run at all — slots
 *   wait, un-consumed, and the next due-slot rule (with catch-up) decides
 *   what the first post-quiet tick does with them.
 */

import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { createCommandRunner, createPromptRunner, type SpawnLike } from "./fires.js";
import { summarizeRecord, formatRelativeTime } from "./format.js";
import { createPump, parseScheduleRecords, type NotifyKind, type ScheduledTaskPump } from "./pump.js";
import { resolveSchedule, INTERVAL_EXAMPLES, type ResolveProblem } from "./schedule.js";
import { JsonArrayStore } from "./store.js";
import {
	configFilePath,
	ENV_VAR,
	loadSessionSettings,
	type ScheduledTasksConfig,
	type SessionSettings,
} from "./config.js";
import { DEFAULT_MAX_RUNS, type ScheduleKind, type ScheduleRecord } from "./types.js";
import { PANEL_HEIGHT_PERCENT, ScheduleViewer, type ScheduleAction } from "./viewer.js";
import { ScheduledWidget } from "./widget.js";

// ── Test seams (null-gated; session-banner pattern) ──────────────────────────

/** A started interval, as both the real timer and the seam return it. */
export interface IntervalHandle {
	unref?(): void;
	refresh?(): void;
}

let setIntervalForTesting: ((fn: () => void, ms: number) => IntervalHandle) | null = null;
let clearIntervalForTesting: ((handle: IntervalHandle) => void) | null = null;
let spawnForTesting: SpawnLike | null = null;
let homeForTesting: string | null = null;

/** Replace the interval clock; the returned handle must carry `unref` to prove the call. */
export function setTimerSeamsForTesting(
	setIv: ((fn: () => void, ms: number) => IntervalHandle) | null,
	clearIv: ((handle: IntervalHandle) => void) | null,
): void {
	setIntervalForTesting = setIv;
	clearIntervalForTesting = clearIv;
}

/** Replace `child_process.spawn` for command fires. */
export function setSpawnForTesting(spawn: SpawnLike | null): void {
	spawnForTesting = spawn;
}

/** Pretend the user's home directory is elsewhere (config file + default store). */
export function setHomeForTesting(home: string | null): void {
	homeForTesting = home;
}

function currentHome(): string {
	return homeForTesting ?? process.env.HOME ?? homedir();
}

function realSetInterval(fn: () => void, ms: number): IntervalHandle {
	return globalThis.setInterval(fn, ms) as unknown as IntervalHandle;
}

// ── Parameter schemas ────────────────────────────────────────────────────────

/** An enum without importing a validator: the schema is the contract, the type is local. */
function enumField<Value extends string>(values: readonly Value[], description: string) {
	return Type.Unsafe<Value>({ type: "string", enum: [...values], description });
}

const CreateParams = Type.Object({
	name: Type.String({ description: "Human label; its slug becomes the task id." }),
	schedule: Type.String({
		description:
			"Interval shorthand (30m, 2h, 1d — 1s to 365d) or 5-field cron (0 9 * * 1-5). Seconds-field cron is refused.",
	}),
	kind: enumField(["prompt", "command"] as const, "What each fire does: wake the session with a prompt, or run a shell command."),
	prompt: Type.Optional(Type.String({ description: "Prompt text delivered on each fire. Required when kind is prompt." })),
	command: Type.Optional(Type.String({ description: "Shell command run on each fire. Required when kind is command." })),
	maxRuns: Type.Optional(
		Type.Number({ description: "Fires before the task completes. Default 5 for prompt tasks, 200 for command tasks." }),
	),
	projectDir: Type.Optional(
		Type.String({ description: "Working directory for command fires. Default: this session's directory." }),
	),
	enabled: Type.Optional(Type.Boolean({ description: "false creates the task paused. Default true." })),
});

const ListParams = Type.Object({});

const UpdateParams = Type.Object({
	id: Type.String({ description: "The task id shown by scheduled_task_list." }),
	schedule: Type.Optional(Type.String({ description: "New expression; the next slot is recomputed from now." })),
	prompt: Type.Optional(Type.String({ description: "New prompt text (prompt tasks only)." })),
	command: Type.Optional(Type.String({ description: "New command (command tasks only)." })),
	maxRuns: Type.Optional(Type.Number({ description: "New run budget." })),
	enabled: Type.Optional(
		Type.Boolean({ description: "false pauses (the slot is kept); true resumes and recomputes the next slot." }),
	),
});

const DeleteParams = Type.Object({ id: Type.String({ description: "The task id to remove." }) });

type CreateInput = {
	name?: string;
	schedule?: string;
	kind?: string;
	prompt?: string;
	command?: string;
	maxRuns?: number;
	projectDir?: string;
	enabled?: boolean;
};

type UpdateInput = { id?: string; schedule?: string; prompt?: string; command?: string; maxRuns?: number; enabled?: boolean };

// ── Refusal vocabulary ───────────────────────────────────────────────────────

/** The tool line for each `resolveSchedule` problem, examples and all. */
export function scheduleProblemText(problem: ResolveProblem, expression: string): string {
	switch (problem) {
		case "six-field":
			return (
				`schedule "${expression}" has six fields — that is the seconds-prefixed form (0 */15 * * * *) ` +
				`this tool does not accept; use five fields (0 9 * * 1-5) or an interval (${INTERVAL_EXAMPLES}).`
			);
		case "interval-out-of-range":
			return `interval "${expression}" is out of range (1s to 365d); try one of ${INTERVAL_EXAMPLES}.`;
		case "invalid":
			return `"${expression}" is not a schedule; use an interval (${INTERVAL_EXAMPLES}) or 5-field cron (0 9 * * 1-5).`;
	}
}

/** Turn a slug into an id that is free among the current ids: `base`, `base-2`, … */
export function nextFreeId(base: string, taken: ReadonlySet<string>): string {
	if (!taken.has(base)) return base;
	for (let slot = 2; ; slot++) {
		const candidate = `${base}-${slot}`;
		if (!taken.has(candidate)) return candidate;
	}
}

/** A name becomes an id: lowercase, words joined by single dashes, safe characters only. */
export function slugifyName(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return slug === "" ? "task" : slug;
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function scheduledTasksExtension(pi: ExtensionAPI): void {
	/** The settings the last session_start resolved; null = never started. */
	let settings: SessionSettings | null = null;
	let store: JsonArrayStore<ScheduleRecord> | null = null;
	let pump: ScheduledTaskPump | null = null;
	let loopHandle: IntervalHandle | null = null;
	let sessionId = "";
	let sessionCwd = process.cwd();
	let lastUserActivityAt = 0;
	/** Why the engine is inert, shown by the tools; null = running. */
	let disabledReason: string | null = null;
	/** The newest host context, for notifications that fire from the interval. */
	let activeCtx: (ExtensionContext | ExtensionCommandContext) | null = null;

	function notify(ctx: { ui: { notify(message: string, severity?: string): void } } | null, message: string, kind: NotifyKind): void {
		if (!ctx) return;
		try {
			ctx.ui.notify(message, kind === "problem" ? "warning" : "info");
		} catch {
			// A host with no notification channel is not a reason to fail a tick.
		}
	}

	function sessionIdOf(ctx: { sessionManager?: { getSessionId?(): string } }): string {
		try {
			return ctx.sessionManager?.getSessionId?.() ?? "";
		} catch {
			return "";
		}
	}

	function stopLoop(): void {
		if (!loopHandle) return;
		const handle = loopHandle;
		loopHandle = null;
		const clear = clearIntervalForTesting ?? ((h: IntervalHandle) => globalThis.clearInterval(h as never));
		clear(handle);
	}

	function startLoop(config: ScheduledTasksConfig): void {
		stopLoop();
		const setIv = setIntervalForTesting ?? realSetInterval;
		const handle = setIv(() => {
			try {
				pump?.tick();
			} catch {
				// The interval must outlive one poisoned tick; the pump's own
				// per-record guard is the first line, this is the last.
			}
		}, config.intervalMs);
		// The clock must never be the reason a Pi process stays alive.
		handle.unref?.();
		loopHandle = handle;
	}

	/**
	 * The refusal a tool answers with while the engine is inert, or null when
	 * the store is usable. The message for a disabled store names the
	 * environment variable — that is the only way a human finds the switch.
	 */
	function guard(): string | null {
		if (disabledReason) return disabledReason;
		if (!store) return `scheduled-tasks is not running in this session yet.`;
		return null;
	}

	function openSession(ctx: ExtensionContext | ExtensionCommandContext): void {
		sessionCwd = ctx.cwd;
		activeCtx = ctx;
		stopLoop();
		pump = null;
		store = null;
		disabledReason = null;
		settings = loadSessionSettings({ cwd: ctx.cwd, homeDir: currentHome(), env: process.env });

		if (settings.storePath === null) {
			disabledReason =
				`scheduled-tasks: the store is disabled (${ENV_VAR} is set to the empty string). ` +
				`Unset it to enable schedules.`;
			return;
		}
		if (!settings.config.enabled) {
			disabledReason = `scheduled-tasks: disabled ("enabled": false in ${configFilePath(currentHome())}).`;
			return;
		}
		try {
			store = new JsonArrayStore<ScheduleRecord>({ filePath: settings.storePath, parse: parseScheduleRecords });
		} catch (error) {
			disabledReason = `scheduled-tasks could not open ${settings.storePath}: ${error instanceof Error ? error.message : String(error)}`;
			notify(ctx, disabledReason, "problem");
			return;
		}
		if (settings.warnings.length > 0) {
			notify(ctx, settings.warnings.join(" "), "problem");
		}
		const corruptionProbe = store.load();
		if (corruptionProbe.preservedTo) {
			notify(ctx, `scheduled-tasks: unreadable store bytes were kept at ${corruptionProbe.preservedTo}.`, "problem");
		}

		sessionId = sessionIdOf(ctx);
		lastUserActivityAt = Date.now();
		pump = createPump({
			now: () => Date.now(),
			store,
			sessionId,
			runners: {
				runPrompt: createPromptRunner(pi),
				runCommand: createCommandRunner({
					defaultProjectDir: settings.config.defaultProjectDir,
					logDir: join(dirname(store.filePath), "logs"),
					spawn: spawnForTesting ?? undefined,
				}),
			},
			notify: (message, kind) => notify(activeCtx, message, kind),
			config: { notify: settings.config.notify, userQuietMs: settings.config.userQuietMs },
			lastUserActivityAt: () => lastUserActivityAt,
		});
		// One repair pass before the clock: records a previous process or a
		// hand-edit left unresolvable are paused now, not mid-session.
		pump.selfHeal();
		startLoop(settings.config);
	}

	pi.on("session_start", async (_event, ctx) => {
		openSession(ctx);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		// The user spoke (or the turn they queued started): this is activity,
		// and the idle gate counts from here so wakes never interrupt a live
		// exchange. The slot is kept, not consumed.
		lastUserActivityAt = Date.now();
		activeCtx = ctx;
	});

	pi.on("session_shutdown", async () => {
		stopLoop();
		pump = null;
	});

	function text(message: string, records: ScheduleRecord[] = currentRecords()) {
		return {
			content: [{ type: "text" as const, text: message }],
			details: { records },
		};
	}

	function currentRecords(): ScheduleRecord[] {
		try {
			return store?.load().records ?? [];
		} catch {
			return [];
		}
	}

	function nextFireSuffix(record: ScheduleRecord, now: number): string {
		if (record.status !== "active" || record.nextFireAt === null) return "";
		return ` next fire ${formatRelativeTime(record.nextFireAt, now)}.`;
	}

	// ── Tools ─────────────────────────────────────────────────────────────────

	pi.registerTool({
		name: "scheduled_task_create",
		label: "scheduled_task_create",
		description: `Create a schedule that runs while Pi is open: a prompt wake ("every weekday morning, review the CI failures") or a shell command ("every hour, run npm test").

Schedules are interval shorthand (30m, 2h, 1d) or 5-field cron (0 9 * * 1-5). Missed slots (Pi was closed) collapse to ONE catch-up fire. A prompt wake queues behind a busy turn; it never interrupts mid-turn.

kind prompt needs prompt, kind command needs command. Prompt tasks default to maxRuns 5, command tasks to 200. The task is bound to THIS session id: another session's schedules are another session's clock.`,
		promptSnippet: "Create a scheduled prompt wake or command run",
		parameters: CreateParams,

		async execute(_id, raw: unknown) {
			const refusal = guard();
			if (refusal) return text(refusal, []);
			const params = raw as CreateInput;
			const name = params.name?.trim();
			if (!name) return text("scheduled_task_create needs a non-empty name.", []);
			const kind = params.kind;
			if (kind !== "prompt" && kind !== "command") {
				return text(`scheduled_task_create: kind must be "prompt" or "command", got ${JSON.stringify(kind)}.`, []);
			}
			const expression = params.schedule?.trim();
			if (!expression) return text("scheduled_task_create needs a schedule expression.", []);
			const resolved = resolveSchedule(expression);
			if (!resolved.ok) return text(scheduleProblemText(resolved.problem, expression), []);
			if (kind === "prompt" && !params.prompt?.trim()) return text("A prompt schedule needs prompt text.", []);
			if (kind === "command" && !params.command?.trim()) return text("A command schedule needs a command.", []);
			if (params.maxRuns !== undefined && (!Number.isInteger(params.maxRuns) || params.maxRuns < 1)) {
				return text("maxRuns must be a positive integer.", []);
			}

			const now = Date.now();
			const nextFireAt = resolved.recurrence.nextFire(now);
			// An unset projectDir leaves cwd empty ON PURPOSE: the command runner
			// then prefers the configured defaultProjectDir, then this process's
			// cwd — a hand-set config default must keep working for tasks created
			// without one.
			const cwd = params.projectDir?.trim() ? resolve(sessionCwd, params.projectDir.trim()) : "";
			const record: ScheduleRecord = {
				id: "",
				kind,
				schedule: expression,
				status: params.enabled === false ? "paused" : "active",
				createdAt: new Date(now).toISOString(),
				sessionId,
				cwd,
				nextFireAt,
				runCount: 0,
				skippedOverlaps: 0,
				consecutiveFailures: 0,
				maxRuns: params.maxRuns ?? (kind === "prompt" ? 5 : DEFAULT_MAX_RUNS),
			};
			if (kind === "prompt") record.prompt = params.prompt;
			else record.command = params.command;

			const created = store!.mutate<ScheduleRecord>((records) => {
				record.id = nextFreeId(slugifyName(name), new Set(records.map((r) => r.id)));
				records.push(record);
				return { result: record, write: true };
			});
			const prefix = created.status === "paused" ? `Created ${created.id} (paused):` : `Created ${created.id}:`;
			return text(`${prefix} ${created.kind}, "${created.schedule}" run ${created.maxRuns ?? DEFAULT_MAX_RUNS}x.${nextFireSuffix(created, now)}`);
		},
	});

	pi.registerTool({
		name: "scheduled_task_list",
		label: "scheduled_task_list",
		description: `List every scheduled task: id, status, kind, schedule, next fire, run budget, and the overlap-skip and failure counters.

Tasks owned by another session show [other session] and will not fire until that session runs again — schedules are session-bound.`,
		promptSnippet: "List the scheduled tasks and their next fires",
		parameters: ListParams,

		async execute() {
			const refusal = guard();
			if (refusal) return text(refusal, []);
			const records = store!.load().records;
			if (records.length === 0) {
				return text("No scheduled tasks. Create one with scheduled_task_create.", []);
			}
			const now = Date.now();
			const lines = records.map(
				(record) => summarizeRecord(record, now) + (record.sessionId !== sessionId ? " [other session]" : ""),
			);
			return text(`${records.length} scheduled task(s):\n${lines.join("\n")}`, records);
		},
	});

	pi.registerTool({
		name: "scheduled_task_update",
		label: "scheduled_task_update",
		description: `Change a scheduled task: new schedule expression (the next slot is recomputed from now), new prompt/command text, run budget, or enabled.

enabled false pauses and keeps the slot; enabled true resumes and recomputes it from now — a paused task never replays the hours it spent paused. A completed task is history: create a new one.`,
		promptSnippet: "Change a scheduled task's expression, text, budget, or pause state",
		parameters: UpdateParams,

		async execute(_id, raw: unknown) {
			const refusal = guard();
			if (refusal) return text(refusal, []);
			const params = raw as UpdateInput;
			const id = params.id?.trim();
			if (!id) return text("scheduled_task_update needs an id.", []);
			const now = Date.now();
			const changed: string[] = [];
			try {
				const record = store!.mutate<ScheduleRecord>((records) => {
					const live = records.find((r) => r.id === id);
					if (!live) throw new Error(`No scheduled task ${id}. Call scheduled_task_list for the current ids.`);
					if (params.schedule !== undefined) {
						const expression = params.schedule.trim();
						const resolved = resolveSchedule(expression);
						if (!resolved.ok) throw new Error(scheduleProblemText(resolved.problem, expression));
						live.schedule = expression;
						live.nextFireAt = resolved.recurrence.nextFire(now);
						changed.push("schedule");
					}
					if (params.prompt !== undefined) {
						if (live.kind !== "prompt") throw new Error(`${id} is a command task; its fires run a command, not a prompt.`);
						if (!params.prompt.trim()) throw new Error("prompt text must not be empty.");
						live.prompt = params.prompt;
						changed.push("prompt");
					}
					if (params.command !== undefined) {
						if (live.kind !== "command") throw new Error(`${id} is a prompt task; its fires wake the session, not a command.`);
						if (!params.command.trim()) throw new Error("command must not be empty.");
						live.command = params.command;
						changed.push("command");
					}
					if (params.maxRuns !== undefined) {
						if (!Number.isInteger(params.maxRuns) || params.maxRuns < 1) throw new Error("maxRuns must be a positive integer.");
						live.maxRuns = params.maxRuns;
						changed.push("maxRuns");
					}
					if (params.enabled !== undefined) {
						if (live.status === "completed") {
							throw new Error(`${id} is completed (${live.runCount} runs). Create a new task to run it again.`);
						}
						const wantActive = params.enabled;
						if (wantActive && live.status === "paused") {
							live.status = "active";
							// A resume never replays the paused stretch: the slot
							// starts from now, like a fresh creation.
							const resolved = resolveSchedule(live.schedule);
							if (!resolved.ok) throw new Error(scheduleProblemText(resolved.problem, live.schedule));
							live.nextFireAt = resolved.recurrence.nextFire(now);
							changed.push("enabled");
						} else if (!wantActive && live.status === "active") {
							live.status = "paused"; // the slot is kept, unread, for the resume
							changed.push("enabled");
						}
					}
					return { result: live, write: changed.length > 0 };
				});
				if (changed.length === 0) return text(`Updated ${id}: nothing to change.`);
				return text(`Updated ${id}: ${changed.join(", ")}.${nextFireSuffix(record, now)}`);
			} catch (error) {
				return text(`scheduled_task_update: ${error instanceof Error ? error.message : String(error)}`, currentRecords());
			}
		},
	});

	pi.registerTool({
		name: "scheduled_task_delete",
		label: "scheduled_task_delete",
		description: `Remove a scheduled task and its counters for good. Pause it first if the human might want it back — delete is the end of its history.`,
		promptSnippet: "Delete a scheduled task by id",
		parameters: DeleteParams,

		async execute(_id, raw: unknown) {
			const refusal = guard();
			if (refusal) return text(refusal, []);
			const params = raw as { id?: string };
			const id = params.id?.trim();
			if (!id) return text("scheduled_task_delete needs an id.", []);
			const deleted = store!.mutate<boolean>((records) => {
				const index = records.findIndex((r) => r.id === id);
				if (index === -1) return { result: false, write: false };
				records.splice(index, 1);
				return { result: true, write: true };
			});
			if (!deleted) return text(`No scheduled task ${id}. Call scheduled_task_list for the current ids.`, currentRecords());
			return text(`Deleted ${id}.`, currentRecords());
		},
	});

	// ── Wave 3 wiring (surface-tui) ────────────────────────────────────────────
	// The `/scheduled-tasks` panel (`viewer.ts`) and the widget row (`widget.ts`)
	// wire in HERE: both read the file through `store.load()` on every render —
	// never a snapshot kept across turns, because another Pi process may have
	// written — and every action goes through `store.mutate`, the same
	// transaction rules the tools use. `pump?.tick()` after a resume is not
	// needed: the interval picks the change up. While `guard()` returns a
	// string, the command answers one line, like `/todos` does without a UI.
	//
	// Host dispatch runs an event's handlers in registration order, so this
	// lane's `session_start` runs after `openSession` — by then the store is
	// open or the guard says why it is not. Nothing here touches
	// `lastUserActivityAt`: the idle gate stays the engine's alone.

	const widget = new ScheduledWidget(() => (store ? store.load().records : []));

	pi.on("session_start", async (_event, ctx) => {
		widget.setUICtx(ctx.ui);
	});

	pi.on("tool_result", async (event) => {
		// The agent changed a schedule: repaint the row without waiting for the poll.
		const toolName = (event as { toolName?: string }).toolName ?? "";
		if (toolName.startsWith("scheduled_task_")) widget.update();
	});

	pi.on("session_shutdown", async () => {
		widget.dispose();
	});

	/**
	 * One panel action. Mirrors `scheduled_task_update`'s `enabled` rule and
	 * `scheduled_task_delete`'s missing-id rule: pause keeps the stored slot
	 * byte-identical (unread, for the resume); resume recomputes from now, so a
	 * paused stretch never replays; an id gone from the file — deleted by
	 * another process while the panel was open — is a status line, never a throw.
	 */
	async function panelAction(record: ScheduleRecord, action: ScheduleAction): Promise<string> {
		const active = store;
		if (!active) return "scheduled-tasks is not running in this session yet.";
		const now = Date.now();

		if (action === "delete") {
			const deleted = active.mutate<boolean>((records) => {
				const index = records.findIndex((r) => r.id === record.id);
				if (index === -1) return { result: false, write: false };
				records.splice(index, 1);
				return { result: true, write: true };
			});
			widget.update();
			return deleted ? `Deleted ${record.id}.` : `No scheduled task ${record.id}. It was removed elsewhere.`;
		}

		if (action === "pause") {
			const outcome = active.mutate<{ outcome: string; runCount: number }>((records) => {
				const live = records.find((r) => r.id === record.id);
				if (!live) return { result: { outcome: "gone", runCount: 0 }, write: false };
				if (live.status === "completed") return { result: { outcome: "completed", runCount: live.runCount }, write: false };
				if (live.status === "paused") return { result: { outcome: "already", runCount: live.runCount }, write: false };
				live.status = "paused"; // the slot is kept, unread, for the resume
				return { result: { outcome: "paused", runCount: live.runCount }, write: true };
			});
			widget.update();
			if (outcome.outcome === "paused") return `Paused ${record.id}. The slot waits; resuming starts from now.`;
			if (outcome.outcome === "already") return `${record.id} is already paused.`;
			if (outcome.outcome === "gone") return `No scheduled task ${record.id}. It was removed elsewhere.`;
			return `${record.id} is completed (${outcome.runCount} runs). Create a new task to run it again.`;
		}

		const outcome = active.mutate<{ outcome: string; runCount: number; problem?: ResolveProblem }>((records) => {
			const live = records.find((r) => r.id === record.id);
			if (!live) return { result: { outcome: "gone", runCount: 0 }, write: false };
			if (live.status === "completed") return { result: { outcome: "completed", runCount: live.runCount }, write: false };
			if (live.status === "active") return { result: { outcome: "already", runCount: live.runCount }, write: false };
			const resolved = resolveSchedule(live.schedule);
			if (!resolved.ok) {
				// Refused inside the transaction: nothing is written, and the human
				// sees why the record stayed paused.
				return {
					result: { outcome: "invalid", runCount: live.runCount, problem: resolved.problem },
					write: false,
				};
			}
			live.status = "active";
			// A resume never replays the paused stretch: the slot starts from now,
			// like a fresh creation — the rule `scheduled_task_update` uses.
			live.nextFireAt = resolved.recurrence.nextFire(now);
			return { result: { outcome: "resumed", runCount: live.runCount }, write: true };
		});
		widget.update();
		if (outcome.outcome === "resumed") return `Resumed ${record.id}. The next slot starts from now.`;
		if (outcome.outcome === "already") return `${record.id} is already running.`;
		if (outcome.outcome === "gone") return `No scheduled task ${record.id}. It was removed elsewhere.`;
		if (outcome.outcome === "completed") {
			return `${record.id} is completed (${outcome.runCount} runs). Create a new task to run it again.`;
		}
		return `Cannot resume ${record.id}: ${scheduleProblemText(outcome.problem as ResolveProblem, record.schedule)}`;
	}

	/** The panel over the live store file; the row budget is the overlay cap. */
	async function showSchedulePanel(ctx: ExtensionCommandContext): Promise<void> {
		await ctx.ui.custom<void>(
			(tui, theme, _keybindings, done) =>
				new ScheduleViewer(currentRecords, theme, tui, () => done(undefined), panelAction),
			// The same constant the viewer budgets rows with: the host cuts every
			// line past this cap, and the lines it would cut are the key hints.
			{ overlay: true, overlayOptions: { width: "88%", maxHeight: `${PANEL_HEIGHT_PERCENT}%`, anchor: "center" } },
		);
	}

	pi.registerCommand("scheduled-tasks", {
		description:
			"Open the schedule panel: pause, resume, inspect and delete the scheduled tasks in this store. Without a panel, answers the list in one message.",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			activeCtx = ctx;
			const refusal = guard();
			if (refusal) {
				ctx.ui.notify(refusal, "warning");
				return;
			}
			// A non-interactive run gets the same answer as one line of text, not
			// a panel nobody can see.
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				const records = currentRecords();
				ctx.ui.notify(
					records.length === 0
						? "No scheduled tasks. Ask the agent to create one."
						: records.map((record) => summarizeRecord(record, Date.now())).join("\n"),
					"info",
			);
				return;
			}
			await showSchedulePanel(ctx);
			widget.update();
		},
	});
}
