import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { BranchIntent } from "./infer.js";

/**
 * Git side of the extension: which worktrees a repository has, which one the
 * session's work lives in, and when to refuse. Git is reached through an
 * injected runner so the rules can be tested without a repository and the
 * real-git tests can use one.
 */

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
	killed?: boolean;
}

/** Run `git <args>` in `cwd`. */
export type GitRunner = (args: string[], cwd: string, timeoutMs?: number) => Promise<GitResult>;

export interface Worktree {
	path: string;
	/** Short branch name, absent when detached or bare. */
	branch?: string;
	detached: boolean;
	bare: boolean;
	locked: boolean;
	prunable: boolean;
	/** True / false when known, undefined when git did not answer in time. */
	dirty?: boolean;
}

/** Parse `git worktree list --porcelain -z`. An empty field separates records. */
export function parseWorktreeList(porcelain: string): Worktree[] {
	const out: Worktree[] = [];
	let current: Worktree | undefined;
	for (const field of porcelain.split("\0")) {
		if (field === "") {
			if (current) out.push(current);
			current = undefined;
			continue;
		}
		const space = field.indexOf(" ");
		const key = space === -1 ? field : field.slice(0, space);
		const value = space === -1 ? "" : field.slice(space + 1);
		if (key === "worktree") {
			if (current) out.push(current);
			current = { path: value, detached: false, bare: false, locked: false, prunable: false };
			continue;
		}
		if (!current) continue;
		if (key === "branch") current.branch = value.replace(/^refs\/heads\//, "");
		else if (key === "detached") current.detached = true;
		else if (key === "bare") current.bare = true;
		else if (key === "locked") current.locked = true;
		else if (key === "prunable") current.prunable = true;
	}
	if (current) out.push(current);
	return out;
}

/** The nearest directory at or above `dir` that exists (a deleted file's folder may be gone). */
export function nearestExisting(dir: string, exists: (path: string) => boolean = existsSync): string | undefined {
	let current = dir;
	for (;;) {
		if (exists(current)) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Where `dir` sits inside the worktree `top`: "" at its root, a relative path
 * below it, undefined when it is outside. Git prints the resolved path, so a
 * `dir` that reaches the worktree through a symlink (macOS `/tmp`) is compared
 * resolved too.
 */
export function subdirWithin(top: string, dir: string, realpath: (path: string) => string = realpathSync): string | undefined {
	const candidates = [dir];
	try {
		const real = realpath(dir);
		if (real !== dir) candidates.push(real);
	} catch {
		// A directory that is gone can only be compared as written.
	}
	for (const candidate of candidates) {
		const path = relative(top, candidate);
		if (path === "") return "";
		if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) return path;
	}
	return undefined;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * The directory to open in `worktree`: the same subdirectory Pi runs in when
 * that worktree has it, else the worktree's root. In a monorepo the root is
 * rarely where the session lives (World: `src/` vs `src/areas/platforms/banking`).
 */
export function openDirIn(worktree: string, subdir: string | undefined, exists: (path: string) => boolean = isDirectory): string {
	if (!subdir) return worktree;
	const dir = join(worktree, subdir);
	return exists(dir) ? dir : worktree;
}

/** The top of the worktree containing `dir`, or undefined when it is not in one. */
export async function toplevelOf(git: GitRunner, dir: string, exists?: (path: string) => boolean): Promise<string | undefined> {
	const start = nearestExisting(dir, exists);
	if (!start) return undefined;
	const result = await git(["rev-parse", "--show-toplevel"], start);
	if (result.code !== 0) return undefined;
	// Git writes the path verbatim and appends one newline.
	const top = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
	return top === "" ? undefined : top;
}

/** Every worktree of the repository containing `dir`, without the bare entry. */
export async function listWorktrees(git: GitRunner, dir: string): Promise<Worktree[]> {
	const result = await git(["worktree", "list", "--porcelain", "-z"], dir);
	if (result.code !== 0) throw new Error(`git worktree list failed: ${result.stderr.trim() || `exit ${result.code}`}`);
	return parseWorktreeList(result.stdout).filter((worktree) => !worktree.bare);
}

/**
 * Mark each worktree dirty or clean. Large repositories can make `git status`
 * slow, so each check has a short timeout and an unanswered one stays unknown
 * rather than holding the picker back.
 */
export async function markDirty(git: GitRunner, worktrees: Worktree[], timeoutMs = 1500): Promise<Worktree[]> {
	return Promise.all(worktrees.map(async (worktree) => {
		if (worktree.prunable) return worktree;
		try {
			const result = await git(["status", "--porcelain"], worktree.path, timeoutMs);
			if (result.killed || result.code !== 0) return worktree;
			return { ...worktree, dirty: result.stdout.trim() !== "" };
		} catch {
			return worktree;
		}
	}));
}

export async function branchExists(git: GitRunner, dir: string, branch: string): Promise<boolean> {
	if (branch.startsWith("-")) return false;
	const result = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], dir);
	return result.code === 0;
}

/**
 * The refuse rule: the session's latest branch exists in this repository but
 * no worktree has it checked out, so there is no directory that shows it.
 * Opening anything else would show the wrong code, so say so instead.
 */
export function refusal(intent: BranchIntent | undefined, worktrees: readonly Worktree[], exists: boolean): string | undefined {
	if (!intent || !exists) return undefined;
	if (worktrees.some((worktree) => worktree.branch === intent.branch)) return undefined;
	const main = worktrees[0]?.path;
	const where = main ? ` in ${main}` : "";
	return `Branch ${intent.branch} is not checked out in any worktree. Run \`git switch ${intent.branch}\`${where}, or add a worktree for it.`;
}

/**
 * The worktree to preselect: the newest directory the session worked in, else
 * the worktree holding its latest branch, else the one Pi started in.
 */
export function chooseGuess(
	worktrees: readonly Worktree[],
	candidateTops: readonly string[],
	branchPath: string | undefined,
	cwdTop: string | undefined,
): Worktree | undefined {
	for (const top of candidateTops) {
		const match = worktrees.find((worktree) => worktree.path === top);
		if (match) return match;
	}
	return worktrees.find((worktree) => worktree.path === branchPath)
		?? worktrees.find((worktree) => worktree.path === cwdTop)
		?? worktrees[0];
}
