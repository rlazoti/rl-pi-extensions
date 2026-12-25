import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COORD_MAIL_CUSTOM_TYPE } from "./delivery.ts";
import coordinatorExtension, {
	BUNDLED_SKILLS_DIR,
	COORD_ROLE_ENTRY_TYPE,
	__peekPollDelayForTesting,
	childLastActivityMs,
	newestLogTsByChild,
	parseIsoMs,
	setAgentDirForTesting,
	setLauncherForTesting,
	setRexLauncherForTesting,
	setRngForTesting,
	setTerminalEnvForTesting,
	stalledChildNames,
} from "./implementation.ts";
import { SETTING_ROWS } from "./panel.ts";
import type { Probe } from "./probe-cycle.ts";
import type { ChildRecord, CoordinatorConfig, ProjectState } from "./types.ts";
import { buildFreshChildCommand, buildReopenChildCommand } from "./launcher.ts";
import { listPendingMail, mutateProjectState, readProjectState } from "./store.ts";

interface FakeSession {
	sessionId: string;
	sessionFile: string | null;
	cwd: string;
	entries: unknown[];
	hasUI: boolean;
	isIdle: boolean;
	hasPending: boolean;
	editorText: string;
	confirmAnswers: boolean[];
	confirmPrompts: Array<{ title: string; message: string }>;
	inputAnswers: Array<string | undefined>;
	editorAnswers: Array<string | undefined>;
	customHandler?: (factory: any, opts: any) => Promise<any>;
	notifications: Array<{ message: string; level: string }>;
	statuses: Map<string, string | undefined>;
	sentCustomMessages: Array<{ message: any; options: any }>;
	handlers: Map<string, Array<(...args: any[]) => any>>;
	commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
	tools: Map<string, { executionMode?: string; execute: (...args: any[]) => Promise<any> }>;
	ctx: ExtensionContext;
	emit: (eventName: string, event?: any) => Promise<any[]>;
	runCommand: (name: string, args?: string) => Promise<void>;
	callTool: (name: string, params?: Record<string, unknown>) => Promise<any>;
}

function createFakePi(opts: {
	sessionId: string;
	sessionFile?: string | null;
	cwd: string;
	entries?: unknown[];
	hasUI?: boolean;
	confirmAnswers?: boolean[];
}): FakeSession {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
	const sentCustomMessages: Array<{ message: any; options: any }> = [];

	const state: FakeSession = {
		sessionId: opts.sessionId,
		sessionFile: opts.sessionFile ?? null,
		cwd: opts.cwd,
		entries: [...(opts.entries ?? [])],
		hasUI: opts.hasUI ?? true,
		isIdle: true,
		hasPending: false,
		editorText: "",
		confirmAnswers: [...(opts.confirmAnswers ?? [])],
		confirmPrompts: [],
		inputAnswers: [],
		editorAnswers: [],
		notifications: [],
		statuses: new Map(),
		sentCustomMessages,
		handlers,
		commands,
		tools,
		ctx: null as unknown as ExtensionContext,
		async emit(eventName: string, event: any = {}) {
			const list = handlers.get(eventName) ?? [];
			const out: any[] = [];
			for (const fn of list) {
				out.push(await fn(event, state.ctx));
			}
			return out;
		},
		async runCommand(name: string, args = "") {
			const cmd = commands.get(name);
			assert.ok(cmd, `command /${name} not registered`);
			await cmd.handler(args, state.ctx);
		},
		async callTool(name: string, params: Record<string, unknown> = {}) {
			const tool = tools.get(name);
			assert.ok(tool, `tool ${name} not registered`);
			return await tool.execute(`tc_${name}`, params, new AbortController().signal, undefined, state.ctx);
		},
	};

	state.ctx = {
		cwd: state.cwd,
		hasUI: state.hasUI,
		mode: "tui",
		isIdle: () => state.isIdle,
		hasPendingMessages: () => state.hasPending,
		sessionManager: {
			getSessionId: () => state.sessionId,
			getSessionFile: () => state.sessionFile ?? undefined,
			getEntries: () => state.entries,
		},
		ui: {
			notify: (message: string, level = "info") => {
				state.notifications.push({ message, level });
			},
			setStatus: (key: string, value: string | undefined) => {
				state.statuses.set(key, value);
			},
			getEditorText: () => state.editorText,
			confirm: async (title: string, message: string) => {
				state.confirmPrompts.push({ title, message });
				await new Promise((r) => setTimeout(r, 10));
				return state.confirmAnswers.length > 0 ? state.confirmAnswers.shift()! : true;
			},
			input: async (_title: string, _placeholder?: string) => {
				return state.inputAnswers.length > 0 ? state.inputAnswers.shift() : undefined;
			},
			editor: async (_title: string, _prefill?: string) => {
				return state.editorAnswers.length > 0 ? state.editorAnswers.shift() : undefined;
			},
			custom: async (factory: any, options: any) => {
				if (state.customHandler) return await state.customHandler(factory, options);
				return undefined;
			},
		},
	} as unknown as ExtensionContext;

	const pi = {
		on: (eventName: string, handler: (...args: any[]) => any) => {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
		},
		registerCommand: (name: string, spec: any) => {
			commands.set(name, spec);
		},
		registerTool: (spec: any) => {
			tools.set(spec.name, spec);
		},
		appendEntry: (customType: string, data: unknown) => {
			state.entries.push({ type: "custom", customType, data });
		},
		sendMessage: (message: any, options: any) => {
			sentCustomMessages.push({ message, options });
			state.entries.push({
				type: "custom_message",
				customType: message.customType,
				content: message.content,
				details: message.details,
			});
		},
	} as unknown as ExtensionAPI;

	coordinatorExtension(pi);
	return state;
}

function setupTempEnv(): { root: string; agentDir: string; baseDir: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "coord-impl-"));
	const agentDir = join(root, "agent");
	const baseDir = join(root, "coordinator");
	writeFileSync(join(root, "handoff.md"), "# Handoff\n\nAcceptance item A1: pass tests.\n", "utf8");
	const savedCoordDir = process.env.PI_COORDINATOR_DIR;
	const savedRole = process.env.PI_COORD_ROLE;
	const savedProj = process.env.PI_COORD_PROJECT;
	const savedProjName = process.env.PI_COORD_PROJECT_NAME;
	const savedChild = process.env.PI_COORD_CHILD;

	process.env.PI_COORDINATOR_DIR = baseDir;
	delete process.env.PI_COORD_ROLE;
	delete process.env.PI_COORD_PROJECT;
	delete process.env.PI_COORD_PROJECT_NAME;
	delete process.env.PI_COORD_CHILD;
	setAgentDirForTesting(agentDir);
	// Neither host set: "auto" resolves to tmux regardless of the dev machine's env.
	setTerminalEnvForTesting({});

	return {
		root,
		agentDir,
		baseDir,
		cleanup: () => {
			setLauncherForTesting(null);
			setRexLauncherForTesting(null);
			setTerminalEnvForTesting(null);
			setAgentDirForTesting(null);
			if (savedCoordDir === undefined) delete process.env.PI_COORDINATOR_DIR;
			else process.env.PI_COORDINATOR_DIR = savedCoordDir;
			if (savedRole === undefined) delete process.env.PI_COORD_ROLE;
			else process.env.PI_COORD_ROLE = savedRole;
			if (savedProj === undefined) delete process.env.PI_COORD_PROJECT;
			else process.env.PI_COORD_PROJECT = savedProj;
			if (savedProjName === undefined) delete process.env.PI_COORD_PROJECT_NAME;
			else process.env.PI_COORD_PROJECT_NAME = savedProjName;
			if (savedChild === undefined) delete process.env.PI_COORD_CHILD;
			else process.env.PI_COORD_CHILD = savedChild;
			rmSync(root, { recursive: true, force: true });
		},
	};
}

const SHA_1 = "1111111111111111111111111111111111111111";

/** Move the Settings cursor with j until a row's key is focused; fail loudly if absent. */
function walkToSetting(comp: { selectedSettingKey: string; handleInput: (data: string) => void }, key: string): void {
	for (let i = 0; i < SETTING_ROWS.length + 1; i++) {
		if (comp.selectedSettingKey === key) return;
		comp.handleInput("j");
	}
	throw new Error(`Settings row "${key}" not reachable by walking down from the cursor`);
}

