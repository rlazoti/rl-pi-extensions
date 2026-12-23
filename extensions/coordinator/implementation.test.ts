import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COORD_MAIL_CUSTOM_TYPE } from "./delivery.ts";
import coordinatorExtension, {
	BUNDLED_SKILLS_DIR,
	COORD_ROLE_ENTRY_TYPE,
	setAgentDirForTesting,
	setLauncherForTesting,
} from "./implementation.ts";
import { listPendingMail, readProjectState } from "./store.ts";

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

	return {
		root,
		agentDir,
		baseDir,
		cleanup: () => {
			setLauncherForTesting(null);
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
				// Reopened after init -> switch to Settings tab, toggle launchMode, move to guardedCommands, press Enter
				comp.handleInput("\t");
				comp.handleInput(" ");
				setTimeout(() => {
					for (let i = 0; i < 5; i++) comp.handleInput("j");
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
