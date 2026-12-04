import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	CHANGES_COMMAND, CHANGES_SHORTCUT, COMMAND, createExtension, SHORTCUT, worktreeLabel, type Deps, type TerminalResult,
} from "./implementation.ts";
import type { ReclaimOutcome } from "./terminal.ts";
import type { GitRunner } from "./worktrees.ts";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

const realGit: GitRunner = (args, cwd, timeoutMs) =>
	new Promise((resolve) => {
		execFile("git", args, { cwd, env: gitEnv, timeout: timeoutMs }, (error, stdout, stderr) => {
			const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
			resolve({ code, stdout: String(stdout), stderr: String(stderr), killed: Boolean(error?.killed) });
		});
	});

function repo(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-open-worktree-impl-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const main = join(root, "test");
	mkdirSync(join(main, "src"), { recursive: true });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
	git(main, "init", "--quiet", "-b", "main");
	git(main, "config", "user.name", "Test");
	git(main, "config", "user.email", "test@example.test");
	writeFileSync(join(main, "src", "a.ts"), "a\n");
	git(main, "add", "-A");
	git(main, "commit", "--quiet", "-m", "init");
	return { root, main, git };
}

function session(...commands: string[]): SessionEntry[] {
	const entries: SessionEntry[] = [];
	const push = (message: Record<string, unknown>) =>
		entries.push({
			id: String(entries.length + 1),
			parentId: entries.at(-1)?.id ?? null,
			timestamp: new Date(0).toISOString(),
			type: "message",
			message: { timestamp: 0, ...message },
		} as unknown as SessionEntry);
	commands.forEach((command, i) => {
		push({ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command } }] });
		push({ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", isError: false, content: [] });
	});
	return entries;
}

type Via = "command" | "shortcut" | "changes" | "changes-shortcut";
const VIA_NAME: Record<Via, string> = {
	command: COMMAND, shortcut: SHORTCUT, changes: CHANGES_COMMAND, "changes-shortcut": CHANGES_SHORTCUT,
};

interface Harness {
	run: (via?: Via) => Promise<void>;
	notes: Array<{ message: string; level: string }>;
	selects: string[][];
	titles: string[];
	terminal: Array<{ file: string; args: string[]; cwd: string }>;
	detached: Array<{ file: string; args: string[]; cwd: string }>;
	tmuxCalls: Array<{ args: string[]; cwd: string }>;
	tuiLog: string[];
	registered: { commands: string[]; shortcuts: string[] };
}