test("full Phase 1 flow: init, start 4 children (max 3 running -> 4th queued), report frees slot and promotes 4th, send correction", async () => {
	const env = setupTempEnv();
	const launchedWindows: Array<{ mode: string; windowName: string; cwd: string; command: string; paneId: string }> = [];
	const alivePanes = new Set<string>();
	let nextPane = 1;

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: (params) => {
			const paneId = `%${nextPane++}`;
			const windowId = `@${nextPane}`;
			alivePanes.add(paneId);
			launchedWindows.push({ mode: params.mode, windowName: params.windowName, cwd: params.cwd, command: params.command, paneId });
			return { windowId, paneId };
		},
		isTmuxPaneAlive: (paneId) => Boolean(paneId && alivePanes.has(paneId)),
	});

	const coord = createFakePi({ sessionId: "sess-coord-1", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init alpha");

		const projDir = join(env.baseDir, "alpha");
		const state0 = readProjectState(projDir);
		assert.equal(state0?.coordinator?.sessionId, "sess-coord-1");
		assert.match(coord.statuses.get("coordinator") ?? "", /^coord:alpha 0\/3/);

		// Start 4 children -> first 3 run, 4th queues!
		const handoff = join(env.root, "handoff.md");
		for (let i = 1; i <= 4; i++) {
			const res = await coord.callTool("child_start", {
				name: `w${i}`,
				handoff_path: handoff,
				worktree_path: join(env.root, `wt-${i}`),
				base_sha: SHA_1,
			});
			const txt = res.content[0].text as string;
			if (i <= 3) assert.match(txt, /Started child/);
			else assert.match(txt, /Queued child/);
		}
		assert.equal(launchedWindows.length, 3);
		assert.equal(launchedWindows[0]!.mode, "split");
		assert.equal(readProjectState(projDir)?.children.w4?.status, "queued");

		// Worktree conflict: trying to start an editing child in wt-1 is refused before confirm
		const conflictRes = await coord.callTool("child_start", {
			name: "w5",
			handoff_path: handoff,
			worktree_path: join(env.root, "wt-1"),
			base_sha: SHA_1,
		});
		assert.match(conflictRes.content[0].text, /already in use by active child "w1"/);

		// Simulate child w1 running and reporting done
		const childSessionFile = join(env.root, "w1.jsonl");
		writeFileSync(childSessionFile, "{}\n", "utf8");
		process.env.PI_COORD_ROLE = "child";
		process.env.PI_COORD_PROJECT = projDir;
		process.env.PI_COORD_PROJECT_NAME = "alpha";
		process.env.PI_COORD_CHILD = "w1";
		const w1 = createFakePi({ sessionId: "sess-w1", sessionFile: childSessionFile, cwd: join(env.root, "wt-1") });
		await w1.emit("session_start");
		delete process.env.PI_COORD_ROLE;
		delete process.env.PI_COORD_PROJECT;
		delete process.env.PI_COORD_PROJECT_NAME;
		delete process.env.PI_COORD_CHILD;

		const rep = await w1.callTool("child_report", {
			status: "done",
			summary: "Implemented A1 and ran tests.",
			commit: SHA_1,
			report_path: "STATE-w1.md",
		});
		assert.match(rep.content[0].text, /Sent done report/);
		assert.equal(readProjectState(projDir)?.children.w1?.status, "done");
		assert.equal(listPendingMail(projDir, "coordinator").length, 1);

		// Coordinator settles -> promotes queued w4 into the freed slot AND delivers w1's report!
		await coord.emit("agent_settled");
		await new Promise((r) => setTimeout(r, 30));

		assert.equal(launchedWindows.length, 4);
		assert.equal(readProjectState(projDir)?.children.w4?.status, "running");
		assert.equal(coord.sentCustomMessages.length, 1);
		assert.equal(coord.sentCustomMessages[0]!.message.customType, COORD_MAIL_CUSTOM_TYPE);
		assert.match(coord.sentCustomMessages[0]!.message.content, /This is not approval from the user\./);
		assert.match(coord.sentCustomMessages[0]!.message.content, /Implemented A1/);

		// Next settle sweeps the delivered mail from mail/coordinator/
		await coord.emit("agent_settled");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(listPendingMail(projDir, "coordinator").length, 0);

		// Coordinator sends a correction to w1 (the user confirms)
		const sendRes = await coord.callTool("child_send", {
			name: "w1",
			kind: "correction",
			finding_id: "F1",
			body: "Add missing edge test.",
		});
		assert.match(sendRes.content[0].text, /Queued correction/);
		assert.equal(readProjectState(projDir)?.children.w1?.roundsUsed, 1);
		assert.equal(listPendingMail(projDir, "w1").length, 1);

		// /coord list shows all 4 children
		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		const listMsg = coord.notifications.at(-1)?.message ?? "";
		assert.match(listMsg, /Project: alpha/);
		assert.match(listMsg, /- w1 \|/);
		assert.match(listMsg, /- w4 \| running/);

		await w1.emit("session_shutdown");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("forked session never inherits coordinator role; two coordinators in same cwd stay isolated", async () => {
	const env = setupTempEnv();
	setLauncherForTesting({ isInsideTmux: () => true, isTmuxPaneAlive: () => false });

	const coordA = createFakePi({ sessionId: "sess-A", cwd: env.root });
	const coordB = createFakePi({ sessionId: "sess-B", cwd: env.root });
	try {
		await coordA.emit("session_start");
		await coordA.runCommand("coord", "init proj-a");

		await coordB.emit("session_start");
		await coordB.runCommand("coord", "init proj-b");

		// Fork coordA: copy entries into a brand-new sessionId!
		const forked = createFakePi({
			sessionId: "sess-A-FORK",
			cwd: env.root,
			entries: coordA.entries,
		});
		await forked.emit("session_start");
		assert.ok(forked.notifications.some((n) => /Forked session does not inherit/.test(n.message)));

		const forkList = await forked.callTool("child_list");
		assert.match(forkList.content[0].text, /only available in an active coordinator session/);

		// Both real coordinators in the same cwd remain active for their own projects
		const listA = await coordA.callTool("child_list");
		const listB = await coordB.callTool("child_list");
		assert.match(listA.content[0].text, /Project: proj-a/);
		assert.match(listB.content[0].text, /Project: proj-b/);

		await forked.emit("session_shutdown");
	} finally {
		await coordA.emit("session_shutdown");
		await coordB.emit("session_shutdown");
		env.cleanup();
	}
});

test("/coord open reopens offline child via --session, asks before reopening closed child, and offers fresh start when no session file exists", async () => {
	const env = setupTempEnv();
	const reopenedCommands: string[] = [];
	const alivePanes = new Set<string>();
	let paneCounter = 10;

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: (params) => {
			const paneId = `%${paneCounter++}`;
			alivePanes.add(paneId);
			reopenedCommands.push(params.command);
			return { windowId: `@${paneCounter}`, paneId };
		},
		isTmuxPaneAlive: (paneId) => Boolean(paneId && alivePanes.has(paneId)),
	});

	const coord = createFakePi({ sessionId: "sess-coord-open", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init beta");
		const projDir = join(env.baseDir, "beta");

		await coord.callTool("child_start", {
			name: "w1",
			handoff_path: join(env.root, "handoff.md"),
			worktree_path: join(env.root, "wt-1"),
			base_sha: SHA_1,
		});

		// Case 1: killed before turn 1 wrote a session file -> /coord open offers fresh start
		alivePanes.clear();
		await coord.runCommand("coord", "open w1");
		assert.ok(coord.confirmPrompts.some((p) => /No session file/.test(p.title)));
		assert.match(reopenedCommands.at(-1)!, /PI_COORD_ROLE=child/);

		// Case 2: write a real session file, close w1, then reopen w1 -> confirms reopen and uses --session
		const sf = join(env.root, "w1-real.jsonl");
		writeFileSync(sf, "{}\n", "utf8");
		// Simulate child persisting its sessionFile
		process.env.PI_COORD_ROLE = "child";
		process.env.PI_COORD_PROJECT = projDir;
		process.env.PI_COORD_PROJECT_NAME = "beta";
		process.env.PI_COORD_CHILD = "w1";
		const w1 = createFakePi({ sessionId: "sess-w1-real", sessionFile: sf, cwd: join(env.root, "wt-1") });
		await w1.emit("session_start");
		await w1.emit("agent_settled");
		await w1.emit("session_shutdown");
		delete process.env.PI_COORD_ROLE;
		delete process.env.PI_COORD_PROJECT;
		delete process.env.PI_COORD_PROJECT_NAME;
		delete process.env.PI_COORD_CHILD;

		await coord.runCommand("coord", "close w1");
		assert.equal(readProjectState(projDir)?.children.w1?.status, "closed");
		alivePanes.clear();

		coord.confirmPrompts.length = 0;
		await coord.runCommand("coord", "open w1");
		assert.ok(coord.confirmPrompts.some((p) => /Reopen closed child/.test(p.title)));
		assert.match(reopenedCommands.at(-1)!, /--session/);
		assert.equal(readProjectState(projDir)?.children.w1?.status, "running");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("remote-write guard runs only in coordinator/child sessions, confirms with the user, and blocks without UI", async () => {
	const env = setupTempEnv();
	setLauncherForTesting({ isInsideTmux: () => true, isTmuxPaneAlive: () => false });

	const normal = createFakePi({ sessionId: "sess-normal", cwd: env.root });
	const coord = createFakePi({ sessionId: "sess-coord-guard", cwd: env.root, confirmAnswers: [false, true] });
	const headlessCoord = createFakePi({
		sessionId: "sess-headless",
		cwd: env.root,
		hasUI: false,
		entries: [
			{
				type: "custom",
				customType: COORD_ROLE_ENTRY_TYPE,
				data: {
					role: "coordinator",
					projectName: "g",
					projectDir: join(env.baseDir, "g"),
					sessionId: "sess-headless",
				},
			},
		],
	});

	try {
		// Normal session: guard is completely inert!
		await normal.emit("session_start");
		const normalRes = await normal.emit("tool_call", {
			toolName: "bash",
			input: { command: "git push origin main" },
		});
		assert.equal(normalRes[0], undefined);

		// Coordinator session: safe command allowed, declined push blocked, approved push allowed
		await coord.emit("session_start");
		await coord.runCommand("coord", "init g");

		const safeRes = await coord.emit("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'local only'" },
		});
		assert.equal(safeRes[0], undefined);

		const declinedRes = await coord.emit("tool_call", {
			toolName: "bash",
			input: { command: "git push origin HEAD" },
		});
		assert.equal(declinedRes[0]?.block, true);

		const approvedRes = await coord.emit("tool_call", {
			toolName: "bash",
			input: { command: "gh pr create --draft" },
		});
		assert.equal(approvedRes[0], undefined);

		// Headless session (no UI): blocks automatically
		await headlessCoord.emit("session_start");
		const headlessRes = await headlessCoord.emit("tool_call", {
			toolName: "bash",
			input: { command: "gh pr create --title test" },
		});
		assert.equal(headlessRes[0]?.block, true);
	} finally {
		await normal.emit("session_shutdown");
		await coord.emit("session_shutdown");
		await headlessCoord.emit("session_shutdown");
		env.cleanup();
	}
});

test("/coord pause, resume, rounds, level, coordinator replacement confirm, and handoff-changed warning", async () => {
	const env = setupTempEnv();
	const alivePanes = new Set<string>();
	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: () => {
			alivePanes.add("%99");
			return { windowId: "@99", paneId: "%99" };
		},
		isTmuxPaneAlive: (p) => Boolean(p && alivePanes.has(p)),
	});

	const c1 = createFakePi({ sessionId: "sess-c1", cwd: env.root });
	const c2 = createFakePi({ sessionId: "sess-c2", cwd: env.root, confirmAnswers: [false, true] });
	try {
		await c1.emit("session_start");
		await c1.runCommand("coord", "init gamma");
		const projDir = join(env.baseDir, "gamma");

		// Second session trying to take over: declined first, then accepted
		await c2.emit("session_start");
		await c2.runCommand("coord", "init gamma");
		assert.equal(readProjectState(projDir)?.coordinator?.sessionId, "sess-c1");
		await c2.runCommand("coord", "init gamma");
		assert.equal(readProjectState(projDir)?.coordinator?.sessionId, "sess-c2");

		// Start child, pause/resume, rounds, level
		const handoff = join(env.root, "handoff.md");
		await c2.callTool("child_start", {
			name: "w1",
			handoff_path: handoff,
			worktree_path: join(env.root, "wt-g1"),
			base_sha: SHA_1,
		});

		await c2.runCommand("coord", "pause");
		assert.equal(readProjectState(projDir)?.paused, true);
		await c2.runCommand("coord", "resume");
		assert.equal(readProjectState(projDir)?.paused, false);

		await c2.runCommand("coord", "rounds w1 5");
		assert.equal(readProjectState(projDir)?.children.w1?.maxRounds, 5);

		await c2.runCommand("coord", "level w1 ask");
		assert.equal(readProjectState(projDir)?.children.w1?.level, "ask");

		// Modify handoff after approval -> child_send confirm dialog warns about handoff change
		writeFileSync(handoff, "# Handoff changed!\n", "utf8");
		c2.confirmPrompts.length = 0;
		await c2.callTool("child_send", {
			name: "w1",
			kind: "change",
			body: "Updated scope.",
		});
		assert.ok(c2.confirmPrompts.some((p) => /Handoff file changed since approval/.test(p.message)));
	} finally {
		await c1.emit("session_shutdown");
		await c2.emit("session_shutdown");
		env.cleanup();
	}
});

test("resources_discover contributes the bundled project-coordinator skill and templates", async () => {
	const env = setupTempEnv();
	const session = createFakePi({ sessionId: "sess-res", cwd: env.root });
	try {
		const results = await session.emit("resources_discover", { cwd: env.root, reason: "startup" });
		assert.equal(results.length, 1);
		assert.deepEqual(results[0], { skillPaths: [BUNDLED_SKILLS_DIR] });
		assert.equal(existsSync(join(BUNDLED_SKILLS_DIR, "project-coordinator", "SKILL.md")), true);
		for (const tmpl of ["COORDINATOR.md", "HANDOFF.md", "STATE.md", "REPORT.md"]) {
			assert.equal(
				existsSync(join(BUNDLED_SKILLS_DIR, "project-coordinator", "templates", tmpl)),
				true,
				`missing bundled template ${tmpl}`,
			);
		}
	} finally {
		await session.emit("session_shutdown");
		env.cleanup();
	}
});

test("child_start defaults worktree_path to <projectDir>/worktrees/<name> for editing children and cwd for read_only children", async () => {
	const env = setupTempEnv();
	const prepareCalls: Array<{ worktreePath: string; createFromRepo?: string }> = [];

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => {
			prepareCalls.push({ worktreePath: params.worktreePath, createFromRepo: params.createFromRepo });
			return {
				ok: true,
				worktreePath: params.worktreePath,
				headSha: params.baseSha.toLowerCase(),
				created: Boolean(params.createFromRepo),
			};
		},
		openTmuxTarget: () => ({ windowId: "@1", paneId: "%1" }),
		isTmuxPaneAlive: () => true,
	});

	const coord = createFakePi({ sessionId: "sess-default-wt", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init wtdefault");
		const projDir = join(env.baseDir, "wtdefault");
		const handoff = join(env.root, "handoff.md");

		// Editing child: omitting worktree_path creates <projectDir>/worktrees/w1 from cwd
		const okRes = await coord.callTool("child_start", {
			name: "w1",
			handoff_path: handoff,
			base_sha: SHA_1,
		});
		assert.match(okRes.content[0].text, /Started child "w1"/);
		assert.equal(prepareCalls[0]?.worktreePath, join(projDir, "worktrees", "w1"));
		assert.equal(prepareCalls[0]?.createFromRepo, env.root);

		// Read-only child: omitting worktree_path defaults to cwd with no new worktree created
		const roRes = await coord.callTool("child_start", {
			name: "w2",
			handoff_path: handoff,
			base_sha: SHA_1,
			read_only: true,
		});
		assert.match(roRes.content[0].text, /Started child "w2"/);
		assert.equal(prepareCalls[1]?.worktreePath, env.root);
		assert.equal(prepareCalls[1]?.createFromRepo, undefined);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("child_start and child_send declare sequential executionMode and serialize concurrent calls with live slot counts", async () => {
	const env = setupTempEnv();
	let nextPane = 1;
	const alivePanes = new Set<string>();

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: true,
		}),
		openTmuxTarget: () => {
			const paneId = `%${nextPane++}`;
			alivePanes.add(paneId);
			return { windowId: "@1", paneId };
		},
		isTmuxPaneAlive: (p) => Boolean(p && alivePanes.has(p)),
	});

	const coord = createFakePi({ sessionId: "sess-seq", cwd: env.root });
	const takeover = createFakePi({ sessionId: "sess-takeover", cwd: env.root, confirmAnswers: [false] });
	try {
		assert.equal(coord.tools.get("child_start")?.executionMode, "sequential");
		assert.equal(coord.tools.get("child_send")?.executionMode, "sequential");

		await coord.emit("session_start");
		await coord.runCommand("coord", "init seqproj");
		const handoff = join(env.root, "handoff.md");

		// Fire 4 child_start calls concurrently -> must serialize in order with live slot counts!
		const results = await Promise.all([
			coord.callTool("child_start", { name: "a", handoff_path: handoff, base_sha: SHA_1 }),
			coord.callTool("child_start", { name: "b", handoff_path: handoff, base_sha: SHA_1 }),
			coord.callTool("child_start", { name: "c", handoff_path: handoff, base_sha: SHA_1 }),
			coord.callTool("child_start", { name: "d", handoff_path: handoff, base_sha: SHA_1 }),
		]);

		assert.deepEqual(
			coord.confirmPrompts.map((p) => p.title),
			['Start child "a"?', 'Start child "b"?', 'Start child "c"?', 'Start child "d"?'],
		);
		assert.match(coord.confirmPrompts[0]!.message, /Slots: 0\/3 running, 0 queued \(starts now\)/);
		assert.match(coord.confirmPrompts[1]!.message, /Slots: 1\/3 running, 0 queued \(starts now\)/);
		assert.match(coord.confirmPrompts[2]!.message, /Slots: 2\/3 running, 0 queued \(starts now\)/);
		assert.match(coord.confirmPrompts[3]!.message, /Slots: 3\/3 running, 0 queued \(will queue until a slot frees\)/);
		assert.match(results[3]!.content[0].text, /Queued child "d"/);

		// Verify takeover prompt includes Bound at, Directory, and Tracked children count
		await takeover.emit("session_start");
		await takeover.runCommand("coord", "init seqproj");
		assert.equal(takeover.confirmPrompts.length, 1);
		assert.match(takeover.confirmPrompts[0]!.message, /Bound at:/);
		assert.match(takeover.confirmPrompts[0]!.message, /Directory:/);
		assert.match(takeover.confirmPrompts[0]!.message, /Tracked children: 4/);
	} finally {
		await coord.emit("session_shutdown");
		await takeover.emit("session_shutdown");
		env.cleanup();
	}
});

