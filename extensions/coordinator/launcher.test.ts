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
	probeTmuxPanes,
	prepareWorktree,
	PROBE_TIMEOUT_MS,
	removeWorktree,
	type CommandRunner,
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

// ---------------------------------------------------------------------------
// probeTmuxPanes — tri-state batched liveness, fake-runner table
// ---------------------------------------------------------------------------

interface RecordedCall {
	file: string;
	args: string[];
	options?: { cwd?: string; timeoutMs?: number };
}

function recordingRunner(outputs: (string | Error)[]): { run: CommandRunner; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	let i = 0;
	return {
		calls,
		run: (file, args, options) => {
			calls.push({ file, args, options });
			const out = outputs[Math.min(i, outputs.length - 1)];
			i += 1;
			if (out instanceof Error) throw out;
			return out;
		},
	};
}

test("probeTmuxPanes answers for every pane from ONE list-panes exec, capped at PROBE_TIMEOUT_MS", () => {
	assert.equal(PROBE_TIMEOUT_MS, 1500, "probe cap is 1500 ms by design; changing it must be deliberate");
	const fake = recordingRunner(["%1\n%2\n%3\n"]);
	const result = probeTmuxPanes({ tmuxSocket: "sock", run: fake.run });
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.deepEqual([...result.ids].sort(), ["%1", "%2", "%3"]);
	}
	assert.equal(fake.calls.length, 1, "one exec must answer for all panes — no per-child probe");
	assert.deepEqual(fake.calls[0]!.args, ["-L", "sock", "list-panes", "-a", "-F", "#{pane_id}"]);
	assert.equal(fake.calls[0]!.options?.timeoutMs, PROBE_TIMEOUT_MS, "probe execs carry the cap");
});

test("probeTmuxPanes reads a throwing runner as unknown ({ ok: false }), never throws", () => {
	// The invariant: a timeout, missing binary, or nonzero exit is NOT evidence of absence.
	for (const reason of ["timed out", "ENOENT tmux", "exited 1", "killed by SIGTERM"]) {
		const fake = recordingRunner([new Error(reason)]);
		assert.deepEqual(probeTmuxPanes({ tmuxSocket: "sock", run: fake.run }), { ok: false }, reason);
	}
});

test("probeTmuxPanes reads empty output as an authoritative 'no panes', not unknown", () => {
	const result = probeTmuxPanes({ run: () => "" });
	assert.equal(result.ok, true);
	if (result.ok) assert.equal(result.ids.size, 0);
});

test("probeTmuxPanes membership is exact: prefixes and extensions do not match", () => {
	const result = probeTmuxPanes({ run: () => "%12\n%130\n" });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.ids.has("%12"), true);
	assert.equal(result.ids.has("%1"), false, "prefix of %12/%130 must not match");
	assert.equal(result.ids.has("%12x"), false, "extension of %12 must not match");
	assert.equal(result.ids.has("%13"), false, "prefix of %130 must not match");
});

test("isTmuxPaneAlive keeps its exact boolean contract on top of probeTmuxPanes", () => {
	let called = 0;
	const counting = (): string => {
		called += 1;
		return "%1\n";
	};
	assert.equal(isTmuxPaneAlive(null, { run: counting }), false);
	assert.equal(isTmuxPaneAlive("", { run: counting }), false);
	assert.equal(called, 0, "empty id must not call tmux");
	assert.equal(isTmuxPaneAlive("%1", { run: counting }), true);
	assert.equal(isTmuxPaneAlive("%1", { run: () => "%10\n" }), false, "extension must not match");
	assert.equal(isTmuxPaneAlive("%1", { run: () => { throw new Error("server gone"); } }), false, "unknown reads as dead, as always");
});

