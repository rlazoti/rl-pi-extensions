/**
 * All tmux and git worktree launch code lives in this single file so moving off
 * tmux later requires editing only this module.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { shellQuote } from "../open-worktree/launch.js";
import type { LaunchMode } from "./types.js";

/**
 * Env vars cleared before spawning any child or reopened Pi window.
 * A tmux server started from a Pi shell leaks sibling process-role markers into
 * new windows; clearing them keeps extensions active and stops parent roles leaking.
 */
export const UNSET_ENV_VARS = [
	"TSB_PROCESS_ROLE",
	"PI_SESSION_ATTENTION_PROCESS_ROLE",
	"PI_COORD_ROLE",
	"PI_COORD_PROJECT",
	"PI_COORD_PROJECT_NAME",
	"PI_COORD_CHILD",
] as const;

export const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export type CommandRunner = (
	file: string,
	args: string[],
	options?: { cwd?: string; timeoutMs?: number },
) => string;

export const defaultCommandRunner: CommandRunner = (file, args, options) =>
	execFileSync(file, args, {
		cwd: options?.cwd,
		timeout: options?.timeoutMs ?? 30000,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

/**
 * Hard cap for a single liveness-probe exec (`tmux list-panes`, `rex block ls`).
 * A wedged server must stall the coordinator for at most this many
 * milliseconds, not the runner's 30 000 ms default. Launch, close, and git
 * execs keep their own timeouts; the cap rides on probe calls only.
 */
export const PROBE_TIMEOUT_MS = 1500;

/**
 * Tri-state answer from one batched liveness probe, shared by both backends
 * (`probeTmuxPanes` in this file, `probeRexBlocks` in rex-launcher.ts).
 *
 * - `{ ok: true; ids }` — the host answered authoritatively and exactly these
 *   pane/block ids are alive. An id missing from `ids` is *absent*.
 * - `{ ok: false }` — no answer: the runner threw for any reason (timeout,
 *   missing binary, nonzero exit, signal) or, for rex, the reply was not a
 *   parseable blocks list. This is *unknown* — never evidence of absence.
 */
export type ProbeResult = { ok: true; ids: Set<string> } | { ok: false };

export function isInsideTmux(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.TMUX && env.TMUX.trim().length > 0);
}

export interface PrepareWorktreeParams {
	worktreePath: string;
	baseSha: string;
	createFromRepo?: string;
}

export interface PrepareWorktreeResult {
	ok: true;
	worktreePath: string;
	headSha: string;
	created: boolean;
}

export function prepareWorktree(
	params: PrepareWorktreeParams,
	run: CommandRunner = defaultCommandRunner,
): PrepareWorktreeResult | { ok: false; error: string } {
	const baseSha = params.baseSha.trim().toLowerCase();
	if (!FULL_SHA_RE.test(baseSha)) {
		return { ok: false, error: `base_sha must be a full 40-character commit SHA (got "${params.baseSha}").` };
	}

	const target = resolve(params.worktreePath);

	if (existsSync(target)) {
		let headSha: string;
		try {
			headSha = run("git", ["-C", target, "rev-parse", "HEAD"]).trim().toLowerCase();
		} catch (error) {
			return {
				ok: false,
				error: `Worktree "${target}" is not a readable git checkout: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (headSha !== baseSha) {
			return {
				ok: false,
				error: `Worktree "${target}" is at ${headSha}, expected base_sha ${baseSha}.`,
			};
		}
		return {
			ok: true,
			worktreePath: target,
			headSha,
			created: false,
		};
	}

	if (!params.createFromRepo) {
		return {
			ok: false,
			error: `Worktree "${target}" does not exist. Create it first or pass create_from_repo to create a detached git worktree.`,
		};
	}

	const sourceRepo = resolve(params.createFromRepo);
	try {
		const repoRoot = run("git", ["-C", sourceRepo, "rev-parse", "--show-toplevel"]);
		mkdirSync(dirname(target), { recursive: true });
		run("git", ["-C", repoRoot, "worktree", "add", "--detach", target, baseSha], { timeoutMs: 60000 });
		const headSha = run("git", ["-C", target, "rev-parse", "HEAD"]).trim().toLowerCase();
		if (headSha !== baseSha) {
			return {
				ok: false,
				error: `Created worktree "${target}" landed on ${headSha}, expected ${baseSha}.`,
			};
		}
		return {
			ok: true,
			worktreePath: target,
			headSha,
			created: true,
		};
	} catch (error) {
		return {
			ok: false,
			error: `Failed to create git worktree "${target}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export interface FreshLaunchSpec {
	projectName: string;
	projectDir: string;
	childName: string;
	sessionName: string;
	initialPrompt: string;
	model?: string;
	thinking?: string;
	piBin?: string;
}

export interface ReopenLaunchSpec {
	sessionFile: string;
	piBin?: string;
}

export function buildFreshChildCommand(spec: FreshLaunchSpec): string {
	const parts: string[] = ["env"];
	for (const key of UNSET_ENV_VARS) {
		parts.push("-u", key);
	}
	parts.push(
		"PI_COORD_ROLE=child",
		`PI_COORD_PROJECT=${resolve(spec.projectDir)}`,
		`PI_COORD_PROJECT_NAME=${spec.projectName}`,
		`PI_COORD_CHILD=${spec.childName}`,
		spec.piBin ?? "pi",
		"--name",
		spec.sessionName,
	);
	if (spec.model?.trim()) {
		parts.push("--model", spec.model.trim());
	}
	if (spec.thinking?.trim()) {
		parts.push("--thinking", spec.thinking.trim());
	}
	parts.push("--", spec.initialPrompt);
	return parts.map(shellQuote).join(" ");
}

export function buildReopenChildCommand(spec: ReopenLaunchSpec): string {
	const parts: string[] = ["env"];
	for (const key of UNSET_ENV_VARS) {
		parts.push("-u", key);
	}
	parts.push(spec.piBin ?? "pi", "--session", resolve(spec.sessionFile));
	return parts.map(shellQuote).join(" ");
}

export function buildTmuxNewWindowArgs(params: {
	windowName: string;
	cwd: string;
	command: string;
	targetSession?: string;
}): string[] {
	const args = ["new-window", "-d", "-P", "-F", "#{window_id} #{pane_id}"];
	if (params.targetSession) {
		args.push("-t", params.targetSession);
	}
	args.push("-n", params.windowName.slice(0, 40), "-c", resolve(params.cwd), params.command);
	return args;
}

export function buildTmuxSplitPaneArgs(params: {
	cwd: string;
	command: string;
	targetPane?: string;
}): string[] {
	const args = ["split-window", "-d", "-h", "-P", "-F", "#{window_id} #{pane_id}"];
	if (params.targetPane) {
		args.push("-t", params.targetPane);
	}
	args.push("-c", resolve(params.cwd), params.command);
	return args;
}

export interface LaunchedWindow {
	windowId: string;
	paneId: string;
}

export function openTmuxWindow(
	params: {
		windowName: string;
		cwd: string;
		command: string;
		targetSession?: string;
		tmuxSocket?: string;
	},
	run: CommandRunner = defaultCommandRunner,
): LaunchedWindow {
	const baseArgs = params.tmuxSocket ? ["-L", params.tmuxSocket] : [];
	const out = run("tmux", [...baseArgs, ...buildTmuxNewWindowArgs(params)], { cwd: params.cwd });
	const [windowId = "", paneId = ""] = out.trim().split(/\s+/);
	if (!windowId || !paneId) {
		throw new Error(`Unexpected tmux new-window output: "${out}"`);
	}
	return { windowId, paneId };
}

export function openTmuxSplitPane(
	params: {
		windowName: string;
		cwd: string;
		command: string;
		targetPane?: string;
		tmuxSocket?: string;
	},
	run: CommandRunner = defaultCommandRunner,
): LaunchedWindow {
	const baseArgs = params.tmuxSocket ? ["-L", params.tmuxSocket] : [];
	const out = run("tmux", [...baseArgs, ...buildTmuxSplitPaneArgs(params)], { cwd: params.cwd });
	const [windowId = "", paneId = ""] = out.trim().split(/\s+/);
	if (!windowId || !paneId) {
		throw new Error(`Unexpected tmux split-window output: "${out}"`);
	}
	// Best-effort: label the pane and keep the coordinator tall on the left with children stacked right.
	try {
		run("tmux", [...baseArgs, "select-pane", "-t", paneId, "-T", params.windowName.slice(0, 40)]);
	} catch {
		// Pane title is optional.
	}
	try {
		run("tmux", [...baseArgs, "select-layout", "-t", windowId, "main-vertical"]);
	} catch {
		// Layout is optional.
	}
	return { windowId, paneId };
}

export function openTmuxTarget(
	params: {
		mode: LaunchMode;
		windowName: string;
		cwd: string;
		command: string;
		targetPane?: string;
		targetSession?: string;
		tmuxSocket?: string;
	},
	run: CommandRunner = defaultCommandRunner,
): LaunchedWindow {
	if (params.mode === "window") {
		return openTmuxWindow(params, run);
	}
	return openTmuxSplitPane(params, run);
}

/**
 * One `tmux list-panes -a -F "#{pane_id}"` exec answers for every pane at
 * once, capped at {@link PROBE_TIMEOUT_MS}. A runner that throws for any
 * reason yields `{ ok: false }` (unknown); returned text always parses to a
 * set (empty output is an authoritative "no panes"). Membership in `ids` is
 * exact: a prefix or an extension of an id does not match.
 */
export function probeTmuxPanes(
	options: { tmuxSocket?: string; run?: CommandRunner } = {},
): ProbeResult {
	const run = options.run ?? defaultCommandRunner;
	const baseArgs = options.tmuxSocket ? ["-L", options.tmuxSocket] : [];
	try {
		const out = run("tmux", [...baseArgs, "list-panes", "-a", "-F", "#{pane_id}"], {
			timeoutMs: PROBE_TIMEOUT_MS,
		});
		return {
			ok: true,
			ids: new Set(
				out
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean),
			),
		};
	} catch {
		return { ok: false };
	}
}

export function isTmuxPaneAlive(
	paneId: string | null | undefined,
	options: { tmuxSocket?: string; run?: CommandRunner } = {},
): boolean {
	if (!paneId) return false;
	const result = probeTmuxPanes(options);
	return result.ok && result.ids.has(paneId);
}

export function closeTmuxPane(
	paneId: string | null | undefined,
	options: {
		windowId?: string | null;
		rebalance?: boolean;
		selfPaneId?: string | null;
		tmuxSocket?: string;
		run?: CommandRunner;
	} = {},
): boolean {
	if (!paneId) return false;
	const selfPane = options.selfPaneId !== undefined ? options.selfPaneId : (process.env.TMUX_PANE ?? null);
	if (selfPane && paneId === selfPane) {
		return false;
	}
	const run = options.run ?? defaultCommandRunner;
	if (!isTmuxPaneAlive(paneId, { tmuxSocket: options.tmuxSocket, run })) {
		return false;
	}
	const baseArgs = options.tmuxSocket ? ["-L", options.tmuxSocket] : [];
	try {
		run("tmux", [...baseArgs, "kill-pane", "-t", paneId]);
	} catch {
		return false;
	}
	if (options.rebalance && options.windowId) {
		try {
			run("tmux", [...baseArgs, "select-layout", "-t", options.windowId, "main-vertical"]);
		} catch {
			// Layout rebalance is best-effort.
		}
	}
	return true;
}

export interface WorktreeRemovalInspection {
	exists: boolean;
	/** False for read-only worktrees, primary repo checkouts, or non-git dirs (never removable). */
	eligible: boolean;
	/** True only when clean and no unpushed or unmerged detached commits exist. */
	safe: boolean;
	repoRoot: string | null;
	mainRepoRoot: string | null;
	reasons: string[];
}

export function inspectWorktreeForRemoval(
	params: { worktreePath: string; baseSha?: string | null; readOnly?: boolean },
	run: CommandRunner = defaultCommandRunner,
): WorktreeRemovalInspection {
	const target = resolve(params.worktreePath);
	if (params.readOnly) {
		return {
			exists: existsSync(target),
			eligible: false,
			safe: false,
			repoRoot: null,
			mainRepoRoot: null,
			reasons: ["read-only shared worktree"],
		};
	}

	if (!existsSync(target)) {
		return {
			exists: false,
			eligible: false,
			safe: true,
			repoRoot: null,
			mainRepoRoot: null,
			reasons: ["already absent"],
		};
	}

	let repoRoot: string;
	let gitDir: string;
	let gitCommonDir: string;
	try {
		repoRoot = resolve(run("git", ["-C", target, "rev-parse", "--show-toplevel"]));
		gitDir = resolve(target, run("git", ["-C", target, "rev-parse", "--git-dir"]));
		gitCommonDir = resolve(target, run("git", ["-C", target, "rev-parse", "--git-common-dir"]));
	} catch {
		return {
			exists: true,
			eligible: false,
			safe: false,
			repoRoot: null,
			mainRepoRoot: null,
			reasons: ["not a readable git worktree"],
		};
	}

	if (gitDir === gitCommonDir) {
		return {
			exists: true,
			eligible: false,
			safe: false,
			repoRoot,
			mainRepoRoot: repoRoot,
			reasons: ["primary repository checkout is never deleted"],
		};
	}

	const mainRepoRoot = dirname(gitCommonDir);
	const reasons: string[] = [];

	// 1. Check dirty / untracked files
	try {
		const statusOut = run("git", ["-C", repoRoot, "status", "--porcelain"]);
		const dirtyLines = statusOut
			.split("\n")
			.map((l) => l.trimEnd())
			.filter(Boolean);
		if (dirtyLines.length > 0) {
			reasons.push(`${dirtyLines.length} uncommitted or untracked file(s)`);
		}
	} catch {
		reasons.push("could not inspect git status");
	}

	// 2. Check unpushed or detached unmerged commits
	let headSha = "";
	let branchName: string | null = null;
	try {
		headSha = run("git", ["-C", repoRoot, "rev-parse", "HEAD"]).trim().toLowerCase();
		const abbrev = run("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"]).trim();
		branchName = abbrev && abbrev !== "HEAD" ? abbrev : null;
	} catch {
		reasons.push("could not read HEAD");
	}

	const cleanBase = params.baseSha?.trim().toLowerCase() || null;
	if (headSha && (!cleanBase || headSha !== cleanBase)) {
		if (branchName) {
			let checkedUpstream = false;
			try {
				const ahead = Number.parseInt(run("git", ["-C", repoRoot, "rev-list", "--count", "@{u}..HEAD"]), 10) || 0;
				checkedUpstream = true;
				if (ahead > 0) {
					reasons.push(`${ahead} unpushed commit(s) on ${branchName}`);
				}
			} catch {
				checkedUpstream = false;
			}
			if (!checkedUpstream) {
				let onRemote = false;
				try {
					onRemote =
						run("git", ["-C", repoRoot, "for-each-ref", "--contains", headSha, "refs/remotes"]).trim().length > 0;
				} catch {
					onRemote = false;
				}
				if (!onRemote) {
					let ahead = 1;
					if (cleanBase) {
						try {
							ahead =
								Number.parseInt(run("git", ["-C", repoRoot, "rev-list", "--count", `${cleanBase}..HEAD`]), 10) || 1;
						} catch {
							ahead = 1;
						}
					}
					reasons.push(`${ahead} unpushed commit(s) on local branch ${branchName}`);
				}
			}
		} else {
			// Detached HEAD: safe only if commit is already reachable from a real local or remote branch ref.
			let onAnyBranch = false;
			try {
				onAnyBranch =
					run("git", ["-C", repoRoot, "for-each-ref", "--contains", headSha, "refs/heads", "refs/remotes"]).trim()
						.length > 0;
			} catch {
				onAnyBranch = false;
			}
			if (!onAnyBranch) {
				// The coordinator merges lanes with `git cherry-pick -n` + a fresh commit, which lands
				// identical content under a different SHA. Before calling a detached commit lost work,
				// ask `git cherry` whether its patches are already on the main repo's current branch.
				let equivalenceChecked = false;
				let upstreamBranch: string | null = null;
				try {
					upstreamBranch = run("git", ["-C", mainRepoRoot, "symbolic-ref", "--short", "HEAD"]).trim() || null;
				} catch {
					upstreamBranch = null;
				}
				if (upstreamBranch) {
					try {
						const cherryOut = run("git", ["-C", repoRoot, "cherry", upstreamBranch, headSha]);
						const plusCount = cherryOut
							.split("\n")
							.map((l) => l.trim())
							.filter((l) => l.length > 0 && l.startsWith("+"))
							.length;
						if (plusCount > 0) {
							reasons.push(
								`${plusCount} detached commit(s) with no patch-equivalent on ${upstreamBranch} (${headSha.slice(0, 8)})`,
							);
						}
						equivalenceChecked = true;
					} catch {
						// cherry failed: fall through to the conservative reason (fail closed).
					}
				}
				if (!equivalenceChecked) {
					let ahead = 1;
					if (cleanBase) {
						try {
							ahead =
								Number.parseInt(run("git", ["-C", repoRoot, "rev-list", "--count", `${cleanBase}..HEAD`]), 10) || 1;
						} catch {
							ahead = 1;
						}
					}
					reasons.push(`${ahead} detached commit(s) not on any branch (${headSha.slice(0, 8)})`);
				}
			}
		}
	}

	return {
		exists: true,
		eligible: true,
		safe: reasons.length === 0,
		repoRoot,
		mainRepoRoot,
		reasons,
	};
}

export function removeWorktree(
	inspection: WorktreeRemovalInspection,
	options: { force?: boolean; run?: CommandRunner } = {},
): { ok: true; command: string } | { ok: false; error: string } {
	if (!inspection.exists) {
		return { ok: false, error: "Worktree does not exist." };
	}
	if (!inspection.eligible || !inspection.repoRoot) {
		return { ok: false, error: `Refused to remove protected worktree: ${inspection.reasons.join("; ")}` };
	}
	if (!inspection.safe && !options.force) {
		return { ok: false, error: `Worktree is not safe to remove: ${inspection.reasons.join("; ")}` };
	}
	if (!inspection.mainRepoRoot) {
		return { ok: false, error: "Main repository root could not be determined." };
	}

	const run = options.run ?? defaultCommandRunner;
	try {
		const args = [
			"-C",
			inspection.mainRepoRoot,
			"worktree",
			"remove",
			...(options.force ? ["--force"] : []),
			inspection.repoRoot,
		];
		run("git", args, { cwd: inspection.mainRepoRoot, timeoutMs: 120000 });
		return { ok: true, command: `git ${args.join(" ")}` };
	} catch (error) {
		return {
			ok: false,
			error: `Failed to remove worktree "${inspection.repoRoot}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
