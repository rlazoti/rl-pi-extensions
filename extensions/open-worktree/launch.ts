import type { Config } from "./config.js";

/**
 * Turn the config and a chosen worktree into exactly one thing to run. Pure:
 * the implementation executes the plan, tests read it.
 */

export interface Target {
	/** The directory to open: the worktree, or the subdirectory of it Pi runs in. */
	dir: string;
	/** The worktree's root; `dir` when absent. */
	worktree?: string;
	branch?: string;
	/** The main worktree's path, i.e. the repository. */
	repo?: string;
}

export type LaunchPlan =
	/** Suspend Pi's screen and run `file args` in this terminal until it exits. */
	| { kind: "takeover"; file: string; args: string[]; cwd: string }
	/** Run `tmux <args>`; tmux starts the command in a new pane or window. */
	| { kind: "tmux"; args: string[]; cwd: string }
	/** Start `file args` detached and return at once (GUI clients). */
	| { kind: "background"; file: string; args: string[]; cwd: string };

/** POSIX single-quote a value so a shell reads it back verbatim. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

const PLACEHOLDER = /\{(dir|worktree|branch|repo)\}/;
const PLACEHOLDER_ERROR = "use a placeholder only as an argument or --option=value in a simple command (for example, emacsclient -n {dir})";

/** Quote data only where it will become a shell argument. Do not try to rewrite shell programs. */
export function expandCommand(template: string, target: Target): string | { error: string } {
	if (!PLACEHOLDER.test(template)) return template;
	const values: Record<string, string | undefined> = {
		dir: target.dir, worktree: target.worktree ?? target.dir, branch: target.branch, repo: target.repo,
	};
	const word = /(?:(--[A-Za-z0-9_-]+=)?(['"]?)\{(dir|worktree|branch|repo)\}\2|[A-Za-z0-9_./%+,:@={}~-]+|'[^'\\\r\n]*'|"[^"\\$`\r\n]*")(?=[ \t]|$)/y;
	const spaces = /[ \t]*/y;
	let command = "";
	let cursor = 0;
	let first = true;
	while (cursor < template.length) {
		spaces.lastIndex = cursor;
		command += spaces.exec(template)?.[0] ?? "";
		cursor = spaces.lastIndex;
		if (cursor === template.length) break;
		word.lastIndex = cursor;
		const match = word.exec(template);
		if (!match) return { error: PLACEHOLDER_ERROR };
		const [token, option, , name] = match;
		if (name && !first) command += `${option ?? ""}${shellQuote(values[name] ?? "")}`;
		else if (!PLACEHOLDER.test(token)) command += token;
		else return { error: PLACEHOLDER_ERROR };
		first = false;
		cursor = word.lastIndex;
	}
	return command;
}

export interface LaunchEnv {
	/** `$TMUX`: set when Pi runs inside tmux. */
	tmux?: string;
	/** `$TMUX_PANE`: Pi's own pane, so a split lands next to it. */
	tmuxPane?: string;
	/** `$SHELL`, used when the config names no shell. */
	shell?: string;
}

/**
 * Arguments that run `command` in the shell attached to Pi's own terminal
 * without job control.
 *
 * An interactive shell turns job control on: it moves itself into a process
 * group of its own and makes that group the terminal's foreground. When it
 * `exec`s its last command (zsh does for `-c 'et .'`) nothing is left to hand
 * the terminal back, so Pi returns as a background process and the first
 * terminal mode change stops it with SIGTTOU. zsh honours `+m` at startup;
 * bash ignores it there and only honours `set +m` inside the command. Any
 * other shell is passed through and left to the reclaim after takeover.
 */
export function takeoverShellArgs(shell: string, command: string, interactive: boolean): string[] {
	if (!interactive) return ["-c", command];
	const name = shell.slice(shell.lastIndexOf("/") + 1);
	if (name === "zsh") return ["+m", "-ic", command];
	if (name === "bash") return ["-ic", `set +m; ${command}`];
	return ["-ic", command];
}

export function planLaunch(config: Config, target: Target, env: LaunchEnv): LaunchPlan | { error: string } {
	const command = expandCommand(config.command, target);
	if (typeof command !== "string") return command;
	const cwd = target.dir;
	const shell = config.shell ?? (env.shell || "/bin/sh");
	// Interactive so aliases and functions from the rc files resolve: `et` is
	// an alias, which a plain `sh -c` would report as command not found.
	const args = [config.interactive ? "-ic" : "-c", command];
	// Only takeover shares Pi's terminal; a tmux pane is the shell's own
	// terminal and a detached start has none, so job control stays on there.
	if (config.mode === "takeover") return { kind: "takeover", file: shell, args: takeoverShellArgs(shell, command, config.interactive), cwd };
	if (config.mode === "background") return { kind: "background", file: shell, args, cwd };

	if (!env.tmux) {
		return { error: `mode ${config.mode} needs tmux, and Pi is not running inside tmux. Use mode takeover or background, or start Pi in tmux.` };
	}
	// tmux hands its command to its own default-shell with `-c`; wrap it so the
	// configured shell (and its rc files) runs it either way.
	const tmuxCommand = [shell, ...args].map(shellQuote).join(" ");
	const pane = env.tmuxPane ? ["-t", env.tmuxPane] : [];
	if (config.mode === "tmux-split") {
		const size = config.tmux.size ? ["-l", config.tmux.size] : [];
		const direction = config.tmux.split === "right" ? "-h" : "-v";
		return { kind: "tmux", args: ["split-window", direction, ...size, ...pane, "-c", cwd, tmuxCommand], cwd };
	}
	// `-a` with no `-t`: insert after the current window of the session `$TMUX`
	// names, which is Pi's while you are pressing the key in it. tmux refuses a
	// pane id as a window target ("can't specify pane here").
	return { kind: "tmux", args: ["new-window", "-a", "-c", cwd, tmuxCommand], cwd };
}