test("the probe cap rides probe execs only: launch and close execs stay uncapped", () => {
	const win = recordingRunner(["@1 %5\n"]);
	const launched = openTmuxWindow({ windowName: "w1", cwd: "/tmp/w", command: "sleep 1" }, win.run);
	assert.deepEqual(launched, { windowId: "@1", paneId: "%5" });
	assert.equal(win.calls[0]!.options?.timeoutMs, undefined, "new-window exec must not carry the probe cap");

	const close = recordingRunner(["%5\n"]);
	assert.equal(
		closeTmuxPane("%5", { windowId: "@1", rebalance: true, selfPaneId: "%9", tmuxSocket: "s", run: close.run }),
		true,
	);
	const list = close.calls.find((c) => c.args.includes("list-panes"));
	const kill = close.calls.find((c) => c.args.includes("kill-pane"));
	const layout = close.calls.find((c) => c.args.includes("select-layout"));
	assert.ok(list && kill && layout, `expected list-panes, kill-pane and select-layout, got ${JSON.stringify(close.calls)}`);
	assert.equal(list.options?.timeoutMs, PROBE_TIMEOUT_MS, "the liveness check inside close is a probe and carries the cap");
	assert.equal(kill.options?.timeoutMs, undefined, "kill-pane is not a probe");
	assert.equal(layout.options?.timeoutMs, undefined, "select-layout is not a probe");
});