test("batch child_start approves 4 children in 1 dialog (3 running, 1 queued) and rejects intra-batch worktree conflict", async () => {
	const env = setupTempEnv();
	let nextPane = 1;
	const alivePanes = new Set<string>();

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: true,
		}),
		openTmuxTarget: () => {
			const paneId = `%${nextPane++}`;
			alivePanes.add(paneId);
			return { windowId: "@1", paneId };
		},
		isTmuxPaneAlive: (p) => Boolean(p && alivePanes.has(p)),
	});

	const coord = createFakePi({ sessionId: "sess-batch", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init batchproj");
		const projDir = join(env.baseDir, "batchproj");
		const handoff = join(env.root, "handoff.md");

		// Intra-batch worktree conflict -> rejected before any dialog!
		const badBatch = await coord.callTool("child_start", {
			children: [
				{ name: "x", handoff_path: handoff, worktree_path: join(env.root, "same-wt"), base_sha: SHA_1 },
				{ name: "y", handoff_path: handoff, worktree_path: join(env.root, "same-wt"), base_sha: SHA_1 },
			],
		});
		assert.match(badBatch.content[0].text, /Batch worktree conflict/);
		assert.equal(coord.confirmPrompts.length, 0);
		assert.equal(Object.keys(readProjectState(projDir)?.children ?? {}).length, 0);

		// Valid 4-child batch -> exactly 1 confirm dialog, 3 started, 1 queued!
		const okBatch = await coord.callTool("child_start", {
			children: [
				{ name: "a", handoff_path: handoff, base_sha: SHA_1 },
				{ name: "b", handoff_path: handoff, base_sha: SHA_1 },
				{ name: "c", handoff_path: handoff, base_sha: SHA_1 },
				{ name: "d", handoff_path: handoff, base_sha: SHA_1 },
			],
		});
		assert.equal(coord.confirmPrompts.length, 1);
		assert.equal(coord.confirmPrompts[0]!.title, "Start 4 children (3 start now, 1 queued)?");
		assert.match(okBatch.content[0].text, /Approved 4\/4 children \(3 started, 1 queued\)/);
		const st = readProjectState(projDir)!;
		assert.equal(st.children.a?.status, "running");
		assert.equal(st.children.b?.status, "running");
		assert.equal(st.children.c?.status, "running");
		assert.equal(st.children.d?.status, "queued");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("Phase 2 bounded autonomy: 3 automatic correction rounds stop at limit, repeated finding/handoff edit/unquoted answer/change confirm, ask-first always confirms", async () => {
	const env = setupTempEnv();
	let nextPane = 1;
	const alivePanes = new Set<string>();

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: true,
		}),
		openTmuxTarget: () => {
			const paneId = `%${nextPane++}`;
			alivePanes.add(paneId);
			return { windowId: "@1", paneId };
		},
		isTmuxPaneAlive: (p) => Boolean(p && alivePanes.has(p)),
	});

	const coord = createFakePi({ sessionId: "sess-bounded", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init boundedproj");
		const projDir = join(env.baseDir, "boundedproj");
		const handoff = join(env.root, "handoff.md");

		await coord.callTool("child_start", {
			children: [
				{ name: "b1", handoff_path: handoff, base_sha: SHA_1, level: "bounded" },
				{ name: "a1", handoff_path: handoff, base_sha: SHA_1, level: "ask" },
			],
		});
		coord.confirmPrompts.length = 0;

		// 1. Rounds 1..3 on bounded child b1 -> 0 confirm dialogs!
		for (let i = 1; i <= 3; i++) {
			const r = await coord.callTool("child_send", {
				name: "b1",
				kind: "correction",
				finding_id: `F${i}`,
				acceptance_item: "A1: pass tests",
				evidence: `failing test #${i}`,
				body: `Fix F${i}`,
			});
			assert.match(r.content[0].text, /Automatically queued correction/);
		}
		assert.equal(coord.confirmPrompts.length, 0);
		assert.equal(readProjectState(projDir)?.children.b1?.roundsUsed, 3);
		assert.equal(readProjectState(projDir)?.children.b1?.autoMessagesUsed, 3);

		// 2. Round 4 -> REFUSED without opening a confirm dialog!
		const r4 = await coord.callTool("child_send", {
			name: "b1",
			kind: "correction",
			finding_id: "F4",
			acceptance_item: "A1: pass tests",
			evidence: "failing test #4",
			body: "Fix F4",
		});
		assert.match(r4.content[0].text, /Refused: Correction round limit reached/);
		assert.equal(coord.confirmPrompts.length, 0);

		// 3. Grant more rounds -> repeated finding F1 still requires confirmation!
		await coord.runCommand("coord", "rounds b1 5");
		await coord.callTool("child_send", {
			name: "b1",
			kind: "correction",
			finding_id: "f1",
			acceptance_item: "A1: pass tests",
			evidence: "F1 returned",
			body: "Fix F1 again",
		});
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.message, /already sent/);

		// 4. Answer quoting handoff verbatim -> automatic (no confirm)!
		coord.confirmPrompts.length = 0;
		const ansAuto = await coord.callTool("child_send", {
			name: "b1",
			kind: "answer",
			handoff_quote: "Acceptance item A1: pass tests.",
			body: "Yes, see A1.",
		});
		assert.match(ansAuto.content[0].text, /Automatically queued answer/);
		assert.equal(coord.confirmPrompts.length, 0);

		// 5. Answer with fabricated quote -> opens confirm dialog!
		await coord.callTool("child_send", {
			name: "b1",
			kind: "answer",
			handoff_quote: "This sentence does not exist in handoff",
			body: "Made up answer.",
		});
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.message, /not found verbatim/);

		// 6. Scope change on bounded child -> always confirms!
		coord.confirmPrompts.length = 0;
		await coord.callTool("child_send", {
			name: "b1",
			kind: "change",
			body: "Also add line 2.",
		});
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.message, /Scope or design changes/);

		// 7. Modifying handoff file -> pauses automatic sends until confirmed, then updates stored SHA!
		coord.confirmPrompts.length = 0;
		writeFileSync(handoff, "# Handoff updated\n\nAcceptance item A1: pass tests.\n", "utf8");
		await coord.callTool("child_send", {
			name: "b1",
			kind: "answer",
			handoff_quote: "Acceptance item A1: pass tests.",
			body: "After edit.",
		});
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.message, /Handoff file changed/);

		// Now that the user confirmed the new handoff, the next verbatim answer is automatic again!
		coord.confirmPrompts.length = 0;
		await coord.callTool("child_send", {
			name: "b1",
			kind: "answer",
			handoff_quote: "Acceptance item A1: pass tests.",
			body: "Second answer after re-approval.",
		});
		assert.equal(coord.confirmPrompts.length, 0);

		// 8. Ask-first child a1 still confirms valid corrections!
		coord.confirmPrompts.length = 0;
		await coord.callTool("child_send", {
			name: "a1",
			kind: "correction",
			finding_id: "F1",
			acceptance_item: "A1: pass tests",
			evidence: "repro",
			body: "Fix F1 on ask child",
		});
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.message, /ask-first mode/);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("/coord close closes child tmux panes with rebalance, confirms running children, and supports multiple names and --all", async () => {
	const env = setupTempEnv();
	let nextPane = 1;
	const alivePanes = new Set<string>();
	const closedPanes: Array<{ paneId: string; windowId?: string | null; rebalance?: boolean }> = [];

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: true,
		}),
		openTmuxTarget: () => {
			const paneId = `%${nextPane++}`;
			alivePanes.add(paneId);
			return { windowId: "@7", paneId };
		},
		isTmuxPaneAlive: (p) => Boolean(p && alivePanes.has(p)),
		closeTmuxPane: (paneId, opts) => {
			if (!paneId || !alivePanes.has(paneId)) return false;
			alivePanes.delete(paneId);
			closedPanes.push({ paneId, windowId: opts?.windowId, rebalance: opts?.rebalance });
			return true;
		},
	});

	const coord = createFakePi({ sessionId: "sess-close-panes", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init closeproj");
		const projDir = join(env.baseDir, "closeproj");
		const handoff = join(env.root, "handoff.md");

		await coord.callTool("child_start", {
			children: [
				{ name: "a", handoff_path: handoff, base_sha: SHA_1 },
				{ name: "b", handoff_path: handoff, base_sha: SHA_1 },
				{ name: "c", handoff_path: handoff, base_sha: SHA_1 },
			],
		});

		// Mark a & b done (no confirm needed on close); leave c running (asks confirm)
		const sf = join(env.root, "done.jsonl");
		writeFileSync(sf, "{}\n", "utf8");
		for (const name of ["a", "b"]) {
			process.env.PI_COORD_ROLE = "child";
			process.env.PI_COORD_PROJECT = projDir;
			process.env.PI_COORD_PROJECT_NAME = "closeproj";
			process.env.PI_COORD_CHILD = name;
			const ch = createFakePi({ sessionId: `sess-${name}`, sessionFile: sf, cwd: env.root });
			await ch.emit("session_start");
			await ch.callTool("child_report", { status: "done", summary: `${name} done` });
			await ch.emit("session_shutdown");
			delete process.env.PI_COORD_ROLE;
			delete process.env.PI_COORD_PROJECT;
			delete process.env.PI_COORD_PROJECT_NAME;
			delete process.env.PI_COORD_CHILD;
		}

		// Close a and b together -> closes both panes with rebalance=true, zero confirm dialogs!
		coord.confirmPrompts.length = 0;
		await coord.runCommand("coord", "close a b");
		assert.equal(coord.confirmPrompts.length, 0);
		assert.equal(closedPanes.length, 2);
		assert.equal(closedPanes[0]!.rebalance, true);
		assert.equal(closedPanes[0]!.windowId, "@7");
		assert.equal(readProjectState(projDir)?.children.a?.status, "closed");
		assert.equal(readProjectState(projDir)?.children.b?.status, "closed");
		// Session file stays preserved so /coord open still works
		assert.equal(readProjectState(projDir)?.children.a?.sessionFile, sf);

		// /coord close --all -> only c remains (running) -> asks confirm, then closes c's pane!
		await coord.runCommand("coord", "close --all");
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.title, /Close running child "c"\?/);
		assert.equal(closedPanes.length, 3);
		assert.equal(readProjectState(projDir)?.children.c?.status, "closed");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("/coord close auto-removes safe worktrees, asks on dirty/unmerged ones, and /coord cleanup sweeps once safe", async () => {
	const env = setupTempEnv();
	let nextPane = 1;
	const alivePanes = new Set<string>();
	const removedWorktrees: Array<{ path: string; force: boolean }> = [];
	const worktreeState = new Map<string, { exists: boolean; safe: boolean; reason: string }>();

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => {
			worktreeState.set(params.worktreePath, { exists: true, safe: true, reason: "" });
			return {
				ok: true,
				worktreePath: params.worktreePath,
				headSha: params.baseSha.toLowerCase(),
				created: true,
			};
		},
		openTmuxTarget: () => {
			const paneId = `%${nextPane++}`;
			alivePanes.add(paneId);
			return { windowId: "@8", paneId };
		},
		isTmuxPaneAlive: (p) => Boolean(p && alivePanes.has(p)),
		closeTmuxPane: (paneId) => {
			if (!paneId) return false;
			alivePanes.delete(paneId);
			return true;
		},
		inspectWorktreeForRemoval: ({ worktreePath, readOnly }) => {
			if (readOnly) {
				return {
					exists: true,
					eligible: false,
					safe: false,
					repoRoot: null,
					mainRepoRoot: null,
					reasons: ["read-only shared worktree"],
				};
			}
			const st = worktreeState.get(worktreePath);
			if (!st || !st.exists) {
				return {
					exists: false,
					eligible: false,
					safe: true,
					repoRoot: null,
					mainRepoRoot: null,
					reasons: ["already absent"],
				};
			}
			return {
				exists: true,
				eligible: true,
				safe: st.safe,
				repoRoot: worktreePath,
				mainRepoRoot: env.root,
				reasons: st.safe ? [] : [st.reason],
			};
		},
		removeWorktree: (inspection, opts) => {
			removedWorktrees.push({ path: inspection.repoRoot!, force: Boolean(opts?.force) });
			const st = worktreeState.get(inspection.repoRoot!);
			if (st) st.exists = false;
			return { ok: true, command: `git worktree remove ${inspection.repoRoot}` };
		},
	});

	// Decline force-remove on the unsafe worktree during /coord close!
	const coord = createFakePi({ sessionId: "sess-wt-close", cwd: env.root, confirmAnswers: [true, false] });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init wtclose");
		const projDir = join(env.baseDir, "wtclose");
		const handoff = join(env.root, "handoff.md");

		await coord.callTool("child_start", {
			children: [
				{ name: "clean", handoff_path: handoff, base_sha: SHA_1 },
				{ name: "unmerged", handoff_path: handoff, base_sha: SHA_1 },
			],
		});

		// Mark both children done so running-child confirm doesn't trigger
		for (const name of ["clean", "unmerged"]) {
			process.env.PI_COORD_ROLE = "child";
			process.env.PI_COORD_PROJECT = projDir;
			process.env.PI_COORD_PROJECT_NAME = "wtclose";
			process.env.PI_COORD_CHILD = name;
			const ch = createFakePi({ sessionId: `sess-${name}`, cwd: env.root });
			await ch.emit("session_start");
			await ch.callTool("child_report", { status: "done", summary: "done" });
			await ch.emit("session_shutdown");
			delete process.env.PI_COORD_ROLE;
			delete process.env.PI_COORD_PROJECT;
			delete process.env.PI_COORD_PROJECT_NAME;
			delete process.env.PI_COORD_CHILD;
		}

		// Mark unmerged child's worktree as having a detached unmerged commit
		const unmergedWt = join(projDir, "worktrees", "unmerged");
		worktreeState.set(unmergedWt, { exists: true, safe: false, reason: "1 detached commit(s) not on any branch" });

		// Close both: clean removes automatically (0 confirms); unmerged asks and the user declines (kept!)
		coord.confirmPrompts.length = 0;
		await coord.runCommand("coord", "close clean unmerged");
		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.title, /Force-remove worktree for "unmerged"\?/);
		assert.equal(removedWorktrees.length, 1);
		assert.equal(removedWorktrees[0]!.path, join(projDir, "worktrees", "clean"));
		assert.equal(removedWorktrees[0]!.force, false);
		assert.equal(worktreeState.get(unmergedWt)?.exists, true);

		// Later, after integration merges the commit, unmerged becomes safe -> /coord cleanup sweeps it with 0 confirms!
		worktreeState.set(unmergedWt, { exists: true, safe: true, reason: "" });
		coord.confirmPrompts.length = 0;
		await coord.runCommand("coord", "cleanup");
		assert.equal(coord.confirmPrompts.length, 0);
		assert.equal(removedWorktrees.length, 2);
		assert.equal(removedWorktrees[1]!.path, unmergedWt);
		assert.equal(worktreeState.get(unmergedWt)?.exists, false);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("external pre-existing worktrees (managedWorktree: false) are NEVER removed on /coord close or /coord cleanup, and guardedCommands controls exactly which CLIs are guarded", async () => {
	const env = setupTempEnv();
	const removedPaths: string[] = [];
	const externalWt = join(env.root, "external-tree");

	// Write coordinator.json with a custom guardedCommands list (without git push)
	const fs = await import("node:fs");
	fs.mkdirSync(env.agentDir, { recursive: true });
	fs.writeFileSync(
		join(env.agentDir, "coordinator.json"),
		JSON.stringify({ guardedCommands: ["mycli submit"] }),
		"utf8",
	);

	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			// Simulate pre-existing external worktree (not created by coordinator!)
			created: false,
		}),
		openTmuxTarget: () => ({ windowId: "@1", paneId: "%1" }),
		isTmuxPaneAlive: () => false,
		closeTmuxPane: () => false,
		inspectWorktreeForRemoval: ({ worktreePath }) => ({
			exists: true,
			eligible: true,
			safe: true,
			repoRoot: worktreePath,
			mainRepoRoot: env.root,
			reasons: [],
		}),
		removeWorktree: (inspection) => {
			removedPaths.push(inspection.repoRoot!);
			return { ok: true, command: "git worktree remove" };
		},
	});

	const coord = createFakePi({ sessionId: "sess-ext", cwd: env.root, confirmAnswers: [true, false] });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init extproj");
		const handoff = join(env.root, "handoff.md");

		await coord.callTool("child_start", {
			name: "ext",
			handoff_path: handoff,
			worktree_path: externalWt,
			base_sha: SHA_1,
		});

		await coord.runCommand("coord", "close ext");
		await coord.runCommand("coord", "cleanup");
		assert.deepEqual(removedPaths, []);

		// Custom guarded command from coordinator.json is intercepted and blocked when declined
		const blocked = await coord.emit("tool_call", {
			toolName: "bash",
			input: { command: "mycli submit --stack" },
		});
		assert.equal(blocked[0]?.block, true);

		// Command omitted from guardedCommands passes through without blocking
		const allowed = await coord.emit("tool_call", {
			toolName: "bash",
			input: { command: "git push origin main" },
		});
		assert.equal(allowed[0], undefined);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("/coord popup in non-coordinator session initializes project via input and /coord settings saves config", async () => {
	const env = setupTempEnv();
	setLauncherForTesting({ isInsideTmux: () => true, isTmuxPaneAlive: () => false });

	const session = createFakePi({ sessionId: "sess-popup", cwd: env.root });
	session.inputAnswers.push("popup-proj");
	session.editorAnswers.push("mycli deploy\n# comment\nmycli publish\nmycli deploy\n");

	let customCalls = 0;
	const fakeTui = { terminal: { rows: 28, columns: 100 }, requestRender() {} };
	const fakeTheme = { bold: (s: string) => s, fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, getBgAnsi: () => "" };

	session.customHandler = async (factory: any) => {
		customCalls += 1;
		return await new Promise((resolve) => {
			const comp = factory(fakeTui, fakeTheme, {}, resolve);
			if (customCalls === 1) {
				// First open: non-coordinator -> press 'i' to trigger init
				comp.handleInput("i");
			} else if (customCalls === 2) {
				// Reopened after init -> Settings tab. Navigate by setting key, never by fixed row
				// index: adding "Terminal backend" shifted every row below it once.
				comp.handleInput("\t");
				walkToSetting(comp, "launchMode");
				comp.handleInput(" ");
				setTimeout(() => {
					walkToSetting(comp, "guardedCommands");
					comp.handleInput("\r");
				}, 15);
			} else if (customCalls === 3) {
				// Reopened after editing guardedCommands -> Esc to close
				comp.handleInput("\u001b");
			}
		});
	};

	try {
		await session.emit("session_start");
		await session.runCommand("coord", "");

		assert.equal(customCalls, 3);
		const projDir = join(env.baseDir, "popup-proj");
		assert.equal(readProjectState(projDir)?.coordinator?.sessionId, "sess-popup");

		const savedCfg = JSON.parse(
			(await import("node:fs")).readFileSync(join(env.agentDir, "coordinator.json"), "utf8"),
		);
		assert.equal(savedCfg.launchMode, "window");
		assert.deepEqual(savedCfg.guardedCommands, ["mycli deploy", "mycli publish"]);
	} finally {
		await session.emit("session_shutdown");
		env.cleanup();
	}
});

