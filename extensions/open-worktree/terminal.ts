import { spawnSync, type SpawnSyncReturns } from "node:child_process";

/**
 * Take the terminal back after a takeover command, before Pi touches it.
 *
 * A program run in Pi's terminal can leave another process group in the
 * terminal's foreground: an interactive shell with job control that `exec`s
 * its last command does exactly that. Pi is then a background process, and
 * its first terminal mode change (`tui.start()`) stops it with SIGTTOU, which
 * drops the user at their shell with Pi suspended.
 *
 * Node has no `tcsetpgrp`, so a short perl program does it. perl ships with
 * macOS and nearly every Linux. It inherits Pi's process group and terminal,
 * ignores SIGTTOU (POSIX lets a background process take the terminal then),
 * and hands the foreground to its own group, which is Pi's.
 */

export type ReclaimOutcome =
	/** Pi's group already owned the terminal: nothing was done. */
	| "owned"
	/** Another group owned it and Pi's group owns it now. */
	| "reclaimed"
	/** stdin is not a terminal, so there is nothing to own. */
	| "not-a-terminal"
	/** The attempt ran and Pi still does not own the terminal. */
	| "failed"
	/** perl could not be run, so ownership is unknown. */
	| "unavailable";

export const RECLAIM_SCRIPT = [
	"use POSIX ();",
	"$SIG{TTOU} = 'IGNORE';",
	"my $own = getpgrp();",
	"my $fg = POSIX::tcgetpgrp(0);",
	"exit 4 unless defined $fg && $fg > 0;",
	"exit 0 if $fg == $own;",
	"POSIX::tcsetpgrp(0, $own) or exit 2;",
	"exit(POSIX::tcgetpgrp(0) == $own ? 1 : 3);",
].join(" ");

const OUTCOMES: Record<number, ReclaimOutcome> = { 0: "owned", 1: "reclaimed", 2: "failed", 3: "failed", 4: "not-a-terminal" };

export type SpawnSyncFn = (file: string, args: string[], options: { stdio: ["inherit", "ignore", "ignore"]; timeout: number }) => Pick<SpawnSyncReturns<Buffer>, "status" | "error">;

/** Pure mapping from how the perl run ended to what it means. */
export function outcomeOf(result: { status: number | null; error?: Error }): ReclaimOutcome {
	if (result.error || result.status === null) return "unavailable";
	return OUTCOMES[result.status] ?? "failed";
}

export function reclaimTerminal(isTTY: boolean, run: SpawnSyncFn = spawnSync as SpawnSyncFn): ReclaimOutcome {
	if (!isTTY) return "not-a-terminal";
	// stdin inherited: fd 0 is the terminal to reclaim. Not detached, so the
	// child stays in Pi's process group and `getpgrp()` names Pi's group.
	return outcomeOf(run("perl", ["-e", RECLAIM_SCRIPT], { stdio: ["inherit", "ignore", "ignore"], timeout: 5000 }));
}

/** Printed before Pi redraws when it could not take the terminal back. */
export const LOST_TERMINAL_HINT =
	"\nopen-worktree: Pi could not take the terminal back from the command it ran.\n" +
	"If your shell says Pi was suspended, type `fg` to return to it.\n";
