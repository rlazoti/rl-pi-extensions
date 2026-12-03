import type { Config } from "./config.js";

/**
 * Turn the config and a chosen worktree into exactly one thing to run. Pure:
 * the implementation executes the plan, tests read it.
 */

export interface Target {
	dir: string;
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

/**
 * Substitute `{dir}`, `{branch}`, `{repo}` with shell-quoted values. Unknown
 * names are left alone, so a command with literal braces keeps working. A
 * placeholder with no value (detached HEAD has no branch) becomes `''`.
 */
export function expandCommand(template: string, target: Target): string {
	const values: Record<string, string | undefined> = { dir: target.dir, branch: target.branch, repo: target.repo };
	return template.replace(/\{(dir|branch|repo)\}/g, (_match, name: string) => shellQuote(values[name] ?? ""));
}

export interface LaunchEnv {
	/** `$TMUX`: set when Pi runs inside tmux. */
	tmux?: string;
	/** `$TMUX_PANE`: Pi's own pane, so a split lands next to it. */
	tmuxPane?: string;
	/** `$SHELL`, used when the config names no shell. */
	shell?: string;
}

export function planLaunch(config: Config, target: Target, env: LaunchEnv): LaunchPlan | { error: string } {
	const command = expandCommand(config.command, target);
	const cwd = target.dir;
	const shell = config.shell ?? (env.shell || "/bin/sh");
	// Interactive so aliases and functions from the rc files resolve: `et` is
	// an alias, which a plain `sh -c` would report as command not found.
	const args = [config.interactive ? "-ic" : "-c", command];
	if (config.mode === "takeover") return { kind: "takeover", file: shell, args, cwd };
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
