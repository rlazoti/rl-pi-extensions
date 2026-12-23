import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	buildFreshChildCommand,
	buildReopenChildCommand,
	closeTmuxPane,
	inspectWorktreeForRemoval,
	isTmuxPaneAlive,
	openTmuxTarget,
	openTmuxWindow,
	prepareWorktree,
	removeWorktree,
	UNSET_ENV_VARS,
} from "./launcher.ts";

test("buildFreshChildCommand unsets leaked env vars and sets child role vars", () => {
	const cmd = buildFreshChildCommand({
		projectName: "demo",
		projectDir: "/tmp/coord/demo",
		childName: "w1",
		sessionName: "demo:w1",
		initialPrompt: "Read HANDOFF-w1.md",
		model: "provider/model-1",
		thinking: "high",
	});
	for (const key of UNSET_ENV_VARS) {
		assert.ok(cmd.includes(`'-u' '${key}'`), `expected -u ${key} in command`);
	}
	assert.ok(cmd.includes("'PI_COORD_ROLE=child'"));
	assert.ok(cmd.includes("'PI_COORD_CHILD=w1'"));
	assert.ok(cmd.includes("'--model' 'provider/model-1'"));
	assert.ok(cmd.includes("'--thinking' 'high'"));
	assert.ok(cmd.includes("'--' 'Read HANDOFF-w1.md'"));
});

test("buildReopenChildCommand unsets leaked env vars and resumes exact session file", () => {
	const cmd = buildReopenChildCommand({ sessionFile: "/tmp/sessions/s1.jsonl" });
	for (const key of UNSET_ENV_VARS) {
		assert.ok(cmd.includes(`'-u' '${key}'`));
	}
	assert.ok(cmd.includes("'--session' '/tmp/sessions/s1.jsonl'"));
	assert.ok(!cmd.includes("PI_COORD_ROLE=child"));
});

