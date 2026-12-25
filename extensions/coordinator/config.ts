import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_GUARDED_COMMANDS } from "./guard.js";
import type { CoordinatorConfig, LaunchMode, TerminalBackend, TerminalSetting } from "./types.js";

export { DEFAULT_GUARDED_COMMANDS };

export const CONFIG_FILE = "coordinator.json";

export const DEFAULT_MAX_RUNNING_CHILDREN = 3;
export const DEFAULT_CORRECTION_ROUNDS = 3;
export const DEFAULT_MAX_AUTOMATIC_MESSAGES = 10;
export const DEFAULT_LAUNCH_MODE: LaunchMode = "split";
export const DEFAULT_TERMINAL: TerminalSetting = "auto";
export const DEFAULT_REX_BINARY = "";
export const DEFAULT_CONFIRM_CHILD_STARTS = true;

/**
 * Silence a running, live-pane child tolerates before the advisory ` stalled`
 * tag appears. The value is derived, not invented: the largest healthy
 * transcript gap measured on real child sessions (419,744 ms) × safety
 * factor 2 = 839,488 ms, rounded up to a whole minute — see
 * `extensions/coordinator/docs/cadence-measurement.md` (lane cadence-measure,
 * coord-improvements T4). `0` disables the stall check entirely.
 */
export const DEFAULT_STALL_AFTER_MS = 840000;

/** Upper bound for `stallAfterMs` (24 h). Past that, use 0 to turn it off. */
export const MAX_ALLOWED_STALL_AFTER_MS = 86_400_000;

export const MAX_ALLOWED_RUNNING_CHILDREN = 20;
export const MAX_ALLOWED_ROUNDS = 20;
export const MAX_ALLOWED_AUTO_MESSAGES = 50;

export interface LoadedConfig {
	config: CoordinatorConfig;
	warnings: string[];
}

export function defaultBaseDir(home = homedir()): string {
	return join(home, ".pi", "coordinator");
}

export function defaultConfig(home = homedir()): CoordinatorConfig {
	return {
		maxRunningChildren: DEFAULT_MAX_RUNNING_CHILDREN,
		correctionRounds: DEFAULT_CORRECTION_ROUNDS,
		maxAutomaticMessages: DEFAULT_MAX_AUTOMATIC_MESSAGES,
		stallAfterMs: DEFAULT_STALL_AFTER_MS,
		launchMode: DEFAULT_LAUNCH_MODE,
		terminal: DEFAULT_TERMINAL,
		rexBinary: DEFAULT_REX_BINARY,
		confirmChildStarts: DEFAULT_CONFIRM_CHILD_STARTS,
		baseDir: defaultBaseDir(home),
		guardedCommands: [...DEFAULT_GUARDED_COMMANDS],
	};
}

export function configPath(agentDir: string): string {
	return join(agentDir, CONFIG_FILE);
}

function expandHome(raw: string, home: string): string {
	if (raw === "~") return home;
	if (raw.startsWith("~/")) return join(home, raw.slice(2));
	return raw;
}

/** The environment slice resolveTerminal reads. */
export interface TerminalEnv {
	TMUX?: string;
	REX_BLOCK?: string;
}

/**
 * Decide which terminal backend launches children. Pure: the caller passes the env slice.
 * An explicit setting always wins. With "auto", a non-empty TMUX picks tmux even when
 * REX_BLOCK is also set (tmux nested in Rex follows the pane the session lives in);
 * otherwise a non-empty REX_BLOCK picks rex; otherwise tmux (keeps the refusal path).
 */
export function resolveTerminal(terminal: TerminalSetting, env: TerminalEnv): TerminalBackend {
	if (terminal === "tmux" || terminal === "rex") return terminal;
	if (env.TMUX) return "tmux";
	if (env.REX_BLOCK) return "rex";
	return "tmux";
}

function parsePositiveInt(
	raw: unknown,
	field: string,
	fallback: number,
	max: number,
	warnings: string[],
): number {
	if (raw === undefined) return fallback;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > max) {
		warnings.push(`${field} must be an integer between 1 and ${max}; using default ${fallback}`);
		return fallback;
	}
	return raw;
}

/**
 * `stallAfterMs` differs from the positive-int fields: `0` is a valid,
 * documented value (it disables the stall check), so this reads the range
 * [0, MAX_ALLOWED_STALL_AFTER_MS] instead of rejecting it as parsePositiveInt does.
 */
