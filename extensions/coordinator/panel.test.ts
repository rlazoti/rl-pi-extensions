import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import {
	CoordinatorPanel,
	PANEL_HEIGHT_PERCENT,
	SETTING_ROWS,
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
			stallAfterMs: 840_000,
			launchMode: "split",
			terminal: "auto",
			rexBinary: "",
			confirmChildStarts: true,
			baseDir: "/Users/alice/.pi/coordinator",
			guardedCommands: ["git push"],
		},
		configPath: "/Users/alice/.pi/agent/coordinator.json",
		envBaseDirOverride: null,
		// Pinned empty so "auto" resolves to tmux no matter the test runner's own TMUX/REX_BLOCK.
		env: {},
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

test("Settings tab edits terminal backend, launchMode, numeric settings, and baseDir", async () => {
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

	// Row 0: terminal auto -> tmux (Enter/space) -> rex (right) -> tmux (left wraps back)
	panel.handleInput(" ");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.terminal, "tmux");
	panel.handleInput("=");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.terminal, "rex");
	panel.handleInput("-");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.terminal, "tmux");

	// Row 1: launchMode split -> window
	panel.handleInput("j");
	assert.equal(panel.selectedSettingKey, "launchMode");
	panel.handleInput(" ");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.launchMode, "window");

	// Row 2: maxRunningChildren 3 -> 4
	panel.handleInput("j");
	assert.equal(panel.selectedSettingKey, "maxRunningChildren");
	panel.handleInput("+");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.maxRunningChildren, 4);

	// Walk to the baseDir row and press Enter -> returns edit_base_dir
	while (panel.selectedSettingKey !== "baseDir") panel.handleInput("j");
	panel.handleInput("\r");
	assert.deepEqual(doneResults, [{ kind: "edit_base_dir", tab: "settings" }]);

	// The guardedCommands row -> returns edit_guarded_commands
	const guardResults: CoordinatorPanelResult[] = [];
	const panel2 = new CoordinatorPanel(
		fakeTui(30).tui,
		fakeTheme(),
		actions,
		(r) => guardResults.push(r),
		{ initialTab: "settings" },
	);
	while (panel2.selectedSettingKey !== "guardedCommands") panel2.handleInput("j");
	assert.equal(panel2.selectedSettingKey, "guardedCommands");
	panel2.handleInput("\r");
	assert.deepEqual(guardResults, [{ kind: "edit_guarded_commands", tab: "settings" }]);
});

test("Settings rows place Terminal backend directly above Launch mode", () => {
	const terminalRow = SETTING_ROWS.findIndex((r) => r.key === "terminal");
	const launchRow = SETTING_ROWS.findIndex((r) => r.key === "launchMode");
	assert.ok(terminalRow >= 0, "terminal row exists");
	assert.ok(launchRow >= 0, "launchMode row exists");
	assert.equal(terminalRow, launchRow - 1);
	assert.equal(SETTING_ROWS[terminalRow]!.label, "Terminal backend");
});

function settingsRender(snapshot: CoordinatorPanelSnapshot): string[] {
	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snapshot,
		togglePause: async () => "",
		setChildLevel: async () => "",
		setChildRounds: async () => "",
		updateConfig: async () => "Saved",
	};
	const panel = new CoordinatorPanel(fakeTui(40).tui, fakeTheme(), actions, () => {}, { initialTab: "settings" });
	return panel.render(90);
}

function childrenRender(snapshot: CoordinatorPanelSnapshot): string[] {
	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snapshot,
		togglePause: async () => "",
		setChildLevel: async () => "",
		setChildRounds: async () => "",
		updateConfig: async () => "Saved",
	};
	const panel = new CoordinatorPanel(fakeTui(40).tui, fakeTheme(), actions, () => {}, { initialTab: "children" });
	return panel.render(90);
}

test("Terminal backend row shows the setting with its resolved value; help names the resolved backend", () => {
	const plain = settingsRender(makeSnapshot());
	assert.ok(plain.some((l) => l.includes("Terminal backend") && l.includes("auto (tmux)")));
	assert.ok(plain.some((l) => l.includes("resolved: tmux")));

	const inRex = settingsRender(makeSnapshot({ env: { REX_BLOCK: "blk-7" } }));
	assert.ok(inRex.some((l) => l.includes("auto (rex)")));
	assert.ok(inRex.some((l) => l.includes("resolved: rex")));

	// tmux nested in Rex: TMUX wins.
	const nested = settingsRender(makeSnapshot({ env: { TMUX: "sock,1,0", REX_BLOCK: "blk-7" } }));
	assert.ok(nested.some((l) => l.includes("auto (tmux)")));

	// An explicit setting wins and the display shows both the setting and the resolution.
	const explicit = settingsRender(
		makeSnapshot({ config: { ...makeSnapshot().config, terminal: "tmux" }, env: { REX_BLOCK: "blk-7" } }),
	);
	assert.ok(explicit.some((l) => l.includes("tmux (tmux)")));
});

test("Confirm child starts row sits after Max automatic messages and before Projects folder", () => {
	// Resolved by label, never by absolute index: a past panel change broke fixed
	// indices when Terminal backend joined the list.
	const labels = SETTING_ROWS.map((r) => r.label);
	const i = labels.indexOf("Confirm child starts");
	assert.ok(i >= 0, "Confirm child starts row exists");
	assert.equal(labels[i - 1], "Max automatic messages");
	assert.equal(labels[i + 1], "Projects folder");
});