test("prepareWorktree verifies baseSha on existing repo and creates detached worktree for plain Git", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-wt-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(repo, { recursive: true });
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
		git("init", "-q");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		writeFileSync(join(repo, "a.txt"), "v1\n", "utf8");
		git("add", "a.txt");
		git("commit", "-q", "-m", "init");
		const sha1 = git("rev-parse", "HEAD");
		writeFileSync(join(repo, "a.txt"), "v2\n", "utf8");
		git("add", "a.txt");
		git("commit", "-q", "-m", "second");
		const sha2 = git("rev-parse", "HEAD");

		// Reject short SHA
		const shortRes = prepareWorktree({ worktreePath: repo, baseSha: sha2.slice(0, 8) });
		assert.equal(shortRes.ok, false);

		// Reject mismatched HEAD on existing worktree
		const mismatch = prepareWorktree({ worktreePath: repo, baseSha: sha1 });
		assert.equal(mismatch.ok, false);

		// Accept exact HEAD on existing worktree
		const exact = prepareWorktree({ worktreePath: repo, baseSha: sha2 });
		assert.equal(exact.ok, true);
		if (exact.ok) {
			assert.equal(exact.created, false);
			assert.equal(exact.headSha, sha2);
		}

		// Create a detached plain-git worktree pinned to sha1
		const wtPath = join(root, "wt-sha1");
		const created = prepareWorktree({ worktreePath: wtPath, baseSha: sha1, createFromRepo: repo });
		assert.equal(created.ok, true);
		if (created.ok) {
			assert.equal(created.created, true);
			assert.equal(created.headSha, sha1);
			assert.equal(readFileSync(join(wtPath, "a.txt"), "utf8"), "v1\n");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("openTmuxWindow and isTmuxPaneAlive work against a real private tmux server", async () => {
	const root = mkdtempSync(join(tmpdir(), "coord-tmux-"));
	const sock = `coord-unit-${process.pid}-${Date.now()}`;
	const outFile = join(root, "env.txt");
	try {
		execFileSync("tmux", ["-L", sock, "-f", "/dev/null", "new-session", "-d", "-s", "t", "-n", "k", "sleep 30"], {
			stdio: "ignore",
		});
		execFileSync("tmux", ["-L", sock, "set-environment", "-g", "TSB_PROCESS_ROLE", "child"]);
		execFileSync("tmux", ["-L", sock, "set-environment", "-g", "PI_COORD_ROLE", "coordinator"]);

		const cmd = `env -u TSB_PROCESS_ROLE -u PI_COORD_ROLE PI_COORD_ROLE=child sh -c 'printf "%s|%s" "\${TSB_PROCESS_ROLE:-UNSET}" "\${PI_COORD_ROLE:-UNSET}" > ${outFile}; sleep 15'`;
		const launched = openTmuxWindow({
			windowName: "w1",
			cwd: root,
			command: cmd,
			targetSession: "t",
			tmuxSocket: sock,
		});

		assert.match(launched.windowId, /^@\d+$/);
		assert.match(launched.paneId, /^%\d+$/);
		assert.equal(isTmuxPaneAlive(launched.paneId, { tmuxSocket: sock }), true);

		const deadline = Date.now() + 5000;
		while (!existsSync(outFile) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.equal(readFileSync(outFile, "utf8"), "UNSET|child");

		execFileSync("tmux", ["-L", sock, "kill-pane", "-t", launched.paneId]);
		assert.equal(isTmuxPaneAlive(launched.paneId, { tmuxSocket: sock }), false);
	} finally {
		try {
			execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
		} catch {}
		rmSync(root, { recursive: true, force: true });
	}
});

test("openTmuxTarget split mode places children in the coordinator window even when another window is focused", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-split-"));
	const sock = `coord-split-${process.pid}-${Date.now()}`;
	try {
		const coordOut = execFileSync(
			"tmux",
			["-L", sock, "-f", "/dev/null", "new-session", "-d", "-P", "-F", "#{window_id} #{pane_id}", "-s", "t", "-n", "coord", "-x", "180", "-y", "50", "sleep 30"],
			{ encoding: "utf8" },
		).trim();
		const [coordWindowId, coordPaneId] = coordOut.split(/\s+/);

		// Create and focus a second unrelated window
		execFileSync("tmux", ["-L", sock, "new-window", "-t", "t", "-n", "other", "sleep 30"]);

		// Launch two children targeting the coordinator pane -> both must land in coordWindowId
		const c1 = openTmuxTarget({
			mode: "split",
			windowName: "proj:w1",
			cwd: root,
			command: "sleep 30",
			targetPane: coordPaneId,
			tmuxSocket: sock,
		});
		const c2 = openTmuxTarget({
			mode: "split",
			windowName: "proj:w2",
			cwd: root,
			command: "sleep 30",
			targetPane: coordPaneId,
			tmuxSocket: sock,
		});

		assert.equal(c1.windowId, coordWindowId);
		assert.equal(c2.windowId, coordWindowId);
		assert.notEqual(c1.paneId, coordPaneId);
		assert.notEqual(c2.paneId, c1.paneId);

		// closeTmuxPane refuses to kill coordinator's own pane, kills child pane & rebalances
		assert.equal(
			closeTmuxPane(coordPaneId, { windowId: coordWindowId, rebalance: true, selfPaneId: coordPaneId, tmuxSocket: sock }),
			false,
		);
		assert.equal(isTmuxPaneAlive(coordPaneId, { tmuxSocket: sock }), true);

		assert.equal(
			closeTmuxPane(c1.paneId, { windowId: coordWindowId, rebalance: true, selfPaneId: coordPaneId, tmuxSocket: sock }),
			true,
		);
		assert.equal(isTmuxPaneAlive(c1.paneId, { tmuxSocket: sock }), false);
		assert.equal(isTmuxPaneAlive(c2.paneId, { tmuxSocket: sock }), true);
		assert.equal(isTmuxPaneAlive(coordPaneId, { tmuxSocket: sock }), true);

		// Confirm window mode still opens a separate window
		const w = openTmuxTarget({
			mode: "window",
			windowName: "proj:w3",
			cwd: root,
			command: "sleep 30",
			targetSession: "t",
			tmuxSocket: sock,
		});
		assert.notEqual(w.windowId, coordWindowId);
	} finally {
		try {
			execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
		} catch {}
		rmSync(root, { recursive: true, force: true });
	}
});

test("inspectWorktreeForRemoval & removeWorktree: protects primary/readOnly, blocks dirty/detached-unmerged, removes clean/merged worktrees", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-wt-rm-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(repo, { recursive: true });
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
		git(repo, "init", "-q");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "user.name", "Test");
		writeFileSync(join(repo, "a.txt"), "base\n", "utf8");
		git(repo, "add", "a.txt");
		git(repo, "commit", "-q", "-m", "base");
		const baseSha = git(repo, "rev-parse", "HEAD");

		// 1. Primary repo checkout is NEVER eligible (even with force)
		const primary = inspectWorktreeForRemoval({ worktreePath: repo, baseSha });
		assert.equal(primary.eligible, false);
		assert.match(primary.reasons[0]!, /primary repository checkout/);
		assert.equal(removeWorktree(primary, { force: true }).ok, false);

		// 2. Read-only worktree is NEVER eligible
		const ro = inspectWorktreeForRemoval({ worktreePath: repo, baseSha, readOnly: true });
		assert.equal(ro.eligible, false);
		assert.equal(removeWorktree(ro, { force: true }).ok, false);

		// 3. Clean detached worktree at baseSha -> safe & removes cleanly via git worktree remove
		const wtClean = join(root, "wt-clean");
		const prepClean = prepareWorktree({ worktreePath: wtClean, baseSha, createFromRepo: repo });
		assert.equal(prepClean.ok, true);
		const inspClean = inspectWorktreeForRemoval({ worktreePath: wtClean, baseSha });
		assert.equal(inspClean.eligible, true);
		assert.equal(inspClean.safe, true);
		const rmClean = removeWorktree(inspClean);
		assert.equal(rmClean.ok, true);
		assert.equal(existsSync(wtClean), false);

		// 4. Detached worktree with a new commit NOT on any branch -> unsafe until integrated onto a branch!
		const wtDetached = join(root, "wt-detached");
		assert.equal(prepareWorktree({ worktreePath: wtDetached, baseSha, createFromRepo: repo }).ok, true);
		writeFileSync(join(wtDetached, "new.txt"), "work\n", "utf8");
		git(wtDetached, "add", "new.txt");
		git(wtDetached, "commit", "-q", "-m", "child commit");
		const childSha = git(wtDetached, "rev-parse", "HEAD");

		const inspDetached = inspectWorktreeForRemoval({ worktreePath: wtDetached, baseSha });
		assert.equal(inspDetached.eligible, true);
		assert.equal(inspDetached.safe, false);
		assert.match(inspDetached.reasons[0]!, /detached commit/);
		assert.equal(removeWorktree(inspDetached, { force: false }).ok, false);

		// Once integrated onto a branch in main repo, the exact same worktree becomes safe and removes cleanly!
		git(repo, "branch", "integrated", childSha);
		const inspAfterBranch = inspectWorktreeForRemoval({ worktreePath: wtDetached, baseSha });
		assert.equal(inspAfterBranch.safe, true);
		assert.equal(removeWorktree(inspAfterBranch, { force: false }).ok, true);
		assert.equal(existsSync(wtDetached), false);

		// 5. Dirty worktree -> unsafe without force, removable only with explicit force=true
		const wtDirty = join(root, "wt-dirty");
		assert.equal(prepareWorktree({ worktreePath: wtDirty, baseSha, createFromRepo: repo }).ok, true);
		writeFileSync(join(wtDirty, "untracked.txt"), "scratch\n", "utf8");
		const inspDirty = inspectWorktreeForRemoval({ worktreePath: wtDirty, baseSha });
		assert.equal(inspDirty.safe, false);
		assert.match(inspDirty.reasons[0]!, /uncommitted or untracked/);
		assert.equal(removeWorktree(inspDirty, { force: false }).ok, false);
		assert.equal(removeWorktree(inspDirty, { force: true }).ok, true);
		assert.equal(existsSync(wtDirty), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