test("probeTmuxPanes reports every live pane in one exec and drops a killed pane (real private tmux server)", () => {
	const sock = `coord-probe-${process.pid}-${Date.now()}`;
	const tmux = (...args: string[]): string =>
		execFileSync("tmux", ["-L", sock, ...args], { encoding: "utf8" }).trim();
	try {
		const p1 = tmux("-f", "/dev/null", "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "p", "sleep 30");
		const p2 = tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "sleep 30");
		const p3 = tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "sleep 30");

		const first = probeTmuxPanes({ tmuxSocket: sock });
		assert.equal(first.ok, true, "a live private server must answer authoritatively");
		if (!first.ok) return;
		assert.equal(first.ids.size, 3);
		for (const id of [p1, p2, p3]) {
			assert.ok(first.ids.has(id), `pane ${id} missing from ${JSON.stringify([...first.ids])}`);
		}

		tmux("kill-pane", "-t", p2);
		const second = probeTmuxPanes({ tmuxSocket: sock });
		assert.equal(second.ok, true);
		if (!second.ok) return;
		assert.equal(second.ids.size, 2, "second call reports exactly the two survivors");
		assert.equal(second.ids.has(p2), false, "the killed pane is authoritatively absent");
		assert.equal(second.ids.has(p1), true);
		assert.equal(second.ids.has(p3), true);
		assert.equal(isTmuxPaneAlive(p2, { tmuxSocket: sock }), false);
		assert.equal(isTmuxPaneAlive(p1, { tmuxSocket: sock }), true);
	} finally {
		try {
			execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
		} catch {}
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

test("inspectWorktreeForRemoval: detached lane reads as landed when git cherry shows every patch applied", () => {
	// Fake-runner table over the detached-HEAD path. Call order for a clean detached worktree:
	// toplevel, git-dir, common-dir, status, rev-parse HEAD, abbrev-ref, for-each-ref,
	// symbolic-ref (main repo), cherry <branch> <head>.
	const dir = mkdtempSync(join(tmpdir(), "coord-cherry-fake-"));
	const head = "a".repeat(40);
	const wtPath = join(dir, "wt");
	mkdirSync(wtPath);
	try {
		const inspect = (opts: {
			cherry?: string | Error;
			symbolic?: string | Error;
			onBranch?: string;
		}) => {
			const fake = recordingRunner([
				wtPath, // rev-parse --show-toplevel
				"/main/.git/worktrees/wt", // rev-parse --git-dir
				"/main/.git", // rev-parse --git-common-dir → mainRepoRoot = /main
				"", // status --porcelain
				head, // rev-parse HEAD
				"HEAD", // --abbrev-ref HEAD → detached
				opts.onBranch ?? "", // for-each-ref --contains
				opts.symbolic ?? "main", // symbolic-ref --short HEAD (main repo)
				opts.cherry ?? "", // git cherry <branch> <head>
			]);
			return { insp: inspectWorktreeForRemoval({ worktreePath: wtPath }, fake.run), fake };
		};

		// All "-" lines: every patch already on the main branch → landed, no reason.
		const applied = inspect({ cherry: `- 111\n- 222\n` });
		assert.equal(applied.insp.safe, true);
		assert.deepEqual(applied.insp.reasons, []);

		// Empty cherry output (lane commit already an ancestor-equivalent) → landed too.
		const empty = inspect({ cherry: "" });
		assert.equal(empty.insp.safe, true);
		assert.deepEqual(empty.insp.reasons, []);

		// Single "+" line → unsafe with the new message naming count and branch.
		const missing = inspect({ cherry: `+ ${head}\n` });
		assert.equal(missing.insp.safe, false);
		assert.deepEqual(missing.insp.reasons, [
			`1 detached commit(s) with no patch-equivalent on main (${head.slice(0, 8)})`,
		]);
		const cherryCall = missing.fake.calls.find((c) => c.args.includes("cherry"));
		assert.deepEqual(cherryCall?.args, ["-C", wtPath, "cherry", "main", head]);
		const symCall = missing.fake.calls.find((c) => c.args.includes("symbolic-ref"));
		assert.deepEqual(symCall?.args, ["-C", "/main", "symbolic-ref", "--short", "HEAD"]);

		// Mixed +/- with blank lines → count equals the "+" lines only.
		const mixed = inspect({ cherry: `+ ${head}\n\n- bbb\n\n+ ccc\n` });
		assert.equal(mixed.insp.safe, false);
		assert.equal(mixed.insp.reasons.length, 1);
		assert.ok(mixed.insp.reasons[0]!.startsWith("2 detached commit(s) with no patch-equivalent on main"), mixed.insp.reasons[0]!);

		// cherry throws → fail closed with the OLD conservative message.
		const threw = inspect({ cherry: new Error("cherry exploded") });
		assert.equal(threw.insp.safe, false);
		assert.deepEqual(threw.insp.reasons, [`1 detached commit(s) not on any branch (${head.slice(0, 8)})`]);

		// symbolic-ref fails (main repo itself detached) → old message, and cherry never runs.
		const symFailed = inspect({ symbolic: new Error("detached HEAD") });
		assert.equal(symFailed.insp.safe, false);
		assert.match(symFailed.insp.reasons[0]!, /not on any branch/);
		assert.ok(!symFailed.fake.calls.some((c) => c.args.includes("cherry")), "no cherry exec without an upstream ref");

		// symbolic-ref answers empty → same fail-closed shape.
		const symEmpty = inspect({ symbolic: "" });
		assert.match(symEmpty.insp.reasons[0]!, /not on any branch/);
		assert.ok(!symEmpty.fake.calls.some((c) => c.args.includes("cherry")));

		// onAnyBranch true → the new execs never run (no behavior or cost change).
		const onBranch = inspect({ onBranch: "refs/heads/integrated" });
		assert.equal(onBranch.insp.safe, true);
		assert.ok(!onBranch.fake.calls.some((c) => c.args.includes("cherry") || c.args.includes("symbolic-ref")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("inspectWorktreeForRemoval: real git — cherry-picked detached lane is landed; never-applied lane still blocks", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-cherry-real-"));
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

		// Scenario 1: the coordinator's merge shape — cherry-pick -n the lane commit onto the
		// main branch, then commit with a DIFFERENT (normalized) message. Same content, new SHA.
		const wtLanded = join(root, "wt-landed");
		assert.equal(prepareWorktree({ worktreePath: wtLanded, baseSha, createFromRepo: repo }).ok, true);
		writeFileSync(join(wtLanded, "lane.txt"), "lane work\n", "utf8");
		git(wtLanded, "add", "lane.txt");
		git(wtLanded, "commit", "-q", "-m", "feat(lane): original lane message");
		const laneSha = git(wtLanded, "rev-parse", "HEAD");
		git(repo, "cherry-pick", "-n", laneSha);
		git(repo, "commit", "-q", "-m", "docs: normalized landing message");

		const inspLanded = inspectWorktreeForRemoval({ worktreePath: wtLanded, baseSha });
		assert.equal(inspLanded.eligible, true);
		assert.equal(inspLanded.safe, true, `expected landed, got: ${inspLanded.reasons.join("; ")}`);
		assert.deepEqual(inspLanded.reasons, []);

		// Scenario 2: a lane commit never applied upstream → still unsafe, fail-closed.
		const wtOpen = join(root, "wt-open");
		assert.equal(prepareWorktree({ worktreePath: wtOpen, baseSha, createFromRepo: repo }).ok, true);
		writeFileSync(join(wtOpen, "open.txt"), "unapplied work\n", "utf8");
		git(wtOpen, "add", "open.txt");
		git(wtOpen, "commit", "-q", "-m", "feat(lane): never applied");

		const inspOpen = inspectWorktreeForRemoval({ worktreePath: wtOpen, baseSha });
		assert.equal(inspOpen.safe, false);
		assert.match(inspOpen.reasons[0]!, /1 detached commit\(s\)/);
		assert.equal(removeWorktree(inspOpen, { force: false }).ok, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
