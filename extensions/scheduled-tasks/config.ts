/**
 * Where the schedule file lives, and the settings that decide it.
 *
 * Everything here is a pure function of (environment, config file, cwd, home)
 * plus one reader, so the whole matrix is testable without a running Pi —
 * the shape `extensions/todos/config.ts` proves for task lists.
 *
 * The settings file is `~/.pi/agent/scheduled-tasks.json`, optional, hand-editable:
 *
 * | field               | default                              | rule                                    |
 * |---------------------|--------------------------------------|-----------------------------------------|
 * | `enabled`           | `true`                               | `false` = the loop never starts          |
 * | `intervalMs`        | `DEFAULT_TICK_INTERVAL_MS` (30 s)    | floor `MIN_TICK_INTERVAL_MS` (5 s)      |
 * | `storePath`         | `~/.pi/scheduled-tasks/tasks.json`   | overridden by `PI_SCHEDULED_TASKS`      |
 * | `defaultProjectDir` | none (the fire's session cwd wins)   | fallback cwd for command fires          |
 * | `notify`            | `"failures"`                         | `failures` \| `all` \| `none`           |
 * | `userQuietMs`       | `DEFAULT_USER_QUIET_MS` (30 s)       | ticks are skipped while quieter than this |
 *
 * A malformed file or field falls back to its default and adds one warning;
 * nothing here ever throws, because a typo in a settings file must not break
 * every session that opens it.
 *
 * `PI_SCHEDULED_TASKS` overrides the file's `storePath` and wins over it:
 *
 * | value         | store                                                    |
 * |---------------|----------------------------------------------------------|
 * | (unset)       | the config file's `storePath`, else the default          |
 * | `""` (empty)  | **store disabled** — tools refuse, the loop never starts |
 * | `/abs/x.json` | that file                                                |
 * | `./r.json`    | that file, resolved against the session cwd              |
 * | `~`           | the default store under the home directory               |
 * | `~/x.json`    | that file, under the home directory                      |
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Environment variable that overrides the store location. */
export const ENV_VAR = "PI_SCHEDULED_TASKS";

/** Floor for the pump tick interval: below this the loop is a busy-poll. */
export const MIN_TICK_INTERVAL_MS = 5_000;

/** Default pump tick interval. One locked file read per tick at this cadence. */
export const DEFAULT_TICK_INTERVAL_MS = 30_000;

/** Ticks are skipped while the session has heard no user input for this long. */
export const DEFAULT_USER_QUIET_MS = 30_000;

/** Who hears what: first failure of a streak, every fire, or silence. */
export const NOTIFY_POLICIES = ["failures", "all", "none"] as const;
export type NotifyPolicy = (typeof NOTIFY_POLICIES)[number];

/** The settings as the rest of the engine consumes them — every field present. */
export interface ScheduledTasksConfig {
	enabled: boolean;
	/** Pump tick interval, already clamped to at least {@link MIN_TICK_INTERVAL_MS}. */
	intervalMs: number;
	notify: NotifyPolicy;
	userQuietMs: number;
	/** Fallback cwd for command fires when the record carries none. */
	defaultProjectDir?: string;
}

/** What {@link loadScheduledConfig} answers: settings plus what went wrong. */
export interface LoadedConfig {
	config: ScheduledTasksConfig;
	/** One entry per malformed field (or one for the whole file), for `ui.notify`. */
	warnings: string[];
	/** The file's vetted `storePath`, when it set a usable one. */
	storePath?: string;
}

/** Where the settings file lives. Injected home keeps the tests hermetic. */
export function configFilePath(homeDir = homedir()): string {
	return join(homeDir, ".pi", "agent", "scheduled-tasks.json");
}