// ---------------------------------------------------------------------------
// Terminal backend wiring: the rex ops, the config/env matrix, record-field
// storage, close routing, the D3 split fallback, and the tmux regression pin
// (tmux-only users must keep sending the base commit's launcher parameters).
// ---------------------------------------------------------------------------

interface BackendHarness {
	env: ReturnType<typeof setupTempEnv>;
	tmuxOpens: Array<Record<string, unknown>>;
	tmuxCloseArgs: Array<{ paneId: string | null; options: Record<string, unknown> | undefined }>;
	rexOpens: Array<Record<string, unknown>>;
	rexAliveChecks: Array<{ blockId: string | null; session?: string; rexBinary?: string }>;
	rexProbeCalls: Array<{ blockIds: string[]; session?: string; rexBinary?: string }>;
	rexCloseBlocks: Array<{ blockId: string | null; options?: Record<string, unknown> }>;
	rexCloseSessions: Array<{ sessionId: string }>;
	liveBlocks: Set<string>;
}

/**
 * Temp env + fake tmux ops + fake rex ops + pinned terminal env.
 * The fakes record what the wiring hands the launcher modules; the real
 * launcher.ts / rex-launcher.ts argv builders are tested in their own files.
 */
function setupBackendCase(cfg: {
	terminal?: "auto" | "tmux" | "rex";
	launchMode?: "split" | "window";
	rexBinary?: string;
	terminalEnv: { TMUX?: string; REX_BLOCK?: string };
}): BackendHarness {
	const env = setupTempEnv();
	const h: BackendHarness = {
		env,
		tmuxOpens: [],
		tmuxCloseArgs: [],
		rexOpens: [],
		rexAliveChecks: [],
		rexProbeCalls: [],
		rexCloseBlocks: [],
		rexCloseSessions: [],
		liveBlocks: new Set(),
	};
	if (cfg.terminal || cfg.launchMode || cfg.rexBinary !== undefined) {
		mkdirSync(env.agentDir, { recursive: true });
		writeFileSync(
			join(env.agentDir, "coordinator.json"),
			JSON.stringify({
				...(cfg.terminal ? { terminal: cfg.terminal } : {}),
				...(cfg.launchMode ? { launchMode: cfg.launchMode } : {}),
				...(cfg.rexBinary !== undefined ? { rexBinary: cfg.rexBinary } : {}),
			}),
			"utf8",
		);
	}
	setTerminalEnvForTesting(cfg.terminalEnv);

	const livePanes = new Set<string>();
	let nextPane = 1;
	setLauncherForTesting({
		isInsideTmux: () => Boolean(cfg.terminalEnv.TMUX),
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: (params) => {
			h.tmuxOpens.push({ ...params });
			const paneId = `%${nextPane++}`;
			const windowId = `@${nextPane}`;
			livePanes.add(paneId);
			return { windowId, paneId };
		},
		isTmuxPaneAlive: (paneId) => Boolean(paneId && livePanes.has(paneId)),
		closeTmuxPane: (paneId, options) => {
			h.tmuxCloseArgs.push({ paneId: paneId ?? null, options: options ? { ...options } : undefined });
			return Boolean(paneId && livePanes.delete(paneId));
		},
	});
	setRexLauncherForTesting({
		isInsideRex: () => Boolean(cfg.terminalEnv.REX_BLOCK),
		openRexTarget: (params) => {
			h.rexOpens.push({ ...params });
			const n = h.rexOpens.length;
			const blockId = `block:fake-${n}`;
			h.liveBlocks.add(blockId);
			// Split blocks live in the coordinator's own session: if the wiring ever
			// stored this id, a later teardown would `rex kill` the coordinator.
			return params.mode === "window"
				? { sessionId: `session:fake-${n}`, windowId: `window:fake-${n}`, blockId }
				: { sessionId: "session:coordinator-own", windowId: "window:coordinator", blockId };
		},
		isRexBlockAlive: (blockId, options) => {
			h.rexAliveChecks.push({
				blockId: blockId ?? null,
				session: options?.session,
				rexBinary: options?.rexBinary,
			});
			return Boolean(blockId && h.liveBlocks.has(blockId));
		},
		probeBlocks: (options) => {
			h.rexProbeCalls.push({
				blockIds: [...options.blockIds],
				session: options.session,
				rexBinary: options.rexBinary,
			});
			return new Map(
				options.blockIds.map((id) => [id, (h.liveBlocks.has(id) ? "alive" : "absent") as Probe]),
			);
		},
		closeRexBlock: (blockId, options) => {
			h.rexCloseBlocks.push({ blockId: blockId ?? null, ...(options ? { options: { ...options } } : {}) });
			return Boolean(blockId && h.liveBlocks.delete(blockId));
		},
		closeRexSession: (sessionId) => {
			h.rexCloseSessions.push({ sessionId: String(sessionId) });
			return true;
		},
	});
	return h;
}

