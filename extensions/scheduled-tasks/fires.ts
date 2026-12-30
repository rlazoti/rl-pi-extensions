/**
 * The two production runners a pump dispatches through.
 *
 * Both are factories over small injected seams so the engine can be tested
 * with recording fakes (`pump.test.ts`) while these files themselves are
 * tested against the real thing: a real Pi stand-in for the prompt wake, real
 * child processes for command fires (`fires.test.ts`).
 *
 * Prompt fire — the delivery contract, decided and not re-openable:
 * `pi.sendMessage({ customType: "scheduled-tasks-wake", content },
 * { triggerTurn: true, deliverAs: "followUp" })`. An idle session starts a
 * turn; a busy session queues the wake behind the streaming turn. The content
 * shape (D4) is pinned here and in tests: a header line naming the id and the
 * expression as typed, then the prompt; a catch-up fire says so first, so the
 * model knows the wake replaces a storm of missed slots.
 *
 * Command fire — `spawn(command, { shell: true, cwd })` in its own process
 * group. cwd preference: the record's own, then the configured
 * `defaultProjectDir`, then this process's cwd. At `timeoutMs` (default
 * `DEFAULT_COMMAND_TIMEOUT_MS`) the group gets SIGTERM, then SIGKILL after a
 * grace; the error text is the first 2000 characters of stderr, or the signal
 * name when stderr is empty. When a `logDir` is configured, combined output
 * goes to a capped file under it — a failed fire's full output must be
 * findable even though the notification carries only the first 2000 chars.
 */

import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

import { wakeHeaderLine } from "./format.js";
import type { FireResult, FireRunners } from "./pump.js";
import { nextFreeSlot } from "./store.js";
import { DEFAULT_COMMAND_TIMEOUT_MS, type ScheduleRecord } from "./types.js";

/** The custom message type a prompt wake carries. */
export const WAKE_CUSTOM_TYPE = "scheduled-tasks-wake";

/** Prepended when the fire replaces missed slots, so the model knows why. */
export const CATCH_UP_PREFIX = "(catch-up after missed slots — previous output may have been lost)\n\n";

/** The full wake text of a prompt fire (D4): prefix?, header, blank line, prompt. */
export function wakeContent(record: ScheduleRecord, catchUp: boolean): string {
	const body = `${wakeHeaderLine(record)}\n\n${record.prompt ?? ""}`;
	return catchUp ? `${CATCH_UP_PREFIX}${body}` : body;
}