function harness(options: {
	cwd: string;
	entries?: SessionEntry[];
	config?: unknown | string;
	env?: NodeJS.ProcessEnv;
	pick?: (labels: string[]) => string | undefined | Promise<string | undefined>;
	terminalResult?: () => TerminalResult;
	detachedResult?: { error?: Error };
	tmuxResult?: { code: number; stderr: string };
	reclaim?: () => ReclaimOutcome;
	hasUI?: boolean;
	mode?: ExtensionContext["mode"];
	deps?: Partial<Deps>;
}): Harness {
	const h: Harness = {
		run: async () => {},
		notes: [], selects: [], titles: [], terminal: [], detached: [], tmuxCalls: [], tuiLog: [],
		registered: { commands: [], shortcuts: [] },
	};
	const handlers: Record<string, (ctx: ExtensionContext) => Promise<void>> = {};
	const pi = {
		exec: async () => { throw new Error("pi.exec must not be reached in these tests"); },
		registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
			h.registered.commands.push(name);
			handlers[name] = (ctx) => command.handler("", ctx);
		},
		registerShortcut: (key: string, shortcut: { handler: (ctx: ExtensionContext) => Promise<void> }) => {
			h.registered.shortcuts.push(key);
			handlers[key] = shortcut.handler;
		},
	} as unknown as ExtensionAPI;

	const configText = options.config === undefined ? undefined : typeof options.config === "string" ? options.config : JSON.stringify(options.config);
	createExtension({
		agentDir: () => "/agent",
		env: () => options.env ?? { SHELL: "/bin/zsh" },
		home: () => "/nonexistent-home",
		readConfig: () => {
			if (configText === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			return configText;
		},
		git: realGit,
		runInTerminal: (file, args, cwd) => {
			h.tuiLog.push("run");
			h.terminal.push({ file, args, cwd });
			return options.terminalResult ? options.terminalResult() : { status: 0 };
		},
		startDetached: async (file, args, cwd) => {
			h.detached.push({ file, args, cwd });
			return options.detachedResult ?? {};
		},
		tmux: async (args, cwd) => {
			h.tmuxCalls.push({ args, cwd });
			return options.tmuxResult ?? { code: 0, stderr: "" };
		},
		clearScreen: () => h.tuiLog.push("clear"),
		reclaimTerminal: () => {
			h.tuiLog.push("reclaim");
			return options.reclaim ? options.reclaim() : "owned";
		},
		writeTerminal: (text) => h.tuiLog.push(`write:${text}`),
		...options.deps,
	})(pi);

	const ctx = {
		cwd: options.cwd,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		sessionManager: { getBranch: () => options.entries ?? [] },
		ui: {
			notify: (message: string, level = "info") => h.notes.push({ message, level }),
			select: async (title: string, labels: string[]) => {
				h.titles.push(title);
				h.selects.push(labels);
				return options.pick ? options.pick(labels) : labels[0];
			},
			custom: <T>(factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => unknown) =>
				new Promise<T>((resolve) => {
					const tui = {
						stop: () => h.tuiLog.push("stop"),
						start: () => h.tuiLog.push("start"),
						requestRender: () => h.tuiLog.push("render"),
					};
					factory(tui, {}, {}, resolve);
				}),
		},
	} as unknown as ExtensionContext;
	h.run = async (via = "command") => {
		const handler = handlers[VIA_NAME[via]];
		assert.ok(handler, `${via} registered`);
		await handler(ctx);
	};
	return h;
}

test("registers /inspect and ctrl+alt+e, both doing the same thing", async (t) => {
	const { main } = repo(t);
	const h = harness({ cwd: main });
	assert.deepEqual(h.registered, { commands: [COMMAND, CHANGES_COMMAND], shortcuts: [SHORTCUT, CHANGES_SHORTCUT] });
	assert.equal(COMMAND, "inspect");
	assert.equal(SHORTCUT, "ctrl+alt+e");
	await h.run("shortcut");
	await h.run("command");
	assert.equal(h.terminal.length, 2);
	assert.deepEqual(h.terminal.map((call) => call.args.at(-1)), ["et .", "et ."]);
});

test("/inspect-changes and ctrl+alt+g run changesCommand (magit-status by default) in the same worktree", async (t) => {
	const { main } = repo(t);
	assert.equal(CHANGES_COMMAND, "inspect-changes");
	assert.equal(CHANGES_SHORTCUT, "ctrl+alt+g");
	const h = harness({ cwd: join(main, "src") });
	await h.run("changes");
	await h.run("changes-shortcut");
	assert.deepEqual(h.terminal, [
		{ file: "/bin/zsh", args: ["+m", "-ic", "et --eval '(magit-status)'"], cwd: join(main, "src") },
		{ file: "/bin/zsh", args: ["+m", "-ic", "et --eval '(magit-status)'"], cwd: join(main, "src") },
	]);
	assert.match(h.notes[0]?.message ?? "", /^open-worktree: reviewing changes in main {2}\S+$/, "no subdirectory suffix: magit shows the whole repository");

	const configured = harness({ cwd: main, config: { command: "code .", changesCommand: "tig status" } });
	await configured.run("changes");
	await configured.run("command");
	assert.deepEqual(configured.terminal.map((call) => call.args.at(-1)), ["tig status", "code ."], "each action keeps its own command");
});