test("Confirm child starts row renders the current value for true and false snapshots", () => {
	const on = settingsRender(makeSnapshot({ config: { ...makeSnapshot().config, confirmChildStarts: true } }));
	assert.ok(on.some((l) => l.includes("Confirm child starts") && l.includes("true")));
	const off = settingsRender(makeSnapshot({ config: { ...makeSnapshot().config, confirmChildStarts: false } }));
	assert.ok(off.some((l) => l.includes("Confirm child starts") && l.includes("false")));
});

test("Confirm child starts cycles true -> false -> true and persists each direction through the injected save", async () => {
	const snap = makeSnapshot();
	const saved: CoordinatorConfig[] = [];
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
	const panel = new CoordinatorPanel(fakeTui(30).tui, fakeTheme(), actions, () => {}, { initialTab: "settings" });
	// Bounded walk by key, so a removed row fails an assertion instead of spinning.
	for (let i = 0; i < SETTING_ROWS.length && panel.selectedSettingKey !== "confirmChildStarts"; i++) {
		panel.handleInput("j");
	}
	assert.equal(panel.selectedSettingKey, "confirmChildStarts");

	panel.handleInput("="); // right: true -> false
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.confirmChildStarts, false);
	assert.equal(snap.config.confirmChildStarts, false);

	panel.handleInput(" "); // Enter/space cycles, same mechanism as Launch mode: false -> true
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.confirmChildStarts, true);

	panel.handleInput("-"); // left toggles as well: true -> false
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.confirmChildStarts, false);
});

test("Confirm child starts help states that false launches automatically without a confirmation dialog", () => {
	const spec = SETTING_ROWS.find((r) => r.key === "confirmChildStarts");
	assert.ok(spec, "confirmChildStarts row exists");
	const snap = makeSnapshot();
	const help = typeof spec.help === "function" ? spec.help(snap.config, snap) : spec.help;
	assert.match(help, /false/);
	assert.match(help, /confirmation dialog/i);
	assert.match(help, /auto/i);

	// The focused row's help also reaches the rendered frame.
	const actions: CoordinatorPanelActions = {
		loadSnapshot: () => snap,
		togglePause: async () => "",
		setChildLevel: async () => "",
		setChildRounds: async () => "",
		updateConfig: async () => "Saved",
	};
	const panel = new CoordinatorPanel(fakeTui(40).tui, fakeTheme(), actions, () => {}, { initialTab: "settings" });
	for (let i = 0; i < SETTING_ROWS.length && panel.selectedSettingKey !== "confirmChildStarts"; i++) {
		panel.handleInput("j");
	}
	const joined = panel.render(90).join(" ").replace(/\s+/g, " ");
	assert.ok(joined.includes("confirmation dialog"), "rendered help names the confirmation dialog");
	assert.ok(/false\s*=/.test(joined), "rendered help states the false value");
});

test("PANE column renders stalled for a flagged running child, distinct from live and pane-off", () => {
	const snap = makeSnapshot({
		children: [
			{ record: makeChild("quiet"), paneAlive: true, pendingMail: 0, stalled: true },
			{ record: makeChild("busy"), paneAlive: true, pendingMail: 0 },
			{ record: makeChild("gone", { status: "offline" }), paneAlive: false, pendingMail: 0 },
		],
	});
	const lines = childrenRender(snap);
	const row = (name: string) => lines.find((l) => l.includes(name)) ?? "";
	assert.ok(row("quiet").includes("stalled"), "flagged child shows the stalled token");
	assert.ok(!row("quiet").includes("live"), "the token replaces live, never rides beside it");
	assert.ok(row("busy").includes("live") && !row("busy").includes("stalled"), "unflagged live child stays live");
	assert.ok(row("gone").includes("pane-off") && !row("gone").includes("stalled"), "offline keeps pane-off");
});

test("Stall threshold row renders the value, steps by a minute, and shows off at zero", async () => {
	const snap = makeSnapshot();
	const saved: CoordinatorConfig[] = [];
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
	const panel = new CoordinatorPanel(fakeTui(40).tui, fakeTheme(), actions, () => {}, { initialTab: "settings" });
	for (let i = 0; i < SETTING_ROWS.length && panel.selectedSettingKey !== "stallAfterMs"; i++) {
		panel.handleInput("j");
	}
	assert.equal(panel.selectedSettingKey, "stallAfterMs");
	assert.ok(panel.render(90).some((l) => l.includes("Stall threshold") && l.includes("840000 ms")));

	panel.handleInput("="); // right: +60000 (1 min)
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.stallAfterMs, 900_000);
	panel.handleInput("-"); // left: back to the default
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(saved.at(-1)?.stallAfterMs, 840_000);

	// Zero renders "off" and steps down from the minimum clamp, never below.
	snap.config = { ...snap.config, stallAfterMs: 0 };
	assert.ok(panel.render(90).some((l) => l.includes("Stall threshold") && l.includes("off")));
	const spec = SETTING_ROWS.find((r) => r.key === "stallAfterMs");
	assert.ok(spec);
	const help = typeof spec.help === "function" ? spec.help(snap.config, snap) : spec.help;
	assert.match(help, /cadence-measurement\.md/);
	assert.match(help, /advisory/i);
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