/** The host surface a wake needs; `ExtensionAPI.sendMessage` satisfies it. */
export interface WakeCapablePi {
	sendMessage(
		message: { customType: string; content: string; display: boolean },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
}

/** The prompt runner over a Pi instance: success is "the host accepted it". */
export function createPromptRunner(pi: WakeCapablePi): FireRunners["runPrompt"] {
	return async (record, catchUp): Promise<FireResult> => {
		try {
			pi.sendMessage(
				{ customType: WAKE_CUSTOM_TYPE, content: wakeContent(record, catchUp), display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
			return { ok: true };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};
}

/** The shell surface the command runner uses; the real `spawn` by default. */
export type SpawnLike = (
	command: string,
	options: { shell: true; cwd: string; detached: boolean; stdio: ["ignore", "pipe", "pipe"] },
) => ChildProcess;

export interface CommandRunnerOptions {
	/** Fallback cwd when a record carries none. */
	defaultProjectDir?: string;
	/** Last resort when neither the record nor the config names a directory. */
	fallbackCwd?: string;
	/** Kill the fire at this age. Default `DEFAULT_COMMAND_TIMEOUT_MS` (600 s). */
	timeoutMs?: number;
	/** SIGTERM → SIGKILL distance. Default 5 s. */
	killGraceMs?: number;
	/** When set, combined output goes to a capped file in this directory. */
	logDir?: string;
	/** Injected for hostile-child tests; production runs real `node:child_process`. */
	spawn?: SpawnLike;
}

/** One fire's log holds at most this many output bytes; the marker adds its line. */
export const MAX_LOG_BYTES = 64 * 1024;

/** How much stderr the error text carries. */
export const MAX_ERROR_CHARS = 2_000;

const KILL_GRACE_MS = 5_000;
const LOG_CAP_MARKER = "\n… (output log capped)\n";

function messageFrom(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * A capped writer for one fire's log. Every failure to open or write is
 * swallowed: an unwritable log directory must not turn a running command into
 * a failed fire — the fire's verdict is the exit status, the log is a courtesy.
 */
function openFireLog(logDir: string, record: ScheduleRecord, now: number): {
	append: (chunk: Buffer) => void;
	close: () => void;
} {
	let fd: number | null;
	try {
		mkdirSync(logDir, { recursive: true });
		const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
		const path = nextFreeSlot(join(logDir, `${record.id}-${stamp}.log`));
		fd = openSync(path, "wx");
	} catch {
		return { append: () => undefined, close: () => undefined };
	}
	let written = 0;
	let capped = false;
	return {
		append(chunk: Buffer) {
			if (fd === null) return;
			if (written >= MAX_LOG_BYTES) {
				if (!capped) {
					capped = true;
					try {
						writeSync(fd, LOG_CAP_MARKER);
					} catch {
						// Nothing left to do but stop; the exit verdict stands.
					}
				}
				return;
			}
			const room = MAX_LOG_BYTES - written;
			written += chunk.length;
			try {
				writeSync(fd, chunk.length > room ? chunk.subarray(0, room) : chunk);
			} catch {
				// Same: the log is best-effort, the fire is the truth.
			}
		},
		close() {
			if (fd === null) return;
			try {
				closeSync(fd);
			} catch {
				// An already-closed fd changes no verdict.
			}
			fd = null;
		},
	};
}

/**
 * The command runner. One fire: spawn in its own process group (detached), so
 * the kill reaches children of the shell; collect stderr for the error text;
 * optionally log; enforce the timeout. The promise always resolves to a
 * `FireResult` — even spawn's own failure arrives as a failed fire, never a
 * rejection, because the pump folds outcomes, not exceptions.
 */
export function createCommandRunner(options: CommandRunnerOptions = {}): FireRunners["runCommand"] {
	const spawnFn: SpawnLike = options.spawn ?? ((nodeSpawn as unknown) as SpawnLike);
	const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;

	return (record) =>
		new Promise<FireResult>((resolve) => {
			if (typeof record.command !== "string" || record.command === "") {
				resolve({ ok: false, error: "record has no command to run" });
				return;
			}
			const cwd = record.cwd || options.defaultProjectDir || options.fallbackCwd || process.cwd();

			let child: ChildProcess;
			try {
				child = spawnFn(record.command, { shell: true, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				resolve({ ok: false, error: messageFrom(error) });
				return;
			}

			let stderrText = "";
			let settled = false;
			let timedOut = false;
			const appendLog = options.logDir ? openFireLog(options.logDir, record, Date.now()) : undefined;
			child.stdout?.on("data", (chunk: Buffer) => appendLog?.append(chunk));
			child.stderr?.on("data", (chunk: Buffer) => {
				appendLog?.append(chunk);
				if (stderrText.length < MAX_ERROR_CHARS) {
					stderrText += chunk.toString("utf8").slice(0, MAX_ERROR_CHARS - stderrText.length);
				}
			});

			const killTree = (signal: NodeJS.Signals) => {
				try {
					if (child.pid !== undefined) process.kill(-child.pid, signal);
					else child.kill(signal);
				} catch {
					// Group already gone (or no permission): the direct kill is
					// the fallback, and a dead process needs neither.
					try {
						child.kill(signal);
					} catch {
						// Already dead.
					}
				}
			};

			const timer = setTimeout(() => {
				timedOut = true;
				killTree("SIGTERM");
				const grace = setTimeout(() => killTree("SIGKILL"), killGraceMs);
				grace.unref?.();
			}, timeoutMs);
			timer.unref?.();

			const finish = (result: FireResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				appendLog?.close();
				resolve(result);
			};

			child.on("error", (error) => finish({ ok: false, error: messageFrom(error) }));
			child.on("close", (code, signal) => {
				if (code === 0 && !timedOut) {
					finish({ ok: true });
					return;
				}
				const stderrTrimmed = stderrText.replace(/\s+$/, "");
				if (timedOut) {
					const base = `timed out after ${timeoutMs} ms`;
					finish({ ok: false, error: stderrTrimmed ? `${base}; stderr: ${stderrTrimmed}` : base });
					return;
				}
				if (stderrTrimmed) {
					finish({ ok: false, error: stderrTrimmed });
					return;
				}
				finish({ ok: false, error: signal ? `killed by ${signal}` : `exit code ${code}` });
			});
		});
}