test("/inspect-changes uses the same guess and picker, with its own title", async (t) => {
	const { root, main, git } = repo(t);
	const fix = join(root, "wt");
	git(main, "worktree", "add", "--quiet", "-b", "fix", fix);
	const h = harness({ cwd: main, entries: session(`cd ${fix} && git status`) });
	await h.run("changes");
	assert.deepEqual(h.titles, ["Review changes in which worktree?"]);
	assert.match(h.selects[0]?.[0] ?? "", /^fix .*← last touched$/);
	assert.deepEqual(h.terminal.map((call) => call.cwd), [fix]);
});

test("/inspect-changes outside any git repository refuses instead of opening Pi's cwd", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-open-worktree-norepo-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const h = harness({ cwd: dir });
	await h.run("changes");
	assert.deepEqual(h.terminal, []);
	assert.deepEqual(h.tuiLog, [], "the screen is never taken over");
	assert.equal(h.notes[0]?.level, "warning");
	assert.match(h.notes[0]?.message ?? "", /no git worktree found for this session, so there are no changes to review/);
});

test("/inspect-changes still refuses a branch that has no worktree", async (t) => {
	const { main, git } = repo(t);
	git(main, "branch", "fix-abc");
	const h = harness({ cwd: main, entries: session("git switch -c fix-abc") });
	await h.run("changes");
	assert.deepEqual(h.terminal, []);
	assert.match(h.notes[0]?.message ?? "", /fix-abc is not checked out in any worktree/);
});

test("one worktree: no picker, takeover runs `et .` through the interactive shell in the repo", async (t) => {
	const { main } = repo(t);
	const h = harness({ cwd: main });
	await h.run();
	assert.deepEqual(h.selects, []);
	assert.deepEqual(h.terminal, [{ file: "/bin/zsh", args: ["+m", "-ic", "et ."], cwd: main }]);
	assert.deepEqual(h.tuiLog, ["stop", "clear", "run", "reclaim", "start", "render"], "screen released before, restored after");
	assert.match(h.notes[0]?.message ?? "", /open-worktree: opening main {2}/);
	assert.doesNotMatch(h.notes[0]?.message ?? "", / in /, "Pi runs at the root: nothing to add");
});

test("Pi in a subdirectory: the editor opens there, not at the worktree root (World: src/areas/platforms/banking)", async (t) => {
	const { main } = repo(t);
	const zone = join(main, "areas", "platforms", "banking");
	mkdirSync(zone, { recursive: true });
	const h = harness({ cwd: zone, entries: session(`cd ${zone} && git status`, `git -C ${main} log -1`) });
	await h.run();
	assert.deepEqual(h.selects, []);
	assert.deepEqual(h.terminal.map((call) => call.cwd), [zone]);
	assert.match(h.notes[0]?.message ?? "", /opening main {2}.* in areas\/platforms\/banking$/);
});

test("a sibling worktree opens at the same subdirectory when it has one, at its root when it does not", async (t) => {
	const { root, main, git } = repo(t);
	const fix = join(root, "wt");
	git(main, "worktree", "add", "--quiet", "-b", "fix", fix);

	const tracked = harness({ cwd: join(main, "src"), entries: session(`cd ${fix}`) });
	await tracked.run();
	assert.equal(tracked.titles[0], "Open which worktree? Opens src where it exists.");
	assert.deepEqual(tracked.terminal.map((call) => call.cwd), [join(fix, "src")], "src is committed, so the sibling has it");

	const local = join(main, "scratch");
	mkdirSync(local);
	const untracked = harness({ cwd: local, entries: session(`cd ${fix}`) });
	await untracked.run();
	assert.deepEqual(untracked.terminal.map((call) => call.cwd), [fix], "an untracked folder exists only in Pi's worktree");

	const back = harness({ cwd: local, entries: session(`cd ${fix}`), pick: (labels) => labels[1] });
	await back.run();
	assert.deepEqual(back.terminal.map((call) => call.cwd), [local], "picking Pi's own worktree returns to the subdirectory");
});

