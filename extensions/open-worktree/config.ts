import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `~/.pi/agent/open-worktree.json`. Every field is optional; a missing file
 * is the defaults, and a bad field falls back to its default with one warning
 * naming what was wrong, so a typo never breaks the session.
 */

export const MODES = ["takeover", "tmux-split", "tmux-window", "background"] as const;
export type Mode = (typeof MODES)[number];

export const SPLITS = ["right", "below"] as const;
export type Split = (typeof SPLITS)[number];

export interface Config {
	/** Shell command run in the worktree. Simple commands can use `{dir}`, `{worktree}`, `{branch}`, and `{repo}` as arguments. */
	command: string;
	/** Shell command `/inspect-changes` runs, to review a worktree's changes. Same placeholders and working directory as `command`. */
	changesCommand: string;
	mode: Mode;
	/** Shell that runs `command`. Unset: `$SHELL`, else /bin/sh. */
	shell?: string;
	/** Run the shell interactively (`-ic`) so rc-file aliases and functions resolve. */
	interactive: boolean;
	tmux: {
		/** Where the new pane goes relative to Pi's pane in `tmux-split` mode. */
		split: Split;
		/** tmux `-l` value, e.g. "50%" or "80". Omitted when unset. */
		size?: string;
	};
}

export const DEFAULT_CONFIG: Config = {
	command: "et .",
	changesCommand: "et --eval '(magit-status)'",
	mode: "takeover",
	interactive: true,
	tmux: { split: "right" },
};

export const CONFIG_FILE = "open-worktree.json";

export function configPath(agentDir: string): string {
	return join(agentDir, CONFIG_FILE);
}

export interface Loaded {
	config: Config;
	/** Set when the file exists but something in it was ignored. */
	warning?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate parsed JSON. Pure. */
export function parseConfig(raw: unknown): Loaded {
	if (!isRecord(raw)) return { config: DEFAULT_CONFIG, warning: "the file is not a JSON object; using defaults" };
	const problems: string[] = [];
	const config: Config = { ...DEFAULT_CONFIG, tmux: { ...DEFAULT_CONFIG.tmux } };

	if (raw.command !== undefined) {
		if (typeof raw.command === "string" && raw.command.trim() !== "") config.command = raw.command;
		else problems.push("`command` must be a non-empty string");
	}
	if (raw.changesCommand !== undefined) {
		if (typeof raw.changesCommand === "string" && raw.changesCommand.trim() !== "") config.changesCommand = raw.changesCommand;
		else problems.push("`changesCommand` must be a non-empty string");
	}
	if (raw.mode !== undefined) {
		if (typeof raw.mode === "string" && (MODES as readonly string[]).includes(raw.mode)) config.mode = raw.mode as Mode;
		else problems.push(`\`mode\` must be one of ${MODES.join(", ")}`);
	}
	if (raw.shell !== undefined) {
		if (typeof raw.shell === "string" && raw.shell.startsWith("/")) config.shell = raw.shell;
		else problems.push("`shell` must be an absolute path, e.g. \"/bin/zsh\"");
	}
	if (raw.interactive !== undefined) {
		if (typeof raw.interactive === "boolean") config.interactive = raw.interactive;
		else problems.push("`interactive` must be true or false");
	}
	if (raw.tmux !== undefined) {
		if (!isRecord(raw.tmux)) {
			problems.push("`tmux` must be an object");
		} else {
			const { split, size } = raw.tmux;
			if (split !== undefined) {
				if (typeof split === "string" && (SPLITS as readonly string[]).includes(split)) config.tmux.split = split as Split;
				else problems.push(`\`tmux.split\` must be one of ${SPLITS.join(", ")}`);
			}
			if (size !== undefined) {
				const text = typeof size === "number" ? String(size) : size;
				if (typeof text === "string" && /^[1-9][0-9]*%?$/.test(text)) config.tmux.size = text;
				else problems.push("`tmux.size` must be a number of cells or a percentage like \"50%\"");
			}
		}
	}
	return problems.length > 0 ? { config, warning: `${problems.join("; ")} (using the default for each)` } : { config };
}

/** Read and validate the file. A missing file is the defaults, silently. */
export function loadConfig(path: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): Loaded {
	let text: string;
	try {
		text = read(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: DEFAULT_CONFIG };
		return { config: DEFAULT_CONFIG, warning: `could not read ${path}: ${(error as Error).message}; using defaults` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { config: DEFAULT_CONFIG, warning: `${path} is not valid JSON (${(error as Error).message}); using defaults` };
	}
	const loaded = parseConfig(parsed);
	return loaded.warning ? { ...loaded, warning: `${path}: ${loaded.warning}` } : loaded;
}