function parseStallAfterMs(
	raw: unknown,
	field: string,
	fallback: number,
	warnings: string[],
): number {
	if (raw === undefined) return fallback;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_ALLOWED_STALL_AFTER_MS) {
		warnings.push(`${field} must be an integer between 0 and ${MAX_ALLOWED_STALL_AFTER_MS} (0 disables the stall tag); using default ${fallback}`);
		return fallback;
	}
	return raw;
}

export function parseConfig(
	raw: unknown,
	options: { home?: string; envBaseDir?: string } = {},
): LoadedConfig {
	const home = options.home ?? homedir();
	const defaults = defaultConfig(home);
	const warnings: string[] = [];

	let maxRunningChildren = defaults.maxRunningChildren;
	let correctionRounds = defaults.correctionRounds;
	let maxAutomaticMessages = defaults.maxAutomaticMessages;
	let stallAfterMs = defaults.stallAfterMs;
	let launchMode: LaunchMode = defaults.launchMode;
	let terminal: TerminalSetting = defaults.terminal;
	let rexBinary = defaults.rexBinary;
	let confirmChildStarts = defaults.confirmChildStarts;
	let baseDir = defaults.baseDir;
	let guardedCommands: string[] = [...defaults.guardedCommands];

	if (raw !== undefined && raw !== null) {
		if (typeof raw !== "object" || Array.isArray(raw)) {
			warnings.push("coordinator.json must be a JSON object; using defaults");
		} else {
			const obj = raw as Record<string, unknown>;
			maxRunningChildren = parsePositiveInt(
				obj.maxRunningChildren,
				"maxRunningChildren",
				defaults.maxRunningChildren,
				MAX_ALLOWED_RUNNING_CHILDREN,
				warnings,
			);
			correctionRounds = parsePositiveInt(
				obj.correctionRounds,
				"correctionRounds",
				defaults.correctionRounds,
				MAX_ALLOWED_ROUNDS,
				warnings,
			);
			maxAutomaticMessages = parsePositiveInt(
				obj.maxAutomaticMessages,
				"maxAutomaticMessages",
				defaults.maxAutomaticMessages,
				MAX_ALLOWED_AUTO_MESSAGES,
				warnings,
			);
			stallAfterMs = parseStallAfterMs(
				obj.stallAfterMs,
				"stallAfterMs",
				defaults.stallAfterMs,
				warnings,
			);
			if (obj.launchMode !== undefined) {
				if (obj.launchMode === "split" || obj.launchMode === "window") {
					launchMode = obj.launchMode;
				} else {
					warnings.push(`launchMode must be "split" or "window"; using default "${defaults.launchMode}"`);
				}
			}
			if (obj.terminal !== undefined) {
				if (obj.terminal === "auto" || obj.terminal === "tmux" || obj.terminal === "rex") {
					terminal = obj.terminal;
				} else {
					warnings.push(`terminal must be "auto", "tmux" or "rex"; using default "${defaults.terminal}"`);
				}
			}
			if (obj.rexBinary !== undefined) {
				if (typeof obj.rexBinary === "string") {
					rexBinary = obj.rexBinary.trim();
				} else {
					warnings.push(`rexBinary must be a string; using default "${defaults.rexBinary}"`);
				}
			}
			if (obj.confirmChildStarts !== undefined) {
				if (typeof obj.confirmChildStarts === "boolean") {
					confirmChildStarts = obj.confirmChildStarts;
				} else {
					warnings.push("confirmChildStarts must be a boolean; using default true");
				}
			}
			if (obj.baseDir !== undefined) {
				if (typeof obj.baseDir === "string" && obj.baseDir.trim().length > 0) {
					const expanded = expandHome(obj.baseDir.trim(), home);
					if (isAbsolute(expanded)) {
						baseDir = resolve(expanded);
					} else {
						warnings.push(`baseDir must be an absolute path; using default ${defaults.baseDir}`);
					}
				} else {
					warnings.push(`baseDir must be a non-empty string; using default ${defaults.baseDir}`);
				}
			}
			if (obj.guardedCommands !== undefined) {
				if (Array.isArray(obj.guardedCommands)) {
					const seen = new Set<string>();
					const valid: string[] = [];
					for (const item of obj.guardedCommands) {
						if (typeof item === "string" && item.trim().length > 0) {
							const normalized = item.trim().replace(/\s+/g, " ");
							if (!seen.has(normalized)) {
								seen.add(normalized);
								valid.push(normalized);
							}
						} else {
							warnings.push("guardedCommands entries must be non-empty strings; skipping invalid entry");
						}
					}
					guardedCommands = valid;
				} else {
					warnings.push("guardedCommands must be an array of strings; using default list");
				}
			} else if (obj.extraRemoteWriteCommands !== undefined) {
				// Backward compatibility: merge legacy extraRemoteWriteCommands onto defaults.
				if (Array.isArray(obj.extraRemoteWriteCommands)) {
					const seen = new Set<string>(DEFAULT_GUARDED_COMMANDS);
					const merged = [...DEFAULT_GUARDED_COMMANDS];
					for (const item of obj.extraRemoteWriteCommands) {
						if (typeof item === "string" && item.trim().length > 0) {
							const normalized = item.trim().replace(/\s+/g, " ");
							if (!seen.has(normalized)) {
								seen.add(normalized);
								merged.push(normalized);
							}
						} else {
							warnings.push("extraRemoteWriteCommands entries must be non-empty strings; skipping invalid entry");
						}
					}
					guardedCommands = merged;
				} else {
					warnings.push("extraRemoteWriteCommands must be an array of strings; using default list");
				}
			}
		}
	}

	const envDir = options.envBaseDir?.trim();
	if (envDir) {
		const expanded = expandHome(envDir, home);
		if (isAbsolute(expanded)) {
			baseDir = resolve(expanded);
		} else {
			warnings.push(`PI_COORDINATOR_DIR must be an absolute path; ignoring "${envDir}"`);
		}
	}

	return {
		config: {
			maxRunningChildren,
			correctionRounds,
			maxAutomaticMessages,
			stallAfterMs,
			launchMode,
			terminal,
			rexBinary,
			confirmChildStarts,
			baseDir,
			guardedCommands,
		},
		warnings,
	};
}