test("{dir} is the directory opened and {worktree} its root", async (t) => {
	const { main } = repo(t);
	const h = harness({ cwd: join(main, "src"), config: { command: "edit {dir} --root={worktree}" } });
	await h.run();
	assert.deepEqual(h.terminal.map((call) => call.args.at(-1)), [`edit '${join(main, "src")}' --root='${main}'`]);
});

test("the example from the request: worktree added on fix-abc is preselected and opened", async (t) => {
	const { root, main, git } = repo(t);
	const fix = join(root, "test-fix-abc");
	git(main, "worktree", "add", "--quiet", "-b", "fix-abc", fix);
	writeFileSync(join(fix, "change.ts"), "x\n");
	const h = harness({
		cwd: main,
		entries: session("git worktree add -b fix-abc ../test-fix-abc", "cd ../test-fix-abc && npm test"),
	});
	await h.run();
	assert.equal(h.selects.length, 1);
	const labels = h.selects[0] as string[];
	assert.equal(labels.length, 2);
	assert.match(labels[0] as string, /^fix-abc .*test-fix-abc {2}• modified {2}← last touched$/);
	assert.match(labels[1] as string, /^main /);
	assert.deepEqual(h.terminal.map((call) => call.cwd), [fix]);
});

test("a path with a newline stays intact when selected and launched", async (t) => {
	const { root, main, git } = repo(t);
	const odd = join(root, "line\nbreak ");
	git(main, "worktree", "add", "--quiet", "-b", "odd", odd);
	const h = harness({ cwd: main, entries: session(`cd '${odd}'`) });
	await h.run();
	assert.match(h.selects[0]?.[0] ?? "", /line\\nbreak .*← last touched/);
	assert.deepEqual(h.terminal.map((call) => call.cwd), [odd]);
});

test("picking another worktree opens that one; Esc opens nothing", async (t) => {
	const { root, main, git } = repo(t);
	const fix = join(root, "wt");
	git(main, "worktree", "add", "--quiet", "-b", "fix", fix);
	const entries = session(`cd ${fix}`);

	const second = harness({ cwd: main, entries, pick: (labels) => labels[1] });
	await second.run();
	assert.deepEqual(second.terminal.map((call) => call.cwd), [main]);

	const cancelled = harness({ cwd: main, entries, pick: () => undefined });
	await cancelled.run();
	assert.deepEqual(cancelled.terminal, []);
	assert.deepEqual(cancelled.tuiLog, [], "the screen is never taken over on cancel");
});

test("refuse: the session's branch exists but no worktree has it checked out", async (t) => {
	const { main, git } = repo(t);
	git(main, "branch", "fix-abc");
	const h = harness({ cwd: main, entries: session("git switch -c fix-abc") });
	await h.run();
	assert.deepEqual(h.selects, []);
	assert.deepEqual(h.terminal, []);
	assert.equal(h.notes.length, 1);
	assert.equal(h.notes[0]?.level, "warning");
	assert.match(h.notes[0]?.message ?? "", /fix-abc is not checked out in any worktree.*git switch fix-abc/);
});

test("no refusal when the branch is checked out where the session left it", async (t) => {
	const { main, git } = repo(t);
	git(main, "switch", "--quiet", "-c", "fix-abc");
	const h = harness({ cwd: main, entries: session("git switch -c fix-abc") });
	await h.run();
	assert.deepEqual(h.terminal.map((call) => call.cwd), [main]);
});

test("same-named branch in the worked-in repository cannot cause a false refusal", async (t) => {
	const { main, git } = repo(t);
	const { main: other, git: otherGit } = repo(t);
	git(main, "switch", "--quiet", "-c", "topic");
	otherGit(other, "branch", "topic");
	const h = harness({ cwd: main, entries: session(`cd '${other}' && npm test`, "git switch topic") });
	await h.run();
	assert.equal(h.selects.length, 1);
	assert.deepEqual(h.terminal.map((call) => call.cwd), [other]);
	assert.deepEqual(h.notes, []);
});

