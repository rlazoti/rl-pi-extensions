import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import {
	CoordinatorPanel,
	PANEL_HEIGHT_PERCENT,
	type CoordinatorPanelActions,
	type CoordinatorPanelResult,
	type CoordinatorPanelSnapshot,
} from "./panel.ts";
import type { ChildRecord, CoordinatorConfig } from "./types.ts";

function fakeTheme(): Theme {
	return {
		bold: (s: string) => s,
		fg: (_role: string, s: string) => s,
		bg: (_role: string, s: string) => s,
		getBgAnsi: () => "",
	} as unknown as Theme;
}

function fakeTui(rows = 28): { tui: TUI; renders: number } {
	const box = {
		renders: 0,
		tui: {
			terminal: { rows, columns: 100 },
			requestRender() {
				box.renders += 1;
			},
		} as unknown as TUI,
	};
	return box;
}

function makeChild(name: string, overrides: Partial<ChildRecord> = {}): ChildRecord {
	const now = "2026-12-23T12:00:00.000Z";
	return {
		name,
		handoffPath: `/tmp/HANDOFF-${name}.md`,
		handoffSha256: "a".repeat(64),
		worktreePath: `/tmp/wt-${name}`,
		readOnly: false,
		baseSha: "1".repeat(40),
		level: "bounded",
		maxRounds: 3,
		roundsUsed: 1,
		autoMessagesUsed: 1,
		seenFindingIds: [],
		status: "running",
		sessionId: "sess-1",
		sessionFile: "/tmp/s.jsonl",
		tmuxPaneId: "%1",
		tmuxWindowId: "@1",
		lastReportSummary: "Working on task",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeSnapshot(overrides: Partial<CoordinatorPanelSnapshot> = {}): CoordinatorPanelSnapshot {
	return {
		role: {
			role: "coordinator",
			projectName: "demo-project",
			projectDir: "/Users/alice/.pi/coordinator/demo-project",
			sessionId: "sess-coord",
		},
		paused: false,
		runningCount: 2,
		queuedCount: 1,
		coordinatorPendingMail: 0,
		children: [
			{ record: makeChild("alpha", { lastReportSummary: "Line1\nLine2\t\u001b[31mred\u001b[0m" }), paneAlive: true, pendingMail: 0 },
			{ record: makeChild("beta", { status: "done", level: "ask" }), paneAlive: false, pendingMail: 2 },
		],
		config: {
			maxRunningChildren: 3,
			correctionRounds: 3,
			maxAutomaticMessages: 10,
			launchMode: "split",
			baseDir: "/Users/alice/.pi/coordinator",
			guardedCommands: ["git push"],
		},
		configPath: "/Users/alice/.pi/agent/coordinator.json",
		envBaseDirOverride: null,
		...overrides,
	};
}

function assertFrameInvariants(lines: string[], width: number, termRows: number): void {
	const maxAllowed = Math.max(6, Math.floor((termRows * PANEL_HEIGHT_PERCENT) / 100));
	assert.ok(lines.length <= maxAllowed, `height ${lines.length} exceeds budget ${maxAllowed}`);
	for (const line of lines) {
		assert.equal(line.includes("\n"), false, "rendered line must never contain a newline");
		assert.equal(line.includes("\r"), false, "rendered line must never contain CR");
		assert.ok(visibleWidth(line) <= width, `line visible width ${visibleWidth(line)} > ${width}`);
	}
}

test("CoordinatorPanel respects width, height budget, and zero-newline invariants on hostile content at widths 20 and 80", () => {
	const snap = makeSnapshot();
	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snap,
		togglePause: async () => "paused",
		setChildLevel: async () => "level updated",
		setChildRounds: async () => "rounds updated",
		updateConfig: async () => "saved",
	};

	for (const rows of [12, 24, 40]) {
		for (const width of [20, 80]) {
			const { tui } = fakeTui(rows);
			const panel = new CoordinatorPanel(tui, fakeTheme(), actions, () => {});
			const childLines = panel.render(width);
			assertFrameInvariants(childLines, width, rows);
			// Footer keys stay inside the bottom section (second-to-last or third-to-last row with frame)
			assert.ok(childLines.some((l) => l.includes("Esc")));

			panel.handleInput("\t");
			const settingsLines = panel.render(width);
			assertFrameInvariants(settingsLines, width, rows);
			assert.ok(settingsLines.some((l) => l.includes("Launch mode")));
		}
	}

	// Wide panel renders column headers, status glyphs, and wrapped selected-child detail card
	const widePanel = new CoordinatorPanel(fakeTui(32).tui, fakeTheme(), actions, () => {});
	const wideLines = widePanel.render(96);
	assertFrameInvariants(wideLines, 96, 32);
	assert.ok(wideLines.some((l) => l.includes("NAME") && l.includes("STATUS") && l.includes("ROUNDS")));
	assert.ok(wideLines.some((l) => l.includes("● running")));
	assert.ok(wideLines.some((l) => l.includes("✓ done")));
	assert.ok(wideLines.some((l) => l.includes("worktree:")));
	assert.ok(wideLines.some((l) => l.includes("Line1 Line2 red")));
});

test("Children tab keys drive level, rounds, pause, open, close, close_all, cleanup, and ignore keys while action is in flight", async () => {
	const snap = makeSnapshot();
	let releasePending!: () => void;
	const calls: string[] = [];
	const doneResults: CoordinatorPanelResult[] = [];

	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snap,
		togglePause: async () => {
			calls.push("pause");
			snap.paused = !snap.paused;
			return "Paused";
		},
		setChildLevel: async (name, level) => {
			calls.push(`level:${name}:${level}`);
			await new Promise<void>((resolve) => {
				releasePending = resolve;
			});
			return `Set ${name} to ${level}`;
		},
		setChildRounds: async (name, rounds) => {
			calls.push(`rounds:${name}:${rounds}`);
			return `Rounds ${rounds}`;
		},
		updateConfig: async () => "ok",
	};

	const { tui } = fakeTui(30);
	const panel = new CoordinatorPanel(tui, fakeTheme(), actions, (res) => doneResults.push(res));

	// Start async level toggle -> keys while in flight must be ignored!
	panel.handleInput("l");
	panel.handleInput("x");
	panel.handleInput("p");
	assert.deepEqual(calls, ["level:alpha:ask"]);
	assert.equal(doneResults.length, 0);

	releasePending();
	await new Promise((r) => setTimeout(r, 10));

	// Navigate to beta, increment rounds, toggle pause, then press x -> closes overlay with close beta
	panel.handleInput("j");
	assert.equal(panel.selectedChildName, "beta");
	panel.handleInput("+");
	await new Promise((r) => setTimeout(r, 10));
	panel.handleInput("p");
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(calls, ["level:alpha:ask", "rounds:beta:4", "pause"]);

	panel.handleInput("x");
	assert.deepEqual(doneResults, [{ kind: "close", childName: "beta", tab: "children" }]);

	// Separate instances for o, X, c
	for (const [key, expected] of [
		["o", { kind: "open", childName: "alpha", tab: "children" }],
		["X", { kind: "close_all", tab: "children" }],
		["c", { kind: "cleanup", tab: "children" }],
	] as const) {
		const res: CoordinatorPanelResult[] = [];
		const p2 = new CoordinatorPanel(fakeTui(30).tui, fakeTheme(), actions, (r) => res.push(r));
		p2.handleInput(key);
		assert.deepEqual(res, [expected]);
	}
});