export function loadConfig(
	filePath: string,
	options: {
		home?: string;
		envBaseDir?: string;
		read?: (path: string) => string;
	} = {},
): LoadedConfig {
	const read = options.read ?? ((p: string) => readFileSync(p, "utf8"));
	let text: string;
	try {
		text = read(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") {
			return parseConfig(undefined, options);
		}
		const fallback = parseConfig(undefined, options);
		fallback.warnings.push(`Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
		return fallback;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const fallback = parseConfig(undefined, options);
		fallback.warnings.push(
			`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}; using defaults`,
		);
		return fallback;
	}

	return parseConfig(parsed, options);
}

/**
 * Atomically persist coordinator settings to disk (temp file + fsync + rename).
 */
export function saveConfig(filePath: string, config: CoordinatorConfig): void {
	const payload = {
		maxRunningChildren: config.maxRunningChildren,
		correctionRounds: config.correctionRounds,
		maxAutomaticMessages: config.maxAutomaticMessages,
		stallAfterMs: config.stallAfterMs,
		launchMode: config.launchMode,
		terminal: config.terminal,
		rexBinary: config.rexBinary,
		confirmChildStarts: config.confirmChildStarts,
		baseDir: config.baseDir,
		guardedCommands: config.guardedCommands,
	};
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	const fd = openSync(tmpPath, "wx");
	try {
		writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmpPath, filePath);
}

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function validateProjectName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
	const name = raw.trim().toLowerCase();
	if (!name) {
		return { ok: false, error: "Project name is required." };
	}
	if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("..")) {
		return { ok: false, error: `Invalid project name "${raw}": path separators and ".." are not allowed.` };
	}
	if (!VALID_SLUG_RE.test(name)) {
		return {
			ok: false,
			error: `Invalid project name "${raw}": use 1 to 64 lowercase letters, digits, ".", "_" or "-".`,
		};
	}
	return { ok: true, name };
}

export function validateChildName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
	const name = raw.trim().toLowerCase();
	if (!name) {
		return { ok: false, error: "Child name is required." };
	}
	if (name === "coordinator") {
		return { ok: false, error: 'Child name "coordinator" is reserved.' };
	}
	if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("..")) {
		return { ok: false, error: `Invalid child name "${raw}": path separators and ".." are not allowed.` };
	}
	if (!VALID_SLUG_RE.test(name)) {
		return {
			ok: false,
			error: `Invalid child name "${raw}": use 1 to 64 lowercase letters, digits, ".", "_" or "-".`,
		};
	}
	return { ok: true, name };
}

export function resolveProjectDir(
	projectName: string,
	baseDir: string,
): { ok: true; name: string; projectDir: string } | { ok: false; error: string } {
	const checked = validateProjectName(projectName);
	if (!checked.ok) return checked;
	const projectDir = resolve(baseDir, checked.name);
	const resolvedBase = resolve(baseDir);
	if (!projectDir.startsWith(`${resolvedBase}/`)) {
		return { ok: false, error: `Project path escapes base directory: ${projectDir}` };
	}
	return { ok: true, name: checked.name, projectDir };
}