test("a branch missing its worktree in the source repository still refuses", async (t) => {
	const { main, git } = repo(t);
	const { main: other, git: otherGit } = repo(t);
	git(main, "branch", "topic");
	otherGit(other, "switch", "--quiet", "-c", "topic");
	const h = harness({ cwd: main, entries: session("git switch -c topic", `cd '${other}' && npm test`) });
	await h.run();
	assert.deepEqual(h.selects, []);
	assert.deepEqual(h.terminal, []);
	assert.match(h.notes[0]?.message ?? "", /Branch topic is not checked out/);
	assert.ok(h.notes[0]?.message.includes(main));
});

test("a removed worktree still attributes its branch to the source repository", async (t) => {
	const { main, root, git } = repo(t);
	const removed = join(root, "removed");
	git(main, "worktree", "add", "--quiet", "-b", "topic", removed);
	git(main, "worktree", "remove", removed);
	const h = harness({ cwd: main, entries: session("git worktree add -b topic ../removed") });
	await h.run();
	assert.deepEqual(h.terminal, []);
	assert.match(h.notes[0]?.message ?? "", /Branch topic is not checked out/);
});

test("takeover restores the screen even when the program cannot start, and reports why", async (t) => {
	const { main } = repo(t);
	const thrown = harness({ cwd: main, terminalResult: () => { throw new Error("boom"); } });
	await thrown.run();
	assert.deepEqual(thrown.tuiLog, ["stop", "clear", "run", "reclaim", "start", "render"]);
	assert.match(thrown.notes.at(-1)?.message ?? "", /could not run \/bin\/zsh: boom/);

	const notFound = harness({ cwd: main, terminalResult: () => ({ status: 127 }) });
	await notFound.run();
	assert.match(notFound.notes.at(-1)?.message ?? "", /exited with code 127 \(command not found/);

	const ok = harness({ cwd: main });
	await ok.run();
	assert.ok(ok.notes.every((note) => note.level === "info"), "a clean exit reports nothing alarming");
});

test("takeover takes the terminal back before Pi redraws, and says so only when it had to", async (t) => {
	const { main } = repo(t);

	const reclaimed = harness({ cwd: main, reclaim: () => "reclaimed" });
	await reclaimed.run();
	assert.deepEqual(reclaimed.tuiLog, ["stop", "clear", "run", "reclaim", "start", "render"], "reclaim runs before tui.start");
	assert.match(reclaimed.notes.at(-1)?.message ?? "", /took the terminal back from \/bin\/zsh/);
	assert.equal(reclaimed.notes.at(-1)?.level, "info");

	for (const quiet of ["owned", "not-a-terminal", "unavailable"] as const) {
		const h = harness({ cwd: main, reclaim: () => quiet });
		await h.run();
		assert.ok(!h.notes.some((note) => /terminal back/.test(note.message)), `${quiet}: nothing to report`);
		assert.ok(!h.tuiLog.some((entry) => entry.startsWith("write:")), `${quiet}: no hint printed`);
	}
});

test("takeover that cannot take the terminal back prints the way out before Pi redraws, then warns", async (t) => {
	const { main } = repo(t);
	const h = harness({ cwd: main, reclaim: () => "failed" });
	await h.run();
	const hint = h.tuiLog.findIndex((entry) => entry.startsWith("write:"));
	assert.ok(hint > h.tuiLog.indexOf("reclaim") && hint < h.tuiLog.indexOf("start"), "hint printed while the shell can still show it");
	assert.match(h.tuiLog[hint] ?? "", /type `fg` to return/);
	assert.match(h.notes.at(-1)?.message ?? "", /could not take the terminal back/);
	assert.equal(h.notes.at(-1)?.level, "warning");
});

test("takeover still restores the screen when the reclaim or the hint throws", async (t) => {
	const { main } = repo(t);
	const throwing = harness({ cwd: main, reclaim: () => { throw new Error("no perl"); } });
	await throwing.run();
	assert.deepEqual(throwing.tuiLog, ["stop", "clear", "run", "reclaim", "start", "render"]);

	const badWrite = harness({ cwd: main, reclaim: () => "failed", deps: { writeTerminal: () => { throw new Error("EPIPE"); } } });
	await badWrite.run();
	assert.deepEqual(badWrite.tuiLog, ["stop", "clear", "run", "reclaim", "start", "render"]);
	assert.match(badWrite.notes.at(-1)?.message ?? "", /could not take the terminal back/);

	const both = harness({ cwd: main, terminalResult: () => { throw new Error("boom"); }, reclaim: () => "reclaimed" });
	await both.run();
	assert.ok(both.notes.some((note) => /could not run \/bin\/zsh: boom/.test(note.message)), "the run error is still reported");
});

test("takeover outside the terminal UI refuses; no UI at all does nothing", async (t) => {
	const { main } = repo(t);
	const rpc = harness({ cwd: main, mode: "rpc" });
	await rpc.run();
	assert.deepEqual(rpc.terminal, []);
	assert.match(rpc.notes.at(-1)?.message ?? "", /takeover needs Pi's terminal UI/);

	const headless = harness({ cwd: main, hasUI: false });
	await headless.run();
	assert.deepEqual([headless.terminal, headless.notes], [[], []]);
});

test("tmux modes: refused outside tmux, run next to Pi's pane inside it, failure reported", async (t) => {
	const { main } = repo(t);
	const outside = harness({ cwd: main, config: { mode: "tmux-split" } });
	await outside.run();
	assert.deepEqual(outside.tmuxCalls, []);
	assert.match(outside.notes.at(-1)?.message ?? "", /needs tmux/);

	const env = { SHELL: "/bin/zsh", TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%7" };
	const inside = harness({ cwd: main, config: { mode: "tmux-split", tmux: { split: "below" } }, env });
	await inside.run();
	assert.deepEqual(inside.tmuxCalls, [{ args: ["split-window", "-v", "-t", "%7", "-c", main, "'/bin/zsh' '-ic' 'et .'"], cwd: main }]);
	assert.deepEqual(inside.terminal, [], "tmux modes never take over Pi's screen");

	const failing = harness({ cwd: main, config: { mode: "tmux-window" }, env, tmuxResult: { code: 1, stderr: "no server running\n" } });
	await failing.run();
	assert.match(failing.notes.at(-1)?.message ?? "", /tmux failed: no server running/);
});

test("background mode starts the command detached and reports a failure to start", async (t) => {
	const { main } = repo(t);
	const config = { mode: "background", command: "emacsclient -n {dir}" };
	const ok = harness({ cwd: main, config });
	await ok.run();
	assert.deepEqual(ok.detached, [{ file: "/bin/zsh", args: ["-ic", `emacsclient -n '${main}'`], cwd: main }]);

	const failing = harness({ cwd: main, config, detachedResult: { error: new Error("spawn ENOENT") } });
	await failing.run();
	assert.match(failing.notes.at(-1)?.message ?? "", /could not start \/bin\/zsh: spawn ENOENT/);
});

test("a broken config warns once, keeps working on defaults", async (t) => {
	const { main } = repo(t);
	const h = harness({ cwd: main, config: "{ nope" });
	await h.run();
	await h.run();
	const warnings = h.notes.filter((note) => note.level === "warning");
	assert.equal(warnings.length, 1, "the same warning is not repeated on every press");
	assert.match(warnings[0]?.message ?? "", /not valid JSON/);
	assert.equal(h.terminal.length, 2);
	assert.deepEqual(h.terminal[0]?.args, ["+m", "-ic", "et ."]);
});

test("outside any git repository: opens Pi's cwd and says so", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-open-worktree-norepo-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const h = harness({ cwd: dir });
	await h.run();
	assert.deepEqual(h.terminal.map((call) => call.cwd), [dir]);
	assert.match(h.notes[0]?.message ?? "", /no git worktree found/);
});

test("work in another repository: both repositories' worktrees are offered, the worked-in one first", async (t) => {
	const a = repo(t);
	const b = repo(t);
	const h = harness({ cwd: a.main, entries: session(`git -C ${b.main} status`) });
	await h.run();
	const labels = h.selects[0] ?? [];
	assert.equal(labels.length, 2);
	assert.ok((labels[0] as string).includes(b.main) && (labels[0] as string).endsWith("← last touched"));
	assert.ok((labels[1] as string).includes(a.main));
	assert.deepEqual(h.terminal.map((call) => call.cwd), [b.main]);
});

test("work in another repository: Pi's subdirectory is not carried into it, even when a folder of that name exists", async (t) => {
	const a = repo(t);
	const b = repo(t);
	const h = harness({ cwd: join(a.main, "src"), entries: session(`git -C ${b.main} status`) });
	await h.run();
	assert.deepEqual(h.terminal.map((call) => call.cwd), [b.main], "b/src exists, but it is not where Pi runs");
	const own = harness({ cwd: join(a.main, "src"), entries: session(`git -C ${b.main} status`), pick: (labels) => labels[1] });
	await own.run();
	assert.deepEqual(own.terminal.map((call) => call.cwd), [join(a.main, "src")]);
});

test("a second press while the picker is open is ignored", { timeout: 10_000 }, async (t) => {
	const { root, main, git } = repo(t);
	git(main, "worktree", "add", "--quiet", "-b", "x", join(root, "wt"));
	// Only the first picker waits; any later one answers at once, so a missing
	// guard shows up as a second select (red), never as a hang.
	let release: (value: string | undefined) => void = () => {};
	let opened = 0;
	const h = harness({
		cwd: main,
		pick: () => (opened++ === 0 ? new Promise((resolve) => { release = resolve; }) : undefined),
	});
	const first = h.run();
	for (let i = 0; i < 100 && h.selects.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(h.selects.length, 1, "the first picker is open");
	await h.run("shortcut");
	release(undefined);
	await first;
	assert.equal(h.selects.length, 1, "the second press opened nothing");
	assert.deepEqual(h.terminal, []);
});

test("worktreeLabel: branch or detached, home shortened, marks, control characters neutralised", () => {
	const base = { detached: false, bare: false, locked: false, prunable: false };
	assert.equal(worktreeLabel({ ...base, path: "/h/u/x", branch: "b" }, "/h/u", false), "b  ~/x");
	assert.equal(worktreeLabel({ ...base, path: "/x", detached: true, dirty: true, locked: true }, "/h/u", true), "(detached)  /x  • modified, locked  ← last touched");
	assert.equal(worktreeLabel({ ...base, path: "/x\u001b[2J", branch: "b\nc" }, "", false), "b\\nc  /x?[2J");
});

test("real processes: background mode really runs in the chosen worktree", async (t) => {
	const { root, main, git } = repo(t);
	const fix = join(root, "test-fix-abc");
	git(main, "worktree", "add", "--quiet", "-b", "fix-abc", fix);
	const out = join(root, "pwd.txt");
	const h = harness({
		cwd: main,
		entries: session("git worktree add -b fix-abc ../test-fix-abc"),
		config: { mode: "background", shell: "/bin/sh", interactive: false, command: `pwd > '${out}'` },
		deps: { startDetached: undefined as unknown as Deps["startDetached"] },
	});
	await h.run();
	for (let i = 0; i < 60 && !existsSync(out); i++) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(realpathSync(readFileSync(out, "utf8").trim()), fix);
});