/** The store file when neither `PI_SCHEDULED_TASKS` nor the config names one. */
export function defaultStorePath(homeDir = homedir()): string {
	return join(homeDir, ".pi", "scheduled-tasks", "tasks.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read and validate `~/.pi/agent/scheduled-tasks.json`. Unreadable bytes, bad
 * JSON or a non-object top level yield the full defaults plus ONE warning
 * naming the file; a single bad field yields that field's default plus one
 * warning naming the field. Never throws: this file is edited by hand at 3am.
 */
export function loadScheduledConfig(
	homeDir = homedir(),
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): LoadedConfig {
	const path = configFilePath(homeDir);
	let parsed: unknown;
	try {
		parsed = JSON.parse(read(path));
	} catch (error) {
		const missing = error instanceof Error && "code" in error && (error as { code?: string }).code === "ENOENT";
		if (missing) return { config: defaulted(), warnings: [] };
		return {
			config: defaulted(),
			warnings: [`scheduled-tasks: could not read ${path}; using defaults.`],
		};
	}
	if (!isPlainObject(parsed)) {
		return {
			config: defaulted(),
			warnings: [`scheduled-tasks: ${path} is not a JSON object; using defaults.`],
		};
	}

	const config = defaulted();
	const warnings: string[] = [];

	if (parsed.enabled !== undefined) {
		if (typeof parsed.enabled === "boolean") config.enabled = parsed.enabled;
		else warnings.push(`scheduled-tasks: "enabled" must be true or false; using ${config.enabled}.`);
	}
	if (parsed.intervalMs !== undefined) {
		if (typeof parsed.intervalMs === "number" && Number.isFinite(parsed.intervalMs)) {
			if (parsed.intervalMs < MIN_TICK_INTERVAL_MS) {
				warnings.push(
					`scheduled-tasks: "intervalMs" ${parsed.intervalMs} is below the ${MIN_TICK_INTERVAL_MS} ms floor; using ${MIN_TICK_INTERVAL_MS}.`,
				);
				config.intervalMs = MIN_TICK_INTERVAL_MS;
			} else {
				config.intervalMs = parsed.intervalMs;
			}
		} else {
			warnings.push(`scheduled-tasks: "intervalMs" must be a number; using ${config.intervalMs}.`);
		}
	}
	if (parsed.notify !== undefined) {
		if (typeof parsed.notify === "string" && (NOTIFY_POLICIES as readonly string[]).includes(parsed.notify)) {
			config.notify = parsed.notify as NotifyPolicy;
		}
		else warnings.push(`scheduled-tasks: "notify" must be one of ${NOTIFY_POLICIES.join(", ")}; using "${config.notify}".`);
	}
	if (parsed.userQuietMs !== undefined) {
		if (typeof parsed.userQuietMs === "number" && Number.isFinite(parsed.userQuietMs)) {
			config.userQuietMs = Math.max(0, parsed.userQuietMs);
		} else {
			warnings.push(`scheduled-tasks: "userQuietMs" must be a number; using ${config.userQuietMs}.`);
		}
	}
	if (parsed.defaultProjectDir !== undefined) {
		if (typeof parsed.defaultProjectDir === "string" && parsed.defaultProjectDir.trim() !== "") {
			config.defaultProjectDir = expandPath(parsed.defaultProjectDir, process.cwd(), homeDir);
		} else {
			warnings.push(`scheduled-tasks: "defaultProjectDir" must be a non-empty string; ignored.`);
		}
	}
	const configStorePath = isStorePathLike(parsed.storePath) ? parsed.storePath : undefined;
	if (parsed.storePath !== undefined && configStorePath === undefined) {
		warnings.push(`scheduled-tasks: "storePath" must be a non-empty string; using the default store.`);
	}

	return { config, warnings, storePath: configStorePath };
}

function defaulted(): ScheduledTasksConfig {
	return {
		enabled: true,
		intervalMs: DEFAULT_TICK_INTERVAL_MS,
		notify: "failures",
		userQuietMs: DEFAULT_USER_QUIET_MS,
	};
}

function isStorePathLike(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/** `~` and `~/…` expand against home; a relative path resolves against cwd. */
function expandPath(value: string, cwd: string, home: string): string {
	const trimmed = value.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/")) return resolve(home, trimmed.slice(2));
	return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
}

/** Input for {@link resolveStorePath}; every part injectable so the matrix is pure. */
export interface StorePathInput {
	cwd: string;
	env?: Record<string, string | undefined>;
	/** The config file's `storePath`, if it set one. */
	configStorePath?: string;
	homeDir?: string;
}

/**
 * The store file for this session, or `null` when the store is disabled.
 * `PI_SCHEDULED_TASKS` wins over the config file; the empty string is the
 * documented disable switch (tools refuse with a message naming the variable,
 * and the pump never starts).
 */
export function resolveStorePath(input: StorePathInput): string | null {
	const env = input.env ?? process.env;
	const home = input.homeDir ?? env.HOME ?? homedir();
	const override = env[ENV_VAR];
	if (override !== undefined) {
		if (override.trim() === "") return null;
		// A lone `~` for the store names the default store file, not the home
		// directory — a directory there could never hold the array.
		if (override.trim() === "~") return defaultStorePath(home);
		return expandPath(override, input.cwd, home);
	}
	if (isStorePathLike(input.configStorePath)) return expandPath(input.configStorePath!, input.cwd, home);
	return defaultStorePath(home);
}

/** One place that answers both questions a session asks at startup. */
export interface SessionSettings {
	config: ScheduledTasksConfig;
	/** `null` = store disabled; tools refuse, the loop never starts. */
	storePath: string | null;
	warnings: string[];
}

/**
 * Read the config file and resolve the store, together, as pure functions of
 * (home, env, cwd, reader) so the implementation's startup branch is one call.
 * The config's `storePath` reaches {@link resolveStorePath} only when it is a
 * usable string; a malformed one is already warned about and dropped here.
 */
export function loadSessionSettings(input: {
	cwd: string;
	homeDir?: string;
	env?: Record<string, string | undefined>;
	read?: (path: string) => string;
}): SessionSettings {
	const home = input.homeDir ?? homedir();
	const { config, warnings, storePath: configStorePath } = loadScheduledConfig(home, input.read);
	return {
		config,
		warnings,
		storePath: resolveStorePath({ cwd: input.cwd, env: input.env, configStorePath, homeDir: home }),
	};
}