test("Settings tab edits launchMode, numeric settings, and baseDir", async () => {
	const snap = makeSnapshot();
	const saved: CoordinatorConfig[] = [];
	const doneResults: CoordinatorPanelResult[] = [];

	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snap,
		togglePause: async () => "",
		setChildLevel: async () => "",
		setChildRounds: async () => "",
		updateConfig: async (next) => {
			snap.config = next;
			saved.push(next);
			return "Saved settings.";
		},
	};

	const panel = new CoordinatorPanel(
		fakeTui(30).tui,
		fakeTheme(),
		actions,
		(r) => doneResults.push(r),
		{ initialTab: "settings" },
	);

	// Row 0: launchMode split -> window
	panel.handleInput(" ");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.launchMode, "window");

	// Row 1: maxRunningChildren 3 -> 4
	panel.handleInput("j");
	panel.handleInput("+");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.maxRunningChildren, 4);

	// Move to row 4 (baseDir) and press Enter -> returns edit_base_dir
	panel.handleInput("j");
	panel.handleInput("j");
	panel.handleInput("j");
	assert.equal(panel.selectedSettingKey, "baseDir");
	panel.handleInput("\r");
	assert.deepEqual(doneResults, [{ kind: "edit_base_dir", tab: "settings" }]);

	// Row 5 (guardedCommands) -> returns edit_guarded_commands
	const guardResults: CoordinatorPanelResult[] = [];
	const panel2 = new CoordinatorPanel(
		fakeTui(30).tui,
		fakeTheme(),
		actions,
		(r) => guardResults.push(r),
		{ initialTab: "settings" },
	);
	for (let i = 0; i < 5; i++) panel2.handleInput("j");
	assert.equal(panel2.selectedSettingKey, "guardedCommands");
	panel2.handleInput("\r");
	assert.deepEqual(guardResults, [{ kind: "edit_guarded_commands", tab: "settings" }]);
});

test("Non-coordinator session shows Start coordinator prompt and Enter/i returns init action", () => {
	const snap = makeSnapshot({ role: null, children: [], runningCount: 0, queuedCount: 0 });
	const results: CoordinatorPanelResult[] = [];
	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snap,
		togglePause: async () => "",
		setChildLevel: async () => "",
		setChildRounds: async () => "",
		updateConfig: async () => "",
	};

	const panel = new CoordinatorPanel(fakeTui(24).tui, fakeTheme(), actions, (r) => results.push(r));
	const rendered = panel.render(80);
	assert.ok(rendered.some((l) => l.includes("Start coordinator")));

	panel.handleInput("i");
	assert.deepEqual(results, [{ kind: "init", tab: "children" }]);
});
