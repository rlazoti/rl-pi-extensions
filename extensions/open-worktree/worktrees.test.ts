import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	branchExists, chooseGuess, listWorktrees, markDirty, nearestExisting, parseWorktreeList, refusal, toplevelOf,
	type GitRunner, type Worktree,
} from "./worktrees.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

const realGit: GitRunner = (args, cwd, timeoutMs) =>
	new Promise((resolve) => {
		execFile("git", args, { cwd, env, timeout: timeoutMs }, (error, stdout, stderr) => {
			const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
			resolve({ code, stdout: String(stdout), stderr: String(stderr), killed: Boolean(error?.killed) });
		});
	});

function repo(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-open-worktree-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const main = join(root, "test");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
	execFileSync("mkdir", ["-p", join(main, "src")]);
	git(main, "init", "--quiet", "-b", "main");
	git(main, "config", "user.name", "Test");
	git(main, "config", "user.email", "test@example.test");
	writeFileSync(join(main, "src", "a.ts"), "a\n");
	git(main, "add", "-A");
	git(main, "commit", "--quiet", "-m", "init");
	return { root, main, git };
}

const wt = (path: string, extra: Partial<Worktree> = {}): Worktree => ({
	path, detached: false, bare: false, locked: false, prunable: false, ...extra,
});

test("parseWorktreeList: branch, detached, bare, locked (with reason), prunable", () => {
	const porcelain = [
		"worktree /r/bare", "bare", "",
		"worktree /r/test", "HEAD 1111111111111111111111111111111111111111", "branch refs/heads/main", "",
		"worktree /r/fix", "HEAD 2222222222222222222222222222222222222222", "branch refs/heads/feature/fix-abc", "locked busy", "",
		"worktree /r/old", "HEAD 3333333333333333333333333333333333333333", "detached", "prunable gitdir file points to non-existent location", "",
	].join("\0");
	assert.deepEqual(parseWorktreeList(porcelain), [
		wt("/r/bare", { bare: true }),
		wt("/r/test", { branch: "main" }),
		wt("/r/fix", { branch: "feature/fix-abc", locked: true }),
		wt("/r/old", { detached: true, prunable: true }),
	]);
	assert.deepEqual(parseWorktreeList("worktree /a b\0branch refs/heads/x\0\0"), [wt("/a b", { branch: "x" })], "space in path");
	assert.deepEqual(parseWorktreeList(""), []);
});

test("nearestExisting walks up to a directory that is still there", () => {
	const present = new Set(["/", "/a", "/a/b"]);
	assert.equal(nearestExisting("/a/b/c/d", (p) => present.has(p)), "/a/b");
	assert.equal(nearestExisting("/z", () => false), undefined);
});

test("refusal: only when the branch exists here and no worktree has it", () => {
	const worktrees = [wt("/r/test", { branch: "main" }), wt("/r/fix", { branch: "fix-abc" })];
	assert.equal(refusal(undefined, worktrees, true), undefined, "no intent");
	assert.equal(refusal({ branch: "fix-abc", dir: "/r/test" }, worktrees, true), undefined, "checked out in a worktree");
	assert.equal(refusal({ branch: "gone", dir: "/r/test" }, worktrees, false), undefined, "not a branch of this repo (deleted or elsewhere)");
	const message = refusal({ branch: "fix-xyz", dir: "/r/test" }, worktrees, true);
	assert.match(message ?? "", /fix-xyz is not checked out in any worktree/);
	assert.match(message ?? "", /git switch fix-xyz`? in \/r\/test/);
});

test("chooseGuess: newest worked-in worktree, then the intent's branch, then Pi's cwd", () => {
	const worktrees = [wt("/r/test", { branch: "main" }), wt("/r/fix", { branch: "fix-abc" }), wt("/r/other", { branch: "o" })];
	assert.equal(chooseGuess(worktrees, ["/elsewhere", "/r/other", "/r/fix"], undefined, "/r/test")?.path, "/r/other");
	assert.equal(chooseGuess(worktrees, ["/elsewhere"], "/r/fix", "/r/test")?.path, "/r/fix");
	assert.equal(chooseGuess(worktrees, [], "/elsewhere", "/r/test")?.path, "/r/test");
	assert.equal(chooseGuess(worktrees, [], undefined, undefined)?.path, "/r/test", "falls back to the first");
	assert.equal(chooseGuess([], [], undefined, undefined), undefined);
});

test("real git: worktrees, toplevel from a deleted folder, branch existence, dirty marks", async (t) => {
	const { root, main, git } = repo(t);
	const fix = join(root, "test-fix-abc");
	git(main, "worktree", "add", "--quiet", "-b", "fix-abc", fix);
	git(main, "branch", "parked");

	const list = await listWorktrees(realGit, fix);
	assert.deepEqual(list.map((w) => [w.path, w.branch]), [[main, "main"], [fix, "fix-abc"]]);

	assert.equal(await toplevelOf(realGit, join(fix, "src", "deleted", "deeper")), fix, "a missing folder resolves via its parent");
	assert.equal(await toplevelOf(realGit, join(main, "src")), main);
	assert.equal(await toplevelOf(realGit, root), undefined, "the temp root is not a repository");

	assert.equal(await branchExists(realGit, main, "parked"), true);
	assert.equal(await branchExists(realGit, main, "nope"), false);
	assert.equal(await branchExists(realGit, main, "--all"), false, "an option-looking name is never passed through");

	assert.match(refusal({ branch: "parked", dir: main }, list, await branchExists(realGit, main, "parked")) ?? "", /parked is not checked out/);
	assert.equal(refusal({ branch: "fix-abc", dir: main }, list, await branchExists(realGit, main, "fix-abc")), undefined);

	writeFileSync(join(fix, "new.ts"), "x\n");
	const marked = await markDirty(realGit, list);
	assert.deepEqual(marked.map((w) => w.dirty), [false, true], "an untracked file makes it dirty");
});

test("Git discovery preserves newlines and trailing whitespace in paths", async (t) => {
	const { root, main, git } = repo(t);
	const odd = join(root, "line\nbreak \t");
	git(main, "worktree", "add", "--quiet", "-b", "odd", odd);
	assert.equal(await toplevelOf(realGit, odd), odd);
	assert.deepEqual((await listWorktrees(realGit, main)).map((worktree) => worktree.path), [main, odd]);
});

test("markDirty: an unanswered or failed status stays unknown", async () => {
	const slow: GitRunner = async () => ({ code: 1, stdout: "", stderr: "", killed: true });
	const broken: GitRunner = async () => { throw new Error("spawn failed"); };
	assert.equal((await markDirty(slow, [wt("/x")]))[0]?.dirty, undefined);
	assert.equal((await markDirty(broken, [wt("/x")]))[0]?.dirty, undefined);
	let called = false;
	const spy: GitRunner = async () => { called = true; return { code: 0, stdout: "", stderr: "" }; };
	await markDirty(spy, [wt("/x", { prunable: true })]);
	assert.equal(called, false, "a prunable worktree's folder is gone; do not run git in it");
});

test("listWorktrees reports git's own error", async () => {
	const failing: GitRunner = async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" });
	await assert.rejects(listWorktrees(failing, "/x"), /not a git repository/);
});