async function startOneChild(coord: FakeSession, root: string, name = "w1") {
	return await coord.callTool("child_start", {
		name,
		handoff_path: join(root, "handoff.md"),
		worktree_path: join(root, `wt-${name}`),
		base_sha: SHA_1,
	});
}

test("terminal backend matrix: config + env pick the rex or tmux backend; no host refuses naming both", async () => {
	const cases = [
		{ name: "auto + TMUX -> tmux", terminalEnv: { TMUX: "/tmp/tmux-501/sock" }, expect: "tmux" as const },
		{ name: "auto + REX_BLOCK -> rex", terminalEnv: { REX_BLOCK: "block:coord" }, expect: "rex" as const },
		{
			name: "auto + both -> tmux (pane the session lives in)",
			terminalEnv: { TMUX: "/tmp/tmux-501/sock", REX_BLOCK: "block:coord" },
			expect: "tmux" as const,
		},
		{
			name: "explicit rex wins over a tmux pane",
			terminal: "rex" as const,
			terminalEnv: { TMUX: "/tmp/tmux-501/sock" },
			expect: "rex" as const,
		},
		{
			name: "explicit tmux wins inside a rex pane",
			terminal: "tmux" as const,
			terminalEnv: { REX_BLOCK: "block:coord" },
			expect: "tmux" as const,
		},
		{ name: "auto + neither -> refuse", terminalEnv: {}, expect: "refuse" as const },
	];

	for (const c of cases) {
		const h = setupBackendCase({ terminal: c.terminal, launchMode: "window", terminalEnv: c.terminalEnv });
		const coord = createFakePi({ sessionId: `sess-${c.name.replace(/\W+/g, "-")}`, cwd: h.env.root });
		try {
			await coord.emit("session_start");
			await coord.runCommand("coord", "init matrix");
			const res = await startOneChild(coord, h.env.root);
			const txt = res.content[0].text as string;

			if (c.expect === "refuse") {
				assert.match(txt, /tmux/, c.name);
				assert.match(txt, /rex/, c.name);
				assert.equal(h.tmuxOpens.length, 0, c.name);
				assert.equal(h.rexOpens.length, 0, c.name);
				// /coord open refuses the same way, naming both hosts.
				await coord.runCommand("coord", "open w1");
				const openNote = coord.notifications.find((n) => n.message.includes("/coord open"));
				assert.ok(openNote && openNote.message.includes("tmux") && openNote.message.includes("rex"), c.name);
			} else if (c.expect === "tmux") {
				assert.equal(h.tmuxOpens.length, 1, c.name);
				assert.equal(h.rexOpens.length, 0, c.name);
			} else {
				assert.equal(h.rexOpens.length, 1, c.name);
				assert.equal(h.tmuxOpens.length, 0, c.name);
			}
		} finally {
			await coord.emit("session_shutdown");
			h.env.cleanup();
		}
	}
});

test("rex window launch: block/window/session ids land in the record, PI_COORD_* ride the env map", async () => {
	const h = setupBackendCase({
		terminal: "rex",
		launchMode: "window",
		rexBinary: "rex-test-bin",
		terminalEnv: { REX_BLOCK: "block:coord" },
	});
	const coord = createFakePi({ sessionId: "sess-rex-win", cwd: h.env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init rexproj");
		const wt = join(h.env.root, "wt-w1");
		const res = await startOneChild(coord, h.env.root);
		assert.match(res.content[0].text, /Started child "w1" in rex block block:fake-1\./);

		assert.equal(h.rexOpens.length, 1);
		const p = h.rexOpens[0]!;
		assert.equal(p.mode, "window");
		assert.equal(p.windowName, "rexproj:w1");
		assert.equal(p.cwd, wt);
		assert.equal(p.rexBinary, "rex-test-bin");
		assert.equal(p.targetBlock, undefined);
		assert.deepEqual(p.env, {
			PI_COORD_ROLE: "child",
			PI_COORD_PROJECT: join(h.env.baseDir, "rexproj"),
			PI_COORD_PROJECT_NAME: "rexproj",
			PI_COORD_CHILD: "w1",
		});
		// The command is the shared buildFreshChildCommand string (env -u hygiene intact).
		const cmd = p.command as string;
		assert.ok(cmd.includes("'PI_COORD_CHILD=w1'"), cmd);
		assert.ok(cmd.startsWith("'env' '-u'"), cmd);

		const rec = readProjectState(join(h.env.baseDir, "rexproj"))!.children.w1!;
		assert.equal(rec.tmuxPaneId, "block:fake-1");
		assert.equal(rec.tmuxWindowId, "window:fake-1");
		assert.equal(rec.rexSessionId, "session:fake-1");
	} finally {
		await coord.emit("session_shutdown");
		h.env.cleanup();
	}
});

test("rex split launch anchors on the coordinator block, stores no session id, and closes by block", async () => {
	const h = setupBackendCase({ terminal: "auto", launchMode: "split", rexBinary: "rex-test-bin", terminalEnv: { REX_BLOCK: "block:coord" } });
	const coord = createFakePi({ sessionId: "sess-rex-split", cwd: h.env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init splitproj");
		await startOneChild(coord, h.env.root);

		assert.equal(h.rexOpens.length, 1);
		const p = h.rexOpens[0]!;
		assert.equal(p.mode, "split");
		assert.equal(p.targetBlock, "block:coord");
		assert.equal(p.rexBinary, "rex-test-bin");
		// Inside a Rex pane there is no fallback: no window-degradation warning.
		assert.equal(coord.notifications.find((n) => n.message.includes("new rex window")), undefined);

		const rec = readProjectState(join(h.env.baseDir, "splitproj"))!.children.w1!;
		assert.equal(rec.tmuxPaneId, "block:fake-1");
		// The split block lives in the COORDINATOR's session (fake returns its id here).
		// Storing it would let teardown kill the coordinator, so it must stay unset.
		assert.equal(rec.rexSessionId, undefined);

		await coord.runCommand("coord", "close w1");
		// Close names the rex block in the confirmation and routes to block close.
		const confirm = coord.confirmPrompts.find((c) => c.title.includes('Close running child "w1"'));
		assert.ok(confirm && confirm.message.includes("rex block block:fake-1"), JSON.stringify(coord.confirmPrompts));
		assert.deepEqual(h.rexCloseBlocks.map((c) => c.blockId), ["block:fake-1"]);
		assert.equal(h.rexCloseBlocks[0]!.options?.rexBinary, "rex-test-bin");
		assert.equal(h.rexCloseSessions.length, 0, "split children must never trigger a session kill");
		// The liveness check carries the resolved binary (no session anchor to pass).
		const alive = h.rexAliveChecks.find((c) => c.blockId === "block:fake-1");
		assert.ok(alive && alive.rexBinary === "rex-test-bin", JSON.stringify(h.rexAliveChecks));

		const closed = readProjectState(join(h.env.baseDir, "splitproj"))!.children.w1!;
		assert.equal(closed.status, "closed");
		assert.equal(closed.tmuxPaneId, null);
		assert.equal(closed.tmuxWindowId, null);
		assert.equal(closed.rexSessionId, undefined);
	} finally {
		await coord.emit("session_shutdown");
		h.env.cleanup();
	}
});

test("rex split without REX_BLOCK degrades to one window launch with a warning (D3); close uses session kill", async () => {
	const h = setupBackendCase({ terminal: "rex", launchMode: "split", terminalEnv: { TMUX: "/tmp/tmux-501/sock" } });
	const coord = createFakePi({ sessionId: "sess-rex-d3", cwd: h.env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init d3proj");
		await startOneChild(coord, h.env.root);

		assert.equal(h.rexOpens.length, 1);
		// Never anchor on someone else's focused block; degrade to a window launch.
		assert.equal(h.rexOpens[0]!.mode, "window");
		assert.equal(h.rexOpens[0]!.targetBlock, undefined);
		const warn = coord.notifications.find((n) => n.level === "warning" && n.message.includes("new rex window"));
		assert.ok(warn && warn.message.includes("d3proj:w1"), JSON.stringify(coord.notifications));

		const rec = readProjectState(join(h.env.baseDir, "d3proj"))!.children.w1!;
		assert.equal(rec.rexSessionId, "session:fake-1");

		await coord.runCommand("coord", "close w1");
		// The degraded launch is a real window child: teardown kills its own session.
		assert.deepEqual(h.rexCloseSessions.map((c) => c.sessionId), ["session:fake-1"]);
		assert.equal(h.rexCloseBlocks.length, 0);
	} finally {
		await coord.emit("session_shutdown");
		h.env.cleanup();
	}
});

test("tmux regression pin: TMUX + auto hand the launcher exactly the base-commit params (open, close, reopen)", async () => {
	// No coordinator.json: defaults (terminal auto, launchMode split).
	const h = setupBackendCase({ terminalEnv: { TMUX: "/tmp/tmux-501/sock" } });
	const coord = createFakePi({ sessionId: "sess-pin", cwd: h.env.root });
	const projDir = join(h.env.baseDir, "pinproj");
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init pinproj");
		const wt = join(h.env.root, "wt-w1");
		await startOneChild(coord, h.env.root);

		assert.equal(h.tmuxOpens.length, 1);
		const open = h.tmuxOpens[0]!;
		// The base-commit call site sends exactly these five keys — no env leak, no extras.
		assert.deepEqual(Object.keys(open).sort(), ["command", "cwd", "mode", "targetPane", "windowName"]);
		assert.equal(open.mode, "split");
		assert.equal(open.windowName, "pinproj:w1");
		assert.equal(open.cwd, wt);
		assert.equal(open.targetPane, process.env.TMUX_PANE);
		// Byte-identical buildFreshChildCommand output; only the kickoff prompt tail varies.
		const probe = buildFreshChildCommand({
			projectName: "pinproj",
			projectDir: projDir,
			childName: "w1",
			sessionName: "pinproj:w1",
			initialPrompt: "SENTINEL",
		});
		const prefix = probe.slice(0, probe.indexOf("'SENTINEL'"));
		assert.ok((open.command as string).startsWith(prefix), open.command as string);

		await coord.runCommand("coord", "close w1");
		// closeTmuxPane receives the base options object only: { windowId, rebalance }.
		assert.deepEqual(h.tmuxCloseArgs, [{ paneId: "%1", options: { windowId: "@2", rebalance: true } }]);
		const closedNote = coord.notifications.find((n) => n.message.includes("tmux pane(s)"));
		assert.ok(closedNote && closedNote.message.includes("Closed 1 tmux pane(s)."), JSON.stringify(coord.notifications));

		// Reopen: the command is the byte-identical buildReopenChildCommand output.
		const sessFile = join(h.env.root, "sess.jsonl");
		writeFileSync(sessFile, "{}\n", "utf8");
		mutateProjectState(projDir, "pinproj", (s) => {
			s.children.w1!.sessionFile = sessFile;
			return { state: s, result: undefined };
		});
		await coord.runCommand("coord", "open w1");
		assert.equal(h.tmuxOpens.length, 2);
		assert.equal(h.tmuxOpens[1]!.command, buildReopenChildCommand({ sessionFile: sessFile }));
		assert.equal(h.tmuxOpens[1]!.mode, "split");
	} finally {
		await coord.emit("session_shutdown");
		h.env.cleanup();
	}
});

// ---------------------------------------------------------------------------
// confirmChildStarts: the auto path (flag off skips the dialog), the refusal
// that stays, the loud half (log actor + notify), and the status tag.
// ---------------------------------------------------------------------------

function writeCoordinatorConfig(agentDir: string, cfg: Record<string, unknown>): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "coordinator.json"), JSON.stringify(cfg), "utf8");
}

function readLogEvents(
	projectDir: string,
): Array<{ event: string; actor: string; child?: string; details?: Record<string, unknown> }> {
	const file = join(projectDir, ".coord", "log.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { event: string; actor: string; child?: string; details?: Record<string, unknown> });
}

/** Recording tmux launcher ops for the auto-mode tests. */
function setupAutoLauncher(): { opened: Array<{ windowName: string; paneId: string }>; alive: Set<string> } {
	const opened: Array<{ windowName: string; paneId: string }> = [];
	const alive = new Set<string>();
	let nextPane = 1;
	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: (params) => {
			const paneId = `%${nextPane++}`;
			alive.add(paneId);
			opened.push({ windowName: params.windowName, paneId });
			return { windowId: `@${nextPane}`, paneId };
		},
		isTmuxPaneAlive: (paneId) => Boolean(paneId && alive.has(paneId)),
	});
	return { opened, alive };
}

test("confirmChildStarts=false: child_start launches with no dialog, logs coordinator-auto, notifies once by name", async () => {
	const env = setupTempEnv();
	writeCoordinatorConfig(env.agentDir, { confirmChildStarts: false });
	const launcher = setupAutoLauncher();
	const coord = createFakePi({ sessionId: "sess-auto-1", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init alpha");
		const projDir = join(env.baseDir, "alpha");
		coord.notifications.length = 0;
		coord.confirmPrompts.length = 0;

		const res = await coord.callTool("child_start", {
			name: "w1",
			handoff_path: join(env.root, "handoff.md"),
			worktree_path: join(env.root, "wt-1"),
			base_sha: SHA_1,
		});

		// No dialog at all, same launch as the confirmed path.
		assert.equal(coord.confirmPrompts.length, 0);
		assert.match(res.content[0].text, /Started child "w1"/);
		assert.equal(res.details.launched, true);
		const rec = readProjectState(projDir)?.children.w1;
		assert.equal(rec?.status, "running");
		assert.equal(rec?.tmuxPaneId, launcher.opened[0]?.paneId);

		// The log names the auto actor and keeps the confirmed path's details.
		const logs = readLogEvents(projDir);
		const approved = logs.find((e) => e.event === "child_approved");
		assert.equal(approved?.actor, "coordinator-auto");
		assert.equal(approved?.child, "w1");
		assert.equal(approved?.details?.autoConfirmed, true);
		assert.equal(approved?.details?.level, "bounded");
		assert.ok(logs.some((e) => e.event === "child_launched" && e.child === "w1"));
		assert.ok(!logs.some((e) => e.event === "child_start_declined"));

		// Exactly one new notify, naming the child and its started state.
		const autoNotices = coord.notifications.filter((n) => n.message.includes("auto-confirmed"));
		assert.equal(autoNotices.length, 1);
		assert.match(autoNotices[0]!.message, /w1 started/);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("confirmChildStarts=false batch: zero confirms, one notify naming every child with started/queued", async () => {
	const env = setupTempEnv();
	writeCoordinatorConfig(env.agentDir, { confirmChildStarts: false, maxRunningChildren: 1 });
	const launcher = setupAutoLauncher();
	const coord = createFakePi({ sessionId: "sess-auto-batch", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init alpha");
		const projDir = join(env.baseDir, "alpha");
		coord.notifications.length = 0;

		const res = await coord.callTool("child_start", {
			children: [
				{ name: "w1", handoff_path: join(env.root, "handoff.md"), worktree_path: join(env.root, "wt-1"), base_sha: SHA_1 },
				{ name: "w2", handoff_path: join(env.root, "handoff.md"), worktree_path: join(env.root, "wt-2"), base_sha: SHA_1 },
			],
		});

		assert.equal(coord.confirmPrompts.length, 0);
		assert.match(res.content[0].text, /Approved 2\/2 children \(1 started, 1 queued\)/);
		assert.equal(launcher.opened.length, 1);
		const st = readProjectState(projDir);
		assert.equal(st?.children.w1?.status, "running");
		assert.equal(st?.children.w2?.status, "queued");

		const autoNotices = coord.notifications.filter((n) => n.message.includes("auto-confirmed"));
		assert.equal(autoNotices.length, 1);
		assert.match(autoNotices[0]!.message, /w1 started/);
		assert.match(autoNotices[0]!.message, /w2 queued/);

		const actors = readLogEvents(projDir)
			.filter((e) => e.event === "child_approved")
			.map((e) => e.actor);
		assert.deepEqual(actors, ["coordinator-auto", "coordinator-auto"]);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("confirmChildStarts=true keeps the dialog: confirm happens, declining logs child_start_declined and starts nothing", async () => {
	const env = setupTempEnv();
	writeCoordinatorConfig(env.agentDir, { confirmChildStarts: true });
	const launcher = setupAutoLauncher();
	const coord = createFakePi({ sessionId: "sess-keep-dialog", cwd: env.root, confirmAnswers: [false] });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init alpha");
		const projDir = join(env.baseDir, "alpha");

		const res = await coord.callTool("child_start", {
			name: "w1",
			handoff_path: join(env.root, "handoff.md"),
			worktree_path: join(env.root, "wt-1"),
			base_sha: SHA_1,
		});

		assert.equal(coord.confirmPrompts.length, 1);
		assert.match(coord.confirmPrompts[0]!.title, /Start child "w1"\?/);
		assert.match(res.content[0].text, /User declined starting child "w1"\./);
		assert.equal(res.details.declined, true);
		assert.equal(launcher.opened.length, 0);
		assert.equal(readProjectState(projDir)?.children.w1, undefined);

		const logs = readLogEvents(projDir);
		const declined = logs.find((e) => e.event === "child_start_declined");
		assert.equal(declined?.actor, "user");
		assert.ok(!logs.some((e) => e.event === "child_approved"));
		assert.equal(coord.notifications.filter((n) => n.message.includes("auto-confirmed")).length, 0);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("confirmChildStarts=false never enables headless child_start: the !hasUI refusal stays byte-identical", async () => {
	const env = setupTempEnv();
	writeCoordinatorConfig(env.agentDir, { confirmChildStarts: false });
	const launcher = setupAutoLauncher();
	const projDir = join(env.baseDir, "headless");
	const headless = createFakePi({
		sessionId: "sess-headless-auto",
		cwd: env.root,
		hasUI: false,
		entries: [
			{
				type: "custom",
				customType: COORD_ROLE_ENTRY_TYPE,
				data: { role: "coordinator", projectName: "headless", projectDir: projDir, sessionId: "sess-headless-auto" },
			},
		],
	});
	try {
		await headless.emit("session_start");
		const noticesBefore = headless.notifications.length;

		const res = await headless.callTool("child_start", {
			name: "w1",
			handoff_path: join(env.root, "handoff.md"),
			worktree_path: join(env.root, "wt-1"),
			base_sha: SHA_1,
		});

		assert.equal(res.content[0].text, "Error: child_start requires interactive UI confirmation from the user.");
		assert.equal(launcher.opened.length, 0);
		assert.equal(readProjectState(projDir)?.children.w1, undefined);
		assert.equal(headless.notifications.length, noticesBefore);
		assert.equal(headless.confirmPrompts.length, 0);
	} finally {
		await headless.emit("session_shutdown");
		env.cleanup();
	}
});

test("status line carries the auto tag only when confirmChildStarts=false; child role lines never do", async () => {
	const env = setupTempEnv();
	writeCoordinatorConfig(env.agentDir, { confirmChildStarts: false });
	setLauncherForTesting({ isInsideTmux: () => false, isTmuxPaneAlive: () => false });
	const coord = createFakePi({ sessionId: "sess-status-auto", cwd: env.root });
	const child = createFakePi({
		sessionId: "sess-status-child",
		cwd: env.root,
		entries: [
			{
				type: "custom",
				customType: COORD_ROLE_ENTRY_TYPE,
				data: {
					role: "child",
					projectName: "alpha",
					projectDir: join(env.baseDir, "alpha"),
					childName: "w1",
					sessionId: "sess-status-child",
				},
			},
		],
	});
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init alpha");
		const line = coord.statuses.get("coordinator") ?? "";
		assert.match(line, /^coord:alpha 0\/3 auto$/);
		// The existing prefix regex stays valid, and queue/paused/mail tags keep following it.
		assert.match(line, /^coord:alpha 0\/3/);

		await child.emit("session_start");
		const childLine = child.statuses.get("coordinator") ?? "";
		assert.match(childLine, /^child:alpha\/w1/);
		assert.ok(!childLine.includes("auto"), childLine);
	} finally {
		await coord.emit("session_shutdown");
		await child.emit("session_shutdown");
		env.cleanup();
	}
});

test("status line is byte-identical to the pre-setting string when confirmChildStarts is on", async () => {
	const env = setupTempEnv();
	setLauncherForTesting({ isInsideTmux: () => false, isTmuxPaneAlive: () => false });
	const coord = createFakePi({ sessionId: "sess-status-on", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init alpha");
		// No coordinator.json: defaults apply, so the line is exactly what it was before.
		assert.equal(coord.statuses.get("coordinator"), "coord:alpha 0/3");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("/coord settings without TUI lists confirmChildStarts alongside the other settings", async () => {
	const env = setupTempEnv();
	writeCoordinatorConfig(env.agentDir, { confirmChildStarts: false });
	const coord = createFakePi({ sessionId: "sess-settings-line", cwd: env.root });
	try {
		await coord.emit("session_start");
		(coord.ctx as unknown as { mode: string }).mode = "text";
		await coord.runCommand("coord", "settings");
		let msg = coord.notifications.at(-1)?.message ?? "";
		assert.match(msg, /confirmChildStarts=false/);
		assert.match(msg, /launchMode=split/);

		writeCoordinatorConfig(env.agentDir, { confirmChildStarts: true });
		await coord.runCommand("coord", "settings");
		msg = coord.notifications.at(-1)?.message ?? "";
		assert.match(msg, /confirmChildStarts=true/);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

// ---------------------------------------------------------------------------
// probe-batch (T2): one batched snapshot per consumer cycle, and a probe that
// cannot answer never moves a child to offline. The invariant, the call
// counts, the promotion skip, and the fake-compat derivation.
// ---------------------------------------------------------------------------

type BatchMode = "alive" | "throw" | "unknown" | "absent";

/**
 * Tmux launcher fake whose BATCHED probe op is switchable and counted.
 * `alive` answers by membership; `throw` is the wedged host (runner throws);
 * `unknown` is the {ok:false} reading (every id unknown); `absent` is the
 * one verdict that may still mark children offline.
 */
function setupBatchTmuxLauncher(): {
	stats: { batchCalls: number; mode: BatchMode };
	alive: Set<string>;
	launches: Array<{ windowName: string; paneId: string }>;
} {
	const stats = { batchCalls: 0, mode: "alive" as BatchMode };
	const alive = new Set<string>();
	const launches: Array<{ windowName: string; paneId: string }> = [];
	let nextPane = 1;
	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: (params) => {
			const paneId = `%${nextPane++}`;
			alive.add(paneId);
			launches.push({ windowName: params.windowName, paneId });
			return { windowId: `@${nextPane}`, paneId };
		},
		isTmuxPaneAlive: (paneId) => Boolean(paneId && alive.has(paneId)),
		probePanes: (ids): Map<string, Probe> => {
			stats.batchCalls += 1;
			if (stats.mode === "throw") throw new Error("tmux server wedged: probe timed out");
			if (stats.mode === "unknown") return new Map(ids.map((id) => [id, "unknown" as Probe]));
			if (stats.mode === "absent") return new Map(ids.map((id) => [id, "absent" as Probe]));
			return new Map(ids.map((id) => [id, (alive.has(id) ? "alive" : "absent") as Probe]));
		},
	});
	return { stats, alive, launches };
}

/** Drive exactly one poll cycle: agent_settled schedules a tick on a 0 ms timer. */
async function runOneTick(coord: FakeSession): Promise<void> {
	await coord.emit("agent_settled");
	await new Promise((r) => setTimeout(r, 30));
}

test("invariant: a throwing or unknown probe leaves running children running, logs nothing, and renders probe?", async () => {
	const env = setupTempEnv();
	const L = setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-inv", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init invproj");
		const projDir = join(env.baseDir, "invproj");
		await startOneChild(coord, env.root, "w1");
		assert.equal(readProjectState(projDir)?.children.w1?.status, "running");

		// The host wedges: every probe call throws. The old reading treated a
		// failed probe as "not alive" and marked the child offline — that is
		// the bug this lane kills.
		L.stats.mode = "throw";
		await runOneTick(coord);

		assert.equal(readProjectState(projDir)?.children.w1?.status, "running");
		assert.ok(
			!readLogEvents(projDir).some((e) => e.event === "child_marked_offline"),
			JSON.stringify(readLogEvents(projDir)),
		);

		// The table renders the distinct unknown token, never the dead token.
		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		const msg = coord.notifications.at(-1)?.message ?? "";
		assert.match(msg, /- w1 \| running probe\?/);
		assert.ok(!msg.includes("pane-off"), msg);

		// A batched answer of pure unknowns (the {ok:false} reading) behaves
		// the same: no transition, no log, probe? stays.
		L.stats.mode = "unknown";
		await runOneTick(coord);
		assert.equal(readProjectState(projDir)?.children.w1?.status, "running");
		assert.ok(!readLogEvents(projDir).some((e) => e.event === "child_marked_offline"));

		coord.notifications.length = 0;
		const res2 = await coord.callTool("child_list");
		const msg2 = res2.content[0].text as string;
		assert.match(msg2, /- w1 \| running probe\?/);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("batch counts: 3 tmux children ask the backend exactly once per cycle (list, child_list, and a full tick)", async () => {
	const env = setupTempEnv();
	const L = setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-count", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init countproj");
		for (let i = 1; i <= 3; i++) {
			await startOneChild(coord, env.root, `w${i}`);
		}
		assert.equal(L.launches.length, 3);

		L.stats.batchCalls = 0;
		await coord.runCommand("coord", "list");
		assert.equal(L.stats.batchCalls, 1, "/coord list reconciles and renders from ONE batch");

		L.stats.batchCalls = 0;
		await coord.callTool("child_list");
		assert.equal(L.stats.batchCalls, 1, "child_list reconciles and renders from ONE batch");

		// reconcile + promotion + status refresh in one tick: still one exec.
		L.stats.batchCalls = 0;
		await runOneTick(coord);
		assert.equal(L.stats.batchCalls, 1, "a full tick must not re-probe per child");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("authoritative absence still transitions running to offline with its log event and the pane-off token", async () => {
	const env = setupTempEnv();
	const L = setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-absent", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init absproj");
		const projDir = join(env.baseDir, "absproj");
		await startOneChild(coord, env.root, "w1");

		L.stats.mode = "absent";
		await runOneTick(coord);

		assert.equal(readProjectState(projDir)?.children.w1?.status, "offline");
		const offline = readLogEvents(projDir).filter((e) => e.event === "child_marked_offline");
		assert.equal(offline.length, 1);
		assert.equal(offline[0]?.child, "w1");

		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		const msg = coord.notifications.at(-1)?.message ?? "";
		assert.match(msg, /- w1 \| offline pane-off/);
		assert.ok(!msg.includes("probe?"), msg);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("promotion: an unknown mail candidate is skipped with zero writes, then promoted once a later cycle says alive", async () => {
	const env = setupTempEnv();
	const L = setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-promo", cwd: env.root });
	let w1: FakeSession | undefined;
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init promoproj");
		const projDir = join(env.baseDir, "promoproj");
		await startOneChild(coord, env.root, "w1");

		// w1 reports done (frees the slot, mails the coordinator), then the
		// coordinator replies (mail queued FOR w1 -> w1 becomes the candidate).
		const childSessionFile = join(env.root, "w1.jsonl");
		writeFileSync(childSessionFile, "{}\n", "utf8");
		process.env.PI_COORD_ROLE = "child";
		process.env.PI_COORD_PROJECT = projDir;
		process.env.PI_COORD_PROJECT_NAME = "promoproj";
		process.env.PI_COORD_CHILD = "w1";
		w1 = createFakePi({ sessionId: "sess-w1-promo", sessionFile: childSessionFile, cwd: join(env.root, "wt-w1") });
		await w1.emit("session_start");
		delete process.env.PI_COORD_ROLE;
		delete process.env.PI_COORD_PROJECT;
		delete process.env.PI_COORD_PROJECT_NAME;
		delete process.env.PI_COORD_CHILD;
		await w1.callTool("child_report", { status: "done", summary: "All items pass.", report_path: "R.md" });
		assert.equal(readProjectState(projDir)?.children.w1?.status, "done");

		// The probe cannot answer, so every promote entry point (child_send's
		// own promote, the tick below) must skip the candidate WITHOUT a write.
		L.stats.mode = "unknown";
		await coord.callTool("child_send", {
			name: "w1",
			kind: "correction",
			finding_id: "F1",
			body: "One more edge case, please.",
		});
		assert.equal(readProjectState(projDir)?.children.w1?.status, "done");

		const projFile = join(projDir, ".coord", "project.json");
		await runOneTick(coord); // let any pending delivery settle first
		const before = readFileSync(projFile, "utf8");
		await runOneTick(coord);
		const after = readFileSync(projFile, "utf8");
		assert.equal(after, before, "an unknown verdict must not write the project state at all");
		assert.equal(readProjectState(projDir)?.children.w1?.status, "done");
		assert.ok(!readLogEvents(projDir).some((e) => e.event === "child_marked_offline"));

		// A later cycle that CAN answer alive promotes the child.
		L.stats.mode = "alive";
		await runOneTick(coord);
		assert.equal(readProjectState(projDir)?.children.w1?.status, "running");
	} finally {
		if (w1) await w1.emit("session_shutdown");
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("rex batch counts: split children share ONE block ls; K distinct window sessions cost exactly K calls", async () => {
	// Split mode: every child lives in the coordinator's own rex session.
	const h = setupBackendCase({
		terminal: "rex",
		launchMode: "split",
		rexBinary: "rex-test-bin",
		terminalEnv: { REX_BLOCK: "block:coord" },
	});
	const coord = createFakePi({ sessionId: "sess-rex-count", cwd: h.env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init rexcount");
		for (let i = 1; i <= 3; i++) {
			await startOneChild(coord, h.env.root, `w${i}`);
		}
		assert.equal(h.rexOpens.length, 3);

		h.rexProbeCalls.length = 0;
		await coord.runCommand("coord", "list");
		assert.equal(h.rexProbeCalls.length, 1, "one block ls answers every split child in the shared session");
		assert.equal(h.rexProbeCalls[0]!.session, undefined, "shared session means probe WITHOUT -s");
		assert.deepEqual([...h.rexProbeCalls[0]!.blockIds].sort(), ["block:fake-1", "block:fake-2", "block:fake-3"]);

		h.rexProbeCalls.length = 0;
		await runOneTick(coord);
		assert.equal(h.rexProbeCalls.length, 1, "a full tick shares the one per-session batch");
	} finally {
		await coord.emit("session_shutdown");
		h.env.cleanup();
	}

	// Window mode: each child OWNS a session — the documented worst case of
	// one call per child is really one call per distinct session.
	const h2 = setupBackendCase({
		terminal: "rex",
		launchMode: "window",
		terminalEnv: { REX_BLOCK: "block:coord" },
	});
	const coord2 = createFakePi({ sessionId: "sess-rex-count2", cwd: h2.env.root });
	try {
		await coord2.emit("session_start");
		await coord2.runCommand("coord", "init rexcount2");
		await startOneChild(coord2, h2.env.root, "a1");
		await startOneChild(coord2, h2.env.root, "a2");

		h2.rexProbeCalls.length = 0;
		await coord2.runCommand("coord", "list");
		assert.equal(h2.rexProbeCalls.length, 2, "two distinct child sessions cost exactly two calls");
		assert.deepEqual(
			[...new Set(h2.rexProbeCalls.map((c) => c.session))].sort(),
			["session:fake-1", "session:fake-2"],
		);
	} finally {
		await coord2.emit("session_shutdown");
		h2.env.cleanup();
	}
});

test("fake-compat pin: a launcher with only isTmuxPaneAlive keeps the two-valued semantics (false marks offline)", async () => {
	const env = setupTempEnv();
	const alive = new Set<string>();
	let nextPane = 1;
	setLauncherForTesting({
		isInsideTmux: () => true,
		prepareWorktree: (params) => ({
			ok: true,
			worktreePath: params.worktreePath,
			headSha: params.baseSha.toLowerCase(),
			created: false,
		}),
		openTmuxTarget: () => {
			const paneId = `%${nextPane++}`;
			alive.add(paneId);
			return { windowId: `@${nextPane}`, paneId };
		},
		// NO probePanes supplied: the batch op must derive from this boolean,
		// so pre-T2 fakes stay valid and false keeps its authoritative reading.
		isTmuxPaneAlive: (paneId) => Boolean(paneId && alive.has(paneId)),
	});
	const coord = createFakePi({ sessionId: "sess-compat", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init compatproj");
		const projDir = join(env.baseDir, "compatproj");
		await startOneChild(coord, env.root, "w1");
		assert.equal(readProjectState(projDir)?.children.w1?.status, "running");

		alive.clear(); // the fake now answers "gone" — an authoritative absence
		await runOneTick(coord);
		assert.equal(readProjectState(projDir)?.children.w1?.status, "offline");
		assert.ok(readLogEvents(projDir).some((e) => e.event === "child_marked_offline"));
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});


const COORD_ROLE = (name: string, root: string, sessionId: string) => ({
	type: "custom" as const,
	customType: COORD_ROLE_ENTRY_TYPE,
	data: {
		role: "coordinator",
		projectName: name,
		projectDir: join(root, "coordinator", name),
		sessionId,
	},
});

function withScriptedRng(values: number[]): () => void {
	let i = 0;
	setRngForTesting(() => values[Math.min(i++, values.length - 1)]);
	return () => setRngForTesting(null);
}

// --- Poll scheduler: jittered recursive setTimeout (handoff criteria 2-4) ---

test("startPolling runs the first tick synchronously and schedules the follow-up at exactly the base for rng 0.5", async (t) => {
	const env = setupTempEnv();
	// Fake timers go live BEFORE the extension is created: the poll's
	// unref'd recursive timeout then cannot fire on its own, and every cycle
	// is driven by an explicit tick. Date is pinned so no wall clock creeps
	// into the cadence rule while the test body runs.
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const restore = withScriptedRng([0.5]);
	try {
		const coord = createFakePi({
			sessionId: "sess-sync",
			cwd: env.root,
			entries: [COORD_ROLE("syncproj", env.root, "sess-sync")],
		});
		await coord.emit("session_start");
		// The synchronous first tick refreshed the status line already: no
		// timer had to fire for that under fake clocks.
		assert.ok(coord.statuses.get("coordinator"), "first tick must run synchronously");
		assert.equal(__peekPollDelayForTesting(), 2000, "rng 0.5 must schedule exactly the base");
	} finally {
		restore();
		env.cleanup();
	}
});

test("successive scheduled delays match the scripted rng values exactly", async (t) => {
	const env = setupTempEnv();
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	// rng 0 → 1500, rng 0.8 → 2300, rng 0.25 → 1750, rng 0.5 → 2000.
	const scripted = [1500, 2300, 1750, 2000];
	const restore = withScriptedRng([0, 0.8, 0.25, 0.5]);
	try {
		const coord = createFakePi({
			sessionId: "sess-delays",
			cwd: env.root,
			entries: [COORD_ROLE("delayproj", env.root, "sess-delays")],
		});
		await coord.emit("session_start");
		assert.equal(__peekPollDelayForTesting(), scripted[0]);
		for (let i = 1; i < scripted.length; i++) {
			// Fire the pending timeout exactly at its due time: the callback
			// schedules the next one while ticking, so each tick lands on the
			// scripted delay without drift.
			t.mock.timers.tick(scripted[i - 1]);
			assert.equal(__peekPollDelayForTesting(), scripted[i], `cycle ${i} delay`);
		}
	} finally {
		restore();
		env.cleanup();
	}
});

test("a throwing tick still schedules the next cycle", async (t) => {
	const env = setupTempEnv();
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const restore = withScriptedRng([0.5]);
	// An unresolvable project dir makes every tick throw at its first read.
	process.env.PI_COORD_PROJECT = join(env.baseDir, "gone", "nowhere");
	process.env.PI_COORD_PROJECT_NAME = "gone";
	try {
		const coord = createFakePi({
			sessionId: "sess-throw",
			cwd: env.root,
			entries: [COORD_ROLE("gone", env.root, "sess-throw")],
		});
		await coord.emit("session_start");
		assert.doesNotThrow(() => t.mock.timers.tick(2000), "a throwing tick must not escape the timer");
		// The failure cleared the status line proof is impossible here (the
		// tick never got that far), so the cadence is the assertion: the next
		// timeout was scheduled with a fresh delay.
		assert.equal(__peekPollDelayForTesting(), 2000, "a later tick is scheduled after a throwing one");
		// And the loop really turns: the next tick runs (and throws) too.
		assert.doesNotThrow(() => t.mock.timers.tick(2000));
		assert.equal(__peekPollDelayForTesting(), 2000);
	} finally {
		delete process.env.PI_COORD_PROJECT;
		delete process.env.PI_COORD_PROJECT_NAME;
		restore();
		env.cleanup();
	}
});

test("stopPolling and shutdown leave no pending timer: advancing fires no further ticks", async (t) => {
	const env = setupTempEnv();
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const restore = withScriptedRng([0.5]);
	try {
		const coord = createFakePi({
			sessionId: "sess-stop",
			cwd: env.root,
			entries: [COORD_ROLE("stopproj", env.root, "sess-stop")],
		});
		await coord.emit("session_start");
		assert.ok(coord.statuses.get("coordinator"));
		await coord.emit("session_shutdown");
		// Nothing may be scheduled, and advancing time must not re-create a
		// status line. Clearing first proves "no further ticks", not "set".
		coord.statuses.clear();
		t.mock.timers.tick(60_000);
		assert.equal(coord.statuses.get("coordinator"), undefined, "no tick after shutdown");
	} finally {
		restore();
		env.cleanup();
	}
});

// ---------------------------------------------------------------------------
// Stall tagging (stall.ts rule + coordinator cycle wiring)
// ---------------------------------------------------------------------------

/** Rewrite every existing log entry's ts to `nowMs - ageMs` (simulated quiet time). */
function backdateLogEntries(projectDir: string, nowMs: number, ageMs = 600_000): void {
	const file = join(projectDir, ".coord", "log.jsonl");
	if (!existsSync(file)) return;
	const iso = new Date(nowMs - ageMs).toISOString();
	const lines = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			try {
				const e = JSON.parse(line) as Record<string, unknown>;
				e.ts = iso;
				return JSON.stringify(e);
			} catch {
				return line;
			}
		});
	writeFileSync(file, lines.length ? lines.join("\n") + "\n" : "", "utf8");
}

function backdateChild(projectDir: string, projectName: string, childName: string, nowMs: number, ageMs = 600_000): void {
	mutateProjectState(projectDir, projectName, (s) => {
		const c = s.children[childName];
		if (c) c.updatedAt = new Date(nowMs - ageMs).toISOString();
		return { state: s, result: undefined };
	});
}

function stallEvents(projectDir: string): Array<{ event: string; actor: string; child?: string }> {
	return readLogEvents(projectDir).filter((e) => e.event === "child_stall_flagged");
}

test("stall: a quiet live child earns one flag event, the stalled token, and the s: status tag", async () => {
	const env = setupTempEnv();
	setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-stall", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init stallproj");
		const projDir = join(env.baseDir, "stallproj");
		writeCoordinatorConfig(env.agentDir, { stallAfterMs: 1000 });
		await startOneChild(coord, env.root, "w1");

		// Ten minutes of silence on every channel the rule reads.
		const nowMs = Date.now();
		backdateChild(projDir, "stallproj", "w1", nowMs);
		backdateLogEntries(projDir, nowMs);

		await runOneTick(coord);

		let events = stallEvents(projDir);
		assert.equal(events.length, 1, "exactly one flag event");
		assert.equal(events[0]?.child, "w1");
		const flagged = readProjectState(projDir)?.children.w1;
		assert.ok(flagged?.stallFlaggedAt, "stallFlaggedAt persisted");
		assert.equal(flagged?.status, "running", "the tag NEVER transitions status");
		assert.equal(flagged?.updatedAt, new Date(nowMs - 600_000).toISOString(), "the flag write leaves updatedAt alone");

		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		assert.match(coord.notifications.at(-1)?.message ?? "", /- w1 \| running live stalled/);
		assert.match(coord.statuses.get("coordinator") ?? "", / s:1/);

		// Second cycle, same episode: no second event, tag still shown.
		await runOneTick(coord);
		assert.equal(stallEvents(projDir).length, 1, "one log event per stall episode");
		const res2 = await coord.callTool("child_list");
		assert.match(res2.content[0].text as string, /- w1 \| running live stalled/);

		// A state write (activity newer than the flag) clears the tag with no event.
		mutateProjectState(projDir, "stallproj", (s) => {
			const c = s.children.w1;
			if (c) c.updatedAt = new Date().toISOString();
			return { state: s, result: undefined };
		});
		await runOneTick(coord);
		assert.equal(stallEvents(projDir).length, 1, "activity itself logs no stall event");
		assert.ok(!/ s:/.test(coord.statuses.get("coordinator") ?? ""), "s: tag gone");
		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		const clean = coord.notifications.at(-1)?.message ?? "";
		assert.match(clean, /- w1 \| running live/);
		assert.ok(!clean.includes("stalled"), clean);

		// Quiet again past the threshold: the NEW episode takes its own event.
		await new Promise((r) => setTimeout(r, 1200));
		await runOneTick(coord);
		assert.equal(stallEvents(projDir).length, 2, "stalling again after activity is a new episode");
		assert.match(coord.statuses.get("coordinator") ?? "", / s:1/);
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("stall: fresh children stay clean; threshold 0 consults the rule not at all", async () => {
	const env = setupTempEnv();
	setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-stall2", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init stall2proj");
		const projDir = join(env.baseDir, "stall2proj");
		writeCoordinatorConfig(env.agentDir, { stallAfterMs: 1000 });
		await startOneChild(coord, env.root, "w1");
		const nowMs = Date.now();
		backdateChild(projDir, "stall2proj", "w1", nowMs);
		backdateLogEntries(projDir, nowMs);
		// w2 starts AFTER the backdating: genuinely fresh (recent log entry too).
		await startOneChild(coord, env.root, "w2");

		await runOneTick(coord);
		assert.equal(stallEvents(projDir).map((e) => e.child).join(","), "w1", "only the quiet child is flagged");
		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		const msg = coord.notifications.at(-1)?.message ?? "";
		assert.match(msg, /- w1 \| running live stalled/);
		assert.match(msg, /- w2 \| running live(?! stalled)/);
		const status = coord.statuses.get("coordinator") ?? "";
		assert.match(status, / s:1/, status);

		// Threshold 0: the rule is never consulted — tags and events stop, and
		// the already-set flag stops rendering (a disabled feature shows nothing).
		writeCoordinatorConfig(env.agentDir, { stallAfterMs: 0 });
		await runOneTick(coord);
		coord.notifications.length = 0;
		await coord.runCommand("coord", "list");
		const off = coord.notifications.at(-1)?.message ?? "";
		assert.ok(!off.includes("stalled"), off);
		assert.ok(!/ s:/.test(coord.statuses.get("coordinator") ?? ""), "s: tag gone at threshold 0");
		const before = stallEvents(projDir).length;
		await runOneTick(coord);
		assert.equal(stallEvents(projDir).length, before, "no new events while disabled");
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

test("stall: no terminal host means the whole feature is inert (no stats, no flags, no tags)", async () => {
	const env = setupTempEnv();
	setupBatchTmuxLauncher();
	const coord = createFakePi({ sessionId: "sess-stall3", cwd: env.root });
	try {
		await coord.emit("session_start");
		await coord.runCommand("coord", "init stall3proj");
		const projDir = join(env.baseDir, "stall3proj");
		writeCoordinatorConfig(env.agentDir, { stallAfterMs: 1000 });
		await startOneChild(coord, env.root, "w1");
		const nowMs = Date.now();
		backdateChild(projDir, "stall3proj", "w1", nowMs);
		backdateLogEntries(projDir, nowMs);

		// The host disappears (pane died with the session): the stall pass has
		// no liveness evidence, so it must not fire at all.
		setLauncherForTesting({ isInsideTmux: () => false });
		setRexLauncherForTesting({ isInsideRex: () => false });
		await runOneTick(coord);
		assert.equal(stallEvents(projDir).length, 0, "inert without a terminal host");
		assert.ok(!/ s:/.test(coord.statuses.get("coordinator") ?? ""));
	} finally {
		await coord.emit("session_shutdown");
		env.cleanup();
	}
});

// --- Pure call-site: the three activity candidates over the real filesystem ---

function stallTestConfig(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
	return {
		maxRunningChildren: 3,
		correctionRounds: 3,
		maxAutomaticMessages: 10,
		stallAfterMs: 240_000,
		launchMode: "split",
		terminal: "tmux",
		rexBinary: "",
		confirmChildStarts: true,
		baseDir: "/unused",
		guardedCommands: [],
		...overrides,
	};
}

function stallTestChild(name: string, projectDir: string, overrides: Partial<ChildRecord> = {}): ChildRecord {
	const now = "2026-01-01T00:00:00.000Z";
	return {
		name,
		handoffPath: "/h.md",
		handoffSha256: "a".repeat(64),
		worktreePath: "/wt",
		readOnly: false,
		baseSha: "b".repeat(40),
		level: "bounded",
		maxRounds: 3,
		roundsUsed: 0,
		autoMessagesUsed: 0,
		seenFindingIds: [],
		status: "running",
		sessionId: null,
		sessionFile: null,
		tmuxPaneId: "%1",
		tmuxWindowId: null,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function stallTestState(projectDir: string, children: ChildRecord[]): ProjectState {
	return {
		version: 1,
		projectName: "pure",
		projectDir,
		paused: false,
		coordinator: null,
		children: Object.fromEntries(children.map((c) => [c.name, c])),
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

test("stall candidates: session-file mtime and per-child log entries count as activity; failures read as absent", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-stall-"));
	try {
		const projectDir = join(root, "proj");
		mkdirSync(join(projectDir, ".coord"), { recursive: true });
		const logFile = join(projectDir, ".coord", "log.jsonl");
		const nowMs = Date.now();
		const iso = (ms: number) => new Date(ms).toISOString();
		const probes = new Map<string, Probe>([["w1", "alive"]]);
		const cfg = stallTestConfig();
		const sessionFile = join(root, "session.jsonl");
		writeFileSync(sessionFile, "{}\n", "utf8");
		// A just-created file has a fresh mtime; the baseline needs an old one.
		utimesSync(sessionFile, new Date(nowMs - 600_000), new Date(nowMs - 600_000));

		const mk = (overrides: Partial<ChildRecord> = {}) =>
			stallTestChild("w1", projectDir, { sessionFile, updatedAt: iso(nowMs - 600_000), stallFlaggedAt: iso(nowMs), ...overrides });
		const tagged = (logContent?: string, overrides: Partial<ChildRecord> = {}) => {
			if (logContent !== undefined) writeFileSync(logFile, logContent, "utf8");
			const state = stallTestState(projectDir, [mk(overrides)]);
			return stalledChildNames(state, cfg, probes, nowMs).has("w1");
		};

		// Baseline: only updatedAt, ten minutes old, threshold four.
		assert.equal(tagged(""), true, "old updatedAt alone stalls");

		// mtime newer than updatedAt, still inside the threshold: active.
		utimesSync(sessionFile, new Date(nowMs - 60_000), new Date(nowMs - 60_000));
		assert.equal(tagged(""), false, "a session file touched a minute ago is activity");
		utimesSync(sessionFile, new Date(nowMs - 600_000), new Date(nowMs - 600_000));
		assert.equal(tagged(""), true, "an old mtime adds no freshness");

		// A fresh log entry naming the child is activity; one for ANOTHER child is not.
		assert.equal(tagged(JSON.stringify({ ts: iso(nowMs - 30_000), child: "w1", event: "child_report" }) + "\n"), false);
		assert.equal(tagged(JSON.stringify({ ts: iso(nowMs - 30_000), child: "w2", event: "child_report" }) + "\n"), true);

		// The coordinator's own flag entry is NOT activity: it must not postpone
		// the very episode it records.
		assert.equal(
			tagged(JSON.stringify({ ts: iso(nowMs - 1_000), child: "w1", event: "child_stall_flagged" }) + "\n"),
			true,
			"a flag event never counts as the child's activity",
		);

		// Garbage and missing files never throw.
		assert.equal(tagged("not json\n{broken\n\n" + JSON.stringify({ ts: "nonsense", child: "w1" }) + "\n"), true);
		assert.equal(parseIsoMs("garbage"), null);
		const missing = stallTestState(join(root, "nowhere"), [mk()]);
		assert.equal(stalledChildNames(missing, cfg, probes, nowMs).has("w1"), true, "a missing log is simply no candidate");

		// childLastActivityMs takes the max candidate and survives an unstatable file.
		const ghost = mk({ sessionFile: join(root, "does-not-exist.jsonl") });
		assert.equal(childLastActivityMs(ghost, new Map()), nowMs - 600_000);
		assert.equal(newestLogTsByChild(join(root, "nowhere")).size, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("stall display needs the episode flag: no flag, a stale flag, a dead or unknown pane, or threshold 0 all stay clean", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-stall-dsp-"));
	try {
		const projectDir = join(root, "proj");
		mkdirSync(join(projectDir, ".coord"), { recursive: true });
		const nowMs = Date.now();
		const iso = (ms: number) => new Date(ms).toISOString();
		const quiet = { updatedAt: iso(nowMs - 600_000) };
		const cfg = stallTestConfig();

		const names = (child: Partial<ChildRecord>, probes: ReadonlyMap<string, Probe> = new Map([["w1", "alive" as Probe]])) =>
			stalledChildNames(stallTestState(projectDir, [stallTestChild("w1", projectDir, { ...quiet, ...child })]), cfg, probes, nowMs);

		assert.equal(names({ stallFlaggedAt: iso(nowMs) }).has("w1"), true, "flagged this episode: tagged");
		assert.equal(names({}).has("w1"), false, "stalled but the cycle has not flagged yet: clean");
		assert.equal(names({ stallFlaggedAt: iso(nowMs - 900_000) }).has("w1"), false, "flag older than the newest activity: new episode, not yet flagged");
		assert.equal(names({ stallFlaggedAt: iso(nowMs) }, new Map([["w1", "unknown" as Probe]])).has("w1"), false, "unknown pane: clean");
		assert.equal(names({ stallFlaggedAt: iso(nowMs) }, new Map([["w1", "absent" as Probe]])).has("w1"), false, "dead pane belongs to reconcile, not to the tag");
		assert.equal(names({ stallFlaggedAt: iso(nowMs), tmuxPaneId: null }).has("w1"), false, "no pane id: clean");
		assert.equal(names({ stallFlaggedAt: iso(nowMs), status: "queued" }).has("w1"), false, "queued: clean");
		assert.equal(stalledChildNames(stallTestState(projectDir, [stallTestChild("w1", projectDir, { ...quiet, stallFlaggedAt: iso(nowMs) })]), stallTestConfig({ stallAfterMs: 0 }), new Map([["w1", "alive" as Probe]]), nowMs).size, 0, "threshold 0 answers empty");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
