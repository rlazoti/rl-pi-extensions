import { homedir } from "node:os";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, visibleWidth, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { fit, frameLines, panelLine } from "../panel.js";
import {
	MAX_ALLOWED_AUTO_MESSAGES,
	MAX_ALLOWED_ROUNDS,
	MAX_ALLOWED_RUNNING_CHILDREN,
	MAX_ALLOWED_STALL_AFTER_MS,
	resolveTerminal,
	type TerminalEnv,
} from "./config.js";
import type { AutonomyLevel, ChildRecord, ChildStatus, CoordinatorConfig, RoleBinding, TerminalSetting } from "./types.js";

export const PANEL_HEIGHT_PERCENT = 55;

export type PanelTab = "children" | "settings";

export interface PanelChildItem {
	record: ChildRecord;
	paneAlive: boolean;
	pendingMail: number;
	/**
	 * Advisory stall tag: running, live pane, quiet past `stallAfterMs`, and
	 * flagged this episode. The builder computes it; the panel only renders.
	 * Absent (or false) renders the plain pane tokens.
	 */
	stalled?: boolean;
}

export interface CoordinatorPanelSnapshot {
	role: RoleBinding | null;
	paused: boolean;
	runningCount: number;
	queuedCount: number;
	coordinatorPendingMail: number;
	children: PanelChildItem[];
	config: CoordinatorConfig;
	configPath: string;
	envBaseDirOverride: string | null;
	/** Env slice for the resolved-backend display. Defaults to process.env when omitted. */
	env?: TerminalEnv;
}

export type CoordinatorPanelResult =
	| Readonly<{ kind: "cancel" }>
	| Readonly<{ kind: "init"; tab: PanelTab }>
	| Readonly<{ kind: "open"; childName: string; tab: PanelTab }>
	| Readonly<{ kind: "close"; childName: string; tab: PanelTab }>
	| Readonly<{ kind: "close_all"; tab: PanelTab }>
	| Readonly<{ kind: "cleanup"; tab: PanelTab }>
	| Readonly<{ kind: "edit_base_dir"; tab: PanelTab }>
	| Readonly<{ kind: "edit_guarded_commands"; tab: PanelTab }>;

export interface CoordinatorPanelActions {
	loadSnapshot: () => CoordinatorPanelSnapshot;
	togglePause: () => Promise<string>;
	setChildLevel: (childName: string, level: AutonomyLevel) => Promise<string>;
	setChildRounds: (childName: string, rounds: number) => Promise<string>;
	updateConfig: (next: CoordinatorConfig) => Promise<string>;
}

export interface CoordinatorPanelOptions {
	initialTab?: PanelTab;
	initialStatus?: string;
	signal?: AbortSignal;
}

interface SettingRowSpec {
	key: keyof CoordinatorConfig;
	label: string;
	help: string | ((cfg: CoordinatorConfig, snapshot: CoordinatorPanelSnapshot) => string);
	format: (cfg: CoordinatorConfig, snapshot: CoordinatorPanelSnapshot) => string;
}

function terminalEnv(snapshot: CoordinatorPanelSnapshot): TerminalEnv {
	return snapshot.env ?? process.env;
}

export const SETTING_ROWS: readonly SettingRowSpec[] = [
	{
		key: "terminal",
		label: "Terminal backend",
		help: (c, s) =>
			`Which terminal launches children: auto = tmux in tmux, rex in Rex; resolved: ${resolveTerminal(c.terminal, terminalEnv(s))}`,
		format: (c, s) => `${c.terminal} (${resolveTerminal(c.terminal, terminalEnv(s))})`,
	},
	{
		key: "launchMode",
		label: "Launch mode",
		help: "split = panes in coordinator window (main-vertical); window = detached tmux window",
		format: (c) => c.launchMode,
	},
	{
		key: "maxRunningChildren",
		label: "Max running children",
		help: `Concurrent active children per project (1..${MAX_ALLOWED_RUNNING_CHILDREN}). Raising starts queued work immediately.`,
		format: (c) => String(c.maxRunningChildren),
	},
	{
		key: "correctionRounds",
		label: "Default correction rounds",
		help: `Automatic correction rounds per bounded child (1..${MAX_ALLOWED_ROUNDS}).`,
		format: (c) => String(c.correctionRounds),
	},
	{
		key: "maxAutomaticMessages",
		label: "Max automatic messages",
		help: `Total automatic sends per bounded child before asking (1..${MAX_ALLOWED_AUTO_MESSAGES}).`,
		format: (c) => String(c.maxAutomaticMessages),
	},
	{
		key: "confirmChildStarts",
		label: "Confirm child starts",
		help: "true = child_start asks before launching; false = children start automatically, no confirmation dialog.",
		format: (c) => String(c.confirmChildStarts),
	},
	{
		key: "baseDir",
		label: "Projects folder",
		help: "Directory where <project>/ handoffs, reports, and .coord/ live (press Enter to edit).",
		format: (c) => shortenHome(c.baseDir),
	},
	{
		// Placed after Projects folder, NOT between Max automatic messages and
		// Confirm child starts: an existing pin holds that adjacency.
		key: "stallAfterMs",
		label: "Stall threshold",
		help: "Quiet time (pane live, no recorded activity) that tags a running child stalled. Advisory only. Steps by 60000 (1 min); 0 = off; default 840000 from docs/cadence-measurement.md.",
		format: (c) => (c.stallAfterMs === 0 ? "off" : `${c.stallAfterMs} ms`),
	},
	{
		key: "guardedCommands",
		label: "Guarded commands",
		help: "CLI prefixes requiring user approval before running, one per line (Enter to edit; empty = guard off).",
		format: (c) =>
			c.guardedCommands.length === 0
				? "(off)"
				: `${c.guardedCommands.length} rule(s): ${c.guardedCommands.slice(0, 3).join(", ")}${c.guardedCommands.length > 3 ? ", ..." : ""}`,
	},
];

/** Strip newlines, tabs, ANSI escapes, and control bytes so every rendered row stays one line. */
export function oneLine(raw: string): string {
	return raw
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function shortenHome(p: string): string {
	const home = homedir();
	if (home && p.startsWith(`${home}/`)) {
		return `~/${p.slice(home.length + 1)}`;
	}
	return p;
}

function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n));
}

function padCell(raw: string, width: number): string {
	const clean = oneLine(raw);
	const fitted = visibleWidth(clean) > width ? fit(clean, width) : clean;
	const pad = Math.max(0, width - visibleWidth(fitted));
	return fitted + " ".repeat(pad);
}

/** Word-wrap single-line text into at most `maxLines` lines, each <= `width`. */
function wrapWords(raw: string, width: number, maxLines: number): string[] {
	const clean = oneLine(raw);
	if (!clean || width <= 0 || maxLines <= 0) return [];
	const words = clean.split(" ");
	const out: string[] = [];
	let cur = "";

	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (!cur) {
			if (visibleWidth(word) <= width) {
				cur = word;
			} else {
				out.push(fit(word, width));
				if (out.length === maxLines) return out;
			}
			continue;
		}
		const candidate = `${cur} ${word}`;
		if (visibleWidth(candidate) <= width) {
			cur = candidate;
		} else {
			if (out.length + 1 === maxLines) {
				out.push(fit(`${cur} ${words.slice(i).join(" ")}`, width));
				return out;
			}
			out.push(cur);
			cur = visibleWidth(word) <= width ? word : fit(word, width);
		}
	}
	if (cur && out.length < maxLines) {
		out.push(fit(cur, width));
	}
	return out;
}

function statusDisplay(
	status: ChildStatus,
	theme: Theme,
	colWidth: number,
): string {
	const map: Record<ChildStatus, { glyph: string; color: "accent" | "success" | "warning" | "error" | "muted" | "dim" }> = {
		running: { glyph: "● running", color: "accent" },
		done: { glyph: "✓ done", color: "success" },
		waiting: { glyph: "◔ waiting", color: "warning" },
		blocked: { glyph: "✕ blocked", color: "error" },
		failed: { glyph: "✕ failed", color: "error" },
		offline: { glyph: "○ offline", color: "warning" },
		queued: { glyph: "◌ queued", color: "muted" },
		closed: { glyph: "· closed", color: "dim" },
	};
	const entry = map[status];
	return theme.fg(entry.color, padCell(entry.glyph, colWidth));
}

export class CoordinatorPanel implements Component, Focusable {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly actions: CoordinatorPanelActions;
	private readonly done: (result: CoordinatorPanelResult) => void;
	private readonly options: CoordinatorPanelOptions;

	private snapshot: CoordinatorPanelSnapshot;
	private activeTab: PanelTab;
	private childIndex = 0;
	private childScroll = 0;
	private settingIndex = 0;
	private statusLine: string;
	private inFlight = false;
	private completed = false;
	private isFocused = false;
	private abortListener: (() => void) | undefined;

	constructor(
		tui: TUI,
		theme: Theme,
		actions: CoordinatorPanelActions,
		done: (result: CoordinatorPanelResult) => void,
		options: CoordinatorPanelOptions = {},
	) {
		this.tui = tui;
		this.theme = theme;
		this.actions = actions;
		this.done = done;
		this.options = options;
		this.snapshot = actions.loadSnapshot();
		this.activeTab = options.initialTab ?? (this.snapshot.role?.role === "child" ? "settings" : "children");
		this.statusLine = options.initialStatus ? oneLine(options.initialStatus) : "";

		if (this.options.signal) {
			this.abortListener = () => this.complete({ kind: "cancel" });
			this.options.signal.addEventListener("abort", this.abortListener, { once: true });
		}
	}

	dispose(): void {
		if (this.abortListener && this.options.signal) {
			this.options.signal.removeEventListener("abort", this.abortListener);
			this.abortListener = undefined;
		}
	}

	get focused(): boolean {
		return this.isFocused;
	}

	set focused(value: boolean) {
		this.isFocused = value;
	}

	get tab(): PanelTab {
		return this.activeTab;
	}

	get selectedChildName(): string | null {
		return this.snapshot.children[this.childIndex]?.record.name ?? null;
	}

	get selectedSettingKey(): keyof CoordinatorConfig {
		return SETTING_ROWS[this.settingIndex]!.key;
	}

	private refresh(): void {
		this.snapshot = this.actions.loadSnapshot();
		if (this.snapshot.children.length === 0) {
			this.childIndex = 0;
			this.childScroll = 0;
		} else {
			this.childIndex = clamp(this.childIndex, 0, this.snapshot.children.length - 1);
		}
		this.tui.requestRender();
	}

	private runAction(fn: () => Promise<string>): void {
		if (this.inFlight || this.completed) return;
		this.inFlight = true;
		this.tui.requestRender();
		void fn()
			.then((msg) => {
				this.statusLine = oneLine(msg);
				this.snapshot = this.actions.loadSnapshot();
				if (this.snapshot.children.length === 0) {
					this.childIndex = 0;
					this.childScroll = 0;
				} else {
					this.childIndex = clamp(this.childIndex, 0, this.snapshot.children.length - 1);
				}
			})
			.catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				this.statusLine = oneLine(`Error: ${msg}`);
			})
			.finally(() => {
				this.inFlight = false;
				if (!this.completed) this.tui.requestRender();
			});
	}

	private complete(result: CoordinatorPanelResult): void {
		if (this.completed) return;
		this.completed = true;
		this.dispose();
		this.done(result);
	}

	private adjustSetting(delta: -1 | 1): void {
		const spec = SETTING_ROWS[this.settingIndex]!;
		const cur = this.snapshot.config;
		let next: CoordinatorConfig | null = null;

		if (spec.key === "terminal") {
			const order: TerminalSetting[] = ["auto", "tmux", "rex"];
			const idx = order.indexOf(cur.terminal);
			const nextIdx = (((delta > 0 ? idx + 1 : idx + 2) % 3) + 3) % 3;
			next = { ...cur, terminal: order[nextIdx]! };
		} else if (spec.key === "launchMode") {
			next = { ...cur, launchMode: cur.launchMode === "split" ? "window" : "split" };
		} else if (spec.key === "maxRunningChildren") {
			const val = clamp(cur.maxRunningChildren + delta, 1, MAX_ALLOWED_RUNNING_CHILDREN);
			if (val !== cur.maxRunningChildren) next = { ...cur, maxRunningChildren: val };
		} else if (spec.key === "correctionRounds") {
			const val = clamp(cur.correctionRounds + delta, 1, MAX_ALLOWED_ROUNDS);
			if (val !== cur.correctionRounds) next = { ...cur, correctionRounds: val };
		} else if (spec.key === "maxAutomaticMessages") {
			const val = clamp(cur.maxAutomaticMessages + delta, 1, MAX_ALLOWED_AUTO_MESSAGES);
			if (val !== cur.maxAutomaticMessages) next = { ...cur, maxAutomaticMessages: val };
		} else if (spec.key === "stallAfterMs") {
			// Minute steps: the value is a 14-minute-scale timer, not a counter.
			const val = clamp(cur.stallAfterMs + delta * 60000, 0, MAX_ALLOWED_STALL_AFTER_MS);
			if (val !== cur.stallAfterMs) next = { ...cur, stallAfterMs: val };
		} else if (spec.key === "confirmChildStarts") {
			next = { ...cur, confirmChildStarts: !cur.confirmChildStarts };
		}

		if (next) {
			const updated = next;
			this.runAction(() => this.actions.updateConfig(updated));
		}
	}

	handleInput(data: string): void {
		if (this.completed || this.inFlight) return;

		if (matchesKey(data, Key.escape) || data === "q") {
			this.complete({ kind: "cancel" });
			return;
		}

		if (matchesKey(data, Key.tab)) {
			this.activeTab = this.activeTab === "children" ? "settings" : "children";
			this.tui.requestRender();
			return;
		}
		if (data === "1") {
			this.activeTab = "children";
			this.tui.requestRender();
			return;
		}
		if (data === "2") {
			this.activeTab = "settings";
			this.tui.requestRender();
			return;
		}

		if (this.activeTab === "children") {
			this.handleChildrenInput(data);
		} else {
			this.handleSettingsInput(data);
		}
	}

	private handleChildrenInput(data: string): void {
		const role = this.snapshot.role;

		if (!role) {
			if (matchesKey(data, Key.enter) || data === "i") {
				this.complete({ kind: "init", tab: "children" });
			}
			return;
		}

		if (role.role !== "coordinator") {
			return;
		}

		if (data === "r") {
			this.statusLine = "Refreshed.";
			this.refresh();
			return;
		}
		if (data === "p") {
			this.runAction(() => this.actions.togglePause());
			return;
		}
		if (data === "c") {
			this.complete({ kind: "cleanup", tab: "children" });
			return;
		}
		if (data === "X") {
			this.complete({ kind: "close_all", tab: "children" });
			return;
		}

		const count = this.snapshot.children.length;
		if (count === 0) return;

		if (matchesKey(data, Key.up) || data === "k") {
			this.childIndex = clamp(this.childIndex - 1, 0, count - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.childIndex = clamp(this.childIndex + 1, 0, count - 1);
			this.tui.requestRender();
			return;
		}

		const selected = this.snapshot.children[this.childIndex];
		if (!selected) return;
		const name = selected.record.name;

		if (data === "o" || matchesKey(data, Key.enter)) {
			this.complete({ kind: "open", childName: name, tab: "children" });
			return;
		}
		if (data === "x") {
			this.complete({ kind: "close", childName: name, tab: "children" });
			return;
		}
		if (data === "l") {
			const nextLevel: AutonomyLevel = selected.record.level === "bounded" ? "ask" : "bounded";
			this.runAction(() => this.actions.setChildLevel(name, nextLevel));
			return;
		}
		if (data === "+" || data === "=") {
			const nextRounds = clamp(selected.record.maxRounds + 1, 1, MAX_ALLOWED_ROUNDS);
			if (nextRounds !== selected.record.maxRounds) {
				this.runAction(() => this.actions.setChildRounds(name, nextRounds));
			}
			return;
		}
		if (data === "-") {
			const nextRounds = clamp(selected.record.maxRounds - 1, 1, MAX_ALLOWED_ROUNDS);
			if (nextRounds !== selected.record.maxRounds) {
				this.runAction(() => this.actions.setChildRounds(name, nextRounds));
			}
			return;
		}
	}

	private handleSettingsInput(data: string): void {
		const count = SETTING_ROWS.length;
		if (matchesKey(data, Key.up) || data === "k") {
			this.settingIndex = clamp(this.settingIndex - 1, 0, count - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.settingIndex = clamp(this.settingIndex + 1, 0, count - 1);
			this.tui.requestRender();
			return;
		}

		const spec = SETTING_ROWS[this.settingIndex]!;
		if (spec.key === "baseDir") {
			if (matchesKey(data, Key.enter) || data === " ") {
				this.complete({ kind: "edit_base_dir", tab: "settings" });
			}
			return;
		}
		if (spec.key === "guardedCommands") {
			if (matchesKey(data, Key.enter) || data === " ") {
				this.complete({ kind: "edit_guarded_commands", tab: "settings" });
			}
			return;
		}

		if (matchesKey(data, Key.left) || data === "-" || data === "h") {
			this.adjustSetting(-1);
			return;
		}
		if (matchesKey(data, Key.right) || data === "+" || data === "=" || data === "l") {
			this.adjustSetting(1);
			return;
		}
		if (matchesKey(data, Key.enter) || data === " ") {
			if (spec.key === "launchMode" || spec.key === "terminal" || spec.key === "confirmChildStarts") {
				this.adjustSetting(1);
			}
		}
	}

	private divider(width: number): string {
		return this.theme.fg("borderMuted", "─".repeat(Math.max(1, width)));
	}

	private hintPair(key: string, label: string): string {
		return `${this.theme.bold(this.theme.fg("accent", key))} ${this.theme.fg("text", label)}`;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(10, width);
		const termRows = this.tui.terminal.rows || 24;
		// Keep the component's total height strictly within the overlay's maxHeight budget
		// so pi-tui never slices off the footer keys or bottom border.
		const maxTotalRows = Math.max(6, Math.floor((termRows * PANEL_HEIGHT_PERCENT) / 100));
		const framed = safeWidth >= 14 && maxTotalRows >= 8;
		const paddingY = framed && maxTotalRows >= 12 ? 1 : 0;
		const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth;
		const contentBudget = framed ? Math.max(4, maxTotalRows - 2 - paddingY * 2) : maxTotalRows;

		const showDividers = contentBudget >= 8;
		const tabBar = this.renderTabBar(innerWidth);
		const footerLine = this.renderFooter(innerWidth);
		const statusRow = this.statusLine
			? fit(this.theme.fg("warning", oneLine(this.statusLine)), innerWidth)
			: this.inFlight
				? fit(this.theme.fg("accent", "Working..."), innerWidth)
				: "";

		const topRows: string[] = showDividers ? [tabBar, this.divider(innerWidth)] : [tabBar];
		const bottomRows: string[] = [];
		if (showDividers) bottomRows.push(this.divider(innerWidth));
		if (statusRow) bottomRows.push(statusRow);
		bottomRows.push(footerLine);

		const bodyBudget = Math.max(1, contentBudget - topRows.length - bottomRows.length);
		const bodyLines =
			this.activeTab === "children"
				? this.renderChildrenBody(innerWidth, bodyBudget)
				: this.renderSettingsBody(innerWidth, bodyBudget);

		const assembled: string[] = [...topRows, ...bodyLines];
		// Spare rows go ABOVE the bottom divider & footer so key hints stay pinned to the bottom.
		while (assembled.length < contentBudget - bottomRows.length) {
			assembled.push("");
		}
		assembled.push(...bottomRows);

		const clamped = assembled.slice(0, contentBudget).map((l) => fit(l, innerWidth));
		return framed
			? frameLines(this.theme, clamped, safeWidth, paddingY, " Coordinator ")
			: clamped.map((line) => panelLine(this.theme, line, safeWidth));
	}

	private renderTabBar(width: number): string {
		const tab1 =
			this.activeTab === "children"
				? this.theme.bold(this.theme.fg("accent", "[1 Children]"))
				: this.theme.fg("muted", " 1 Children ");
		const tab2 =
			this.activeTab === "settings"
				? this.theme.bold(this.theme.fg("accent", "[2 Settings]"))
				: this.theme.fg("muted", " 2 Settings ");
		const left = `${tab1}  ${tab2}`;
		const right = this.theme.fg("muted", "Tab to switch");
		const gap = width - visibleWidth(left) - visibleWidth(right);
		if (gap >= 2) {
			return fit(`${left}${" ".repeat(gap)}${right}`, width);
		}
		return fit(left, width);
	}

	private renderFooter(width: number): string {
		const sep = this.theme.fg("dim", " · ");
		if (this.activeTab === "settings") {
			if (width < 52) {
				return fit([this.hintPair("Esc", "close"), this.hintPair("←/→", "edit"), this.hintPair("Tab", "tab")].join(sep), width);
			}
			return fit(
				[
					this.hintPair("Esc", "close"),
					this.hintPair("j/k", "move"),
					this.hintPair("←/→", "change"),
					this.hintPair("Enter", "edit"),
					this.hintPair("Tab", "switch"),
				].join(sep),
				width,
			);
		}
		if (!this.snapshot.role) {
			return fit(
				[
					this.hintPair("Esc", "close"),
					this.hintPair("Enter", "init project"),
					this.hintPair("Tab", "settings"),
				].join(sep),
				width,
			);
		}
		if (this.snapshot.role.role !== "coordinator") {
			return fit([this.hintPair("Esc", "close"), this.hintPair("Tab", "settings")].join(sep), width);
		}
		if (width < 64) {
			return fit(
				[
					this.hintPair("Esc", "close"),
					this.hintPair("o", "open"),
					this.hintPair("x", "close"),
					this.hintPair("l", "lvl"),
					this.hintPair("±", "rnd"),
					this.hintPair("p", "pause"),
				].join(sep),
				width,
			);
		}
		return fit(
			[
				this.hintPair("Esc", "close"),
				this.hintPair("j/k", "move"),
				this.hintPair("o", "open"),
				this.hintPair("x", "close"),
				this.hintPair("X", "all"),
				this.hintPair("l", "level"),
				this.hintPair("+/-", "rounds"),
				this.hintPair("p", "pause"),
				this.hintPair("c", "cleanup"),
			].join(sep),
			width,
		);
	}

	private renderChildrenBody(width: number, budget: number): string[] {
		const lines: string[] = [];
		const role = this.snapshot.role;

		if (!role) {
			lines.push(fit(this.theme.fg("muted", "This session is not a coordinator yet."), width));
			if (budget >= 3) lines.push("");
			lines.push(fit(this.theme.bold(this.theme.fg("accent", "› Start coordinator for a project (press Enter or i)")), width));
			return lines.slice(0, budget);
		}

		if (role.role === "child") {
			lines.push(fit(this.theme.bold(oneLine(`Child session: ${role.projectName}/${role.childName ?? "child"}`)), width));
			if (budget >= 3) lines.push("");
			lines.push(fit(this.theme.fg("muted", "Press Tab to edit global coordinator settings."), width));
			return lines.slice(0, budget);
		}

		const s = this.snapshot;
		const sep = this.theme.fg("dim", "   ");
		const statePill = s.paused
			? this.theme.bold(this.theme.fg("warning", "◔ PAUSED"))
			: this.theme.bold(this.theme.fg("success", "● active"));
		const mailPill =
			s.coordinatorPendingMail > 0
				? this.theme.bold(this.theme.fg("accent", `mail ${s.coordinatorPendingMail}`))
				: this.theme.fg("muted", "mail 0");
		lines.push(
			fit(
				[
					this.theme.bold(this.theme.fg("text", oneLine(role.projectName))),
					statePill,
					this.theme.fg("text", `running ${s.runningCount}/${s.config.maxRunningChildren}`),
					this.theme.fg("muted", `queued ${s.queuedCount}`),
					mailPill,
				].join(sep),
				width,
			),
		);

		if (budget <= 1) return lines.slice(0, budget);

		if (s.children.length === 0) {
			if (budget >= 3) lines.push("");
			lines.push(fit(this.theme.fg("muted", "No children yet. Ask the coordinator to start a batch."), width));
			return lines.slice(0, budget);
		}

		const showDetail = budget >= 8 && width >= 44;
		const detailReserve = showDetail ? 4 : 0; // divider + meta + up to 2 summary lines
		const showSpacer = budget >= 6;
		if (showSpacer) lines.push("");

		const showTableHeader = width >= 50 && budget - lines.length - detailReserve >= 3;
		const longestName = Math.max(...s.children.map((i) => oneLine(i.record.name).length));
		const nameW = clamp(longestName + 1, 10, Math.min(22, Math.max(10, width - 38)));
		const statusW = 11;
		const paneW = 9;
		const levelW = 9;
		const roundsW = 7;

		if (showTableHeader) {
			const hdr =
				`  ${padCell("NAME", nameW)} ${padCell("STATUS", statusW)} ${padCell("PANE", paneW)} ${padCell("LEVEL", levelW)} ${padCell("ROUNDS", roundsW)} MAIL`;
			lines.push(fit(this.theme.fg("muted", hdr), width));
		}

		const listBudget = Math.max(1, budget - lines.length - detailReserve);
		const needsScroll = s.children.length > listBudget;
		const visibleRows = needsScroll ? Math.max(1, listBudget - 1) : listBudget;
		if (this.childIndex < this.childScroll) this.childScroll = this.childIndex;
		if (this.childIndex >= this.childScroll + visibleRows) {
			this.childScroll = this.childIndex - visibleRows + 1;
		}
		const maxScroll = Math.max(0, s.children.length - visibleRows);
		this.childScroll = clamp(this.childScroll, 0, maxScroll);

		const slice = s.children.slice(this.childScroll, this.childScroll + visibleRows);
		for (let i = 0; i < slice.length; i++) {
			const idx = this.childScroll + i;
			const item = slice[i]!;
			const c = item.record;
			const selected = idx === this.childIndex;
			const marker = selected ? this.theme.bold(this.theme.fg("accent", "› ")) : "  ";

			if (width < 50) {
				const compact = `${oneLine(c.name)} ${c.status} ${c.level} ${c.roundsUsed}/${c.maxRounds}`;
				lines.push(fit(`${marker}${selected ? this.theme.bold(compact) : compact}`, width));
				continue;
			}

			const nameCol = selected
				? this.theme.bold(this.theme.fg("accent", padCell(c.name, nameW)))
				: this.theme.fg("text", padCell(c.name, nameW));
			const statusCol = statusDisplay(c.status, this.theme, statusW);
			// `stalled` replaces `live` in the PANE column: the stall rule only
			// holds for a live pane, so no liveness information is lost, and the
			// token stays distinct from live / pane-off / the text table's probe?.
			const paneRaw =
				c.status === "queued" || c.status === "closed"
					? "-"
					: item.stalled
						? "stalled"
						: item.paneAlive
							? "live"
							: "pane-off";
			const paneCol =
				paneRaw === "live"
					? this.theme.fg("success", padCell(paneRaw, paneW))
					: paneRaw === "pane-off"
						? this.theme.fg("warning", padCell(paneRaw, paneW))
						: paneRaw === "stalled"
							? this.theme.fg("accent", padCell(paneRaw, paneW))
							: this.theme.fg("dim", padCell(paneRaw, paneW));
			const levelCol =
				c.level === "ask"
					? this.theme.fg("warning", padCell(c.level, levelW))
					: this.theme.fg("text", padCell(c.level, levelW));
			const roundsCol = this.theme.fg("muted", padCell(`${c.roundsUsed}/${c.maxRounds}`, roundsW));
			const mailCol =
				item.pendingMail > 0
					? this.theme.bold(this.theme.fg("accent", String(item.pendingMail)))
					: this.theme.fg("dim", "-");

			lines.push(fit(`${marker}${nameCol} ${statusCol} ${paneCol} ${levelCol} ${roundsCol} ${mailCol}`, width));
		}

		if (needsScroll) {
			const above = this.childScroll;
			const below = Math.max(0, s.children.length - (this.childScroll + visibleRows));
			lines.push(fit(this.theme.fg("muted", `  (${above} above, ${below} below)`), width));
		}

		// Selected child detail block
		const selectedItem = s.children[this.childIndex];
		if (showDetail && selectedItem) {
			const remainingForDetail = budget - lines.length;
			if (remainingForDetail >= 3) {
				const rec = selectedItem.record;
				const commitStr = rec.lastReportCommit ? rec.lastReportCommit.slice(0, 8) : "-";
				const wtStr = shortenHome(rec.worktreePath);
				lines.push(this.divider(width));
				lines.push(
					fit(
						`${this.theme.bold(this.theme.fg("accent", oneLine(rec.name)))}  ${this.theme.fg("muted", `commit: ${commitStr}`)}  ${this.theme.fg("muted", `worktree: ${oneLine(wtStr)}`)}`,
						width,
					),
				);
				const summaryBudget = Math.min(3, Math.max(1, budget - lines.length));
				if (rec.lastReportSummary) {
					for (const line of wrapWords(rec.lastReportSummary, width, summaryBudget)) {
						lines.push(fit(this.theme.fg("text", line), width));
					}
				} else {
					lines.push(fit(this.theme.fg("muted", "No report received yet."), width));
				}
			}
		}

		return lines.slice(0, budget);
	}

	private renderSettingsBody(width: number, budget: number): string[] {
		const lines: string[] = [];
		const s = this.snapshot;
		lines.push(fit(this.theme.fg("muted", `Config file: ${oneLine(shortenHome(s.configPath))}`), width));
		if (s.envBaseDirOverride && budget >= SETTING_ROWS.length + 4) {
			lines.push(
				fit(
					this.theme.fg("warning", `Note: PI_COORDINATOR_DIR overrides baseDir (${oneLine(shortenHome(s.envBaseDirOverride))})`),
					width,
				),
			);
		}
		// The blank above the list is a nicety, not a right: with Stall threshold
		// the list is nine rows, and keeping it at the old slack dropped the
		// focused row's help to a single truncated line. It now yields whenever
		// the frame cannot still spare two lines for help beneath the list.
		if (budget >= SETTING_ROWS.length + 6) lines.push("");

		const labelW = width >= 50 ? 27 : 18;
		for (let i = 0; i < SETTING_ROWS.length && lines.length < budget; i++) {
			const spec = SETTING_ROWS[i]!;
			const selected = i === this.settingIndex;
			const marker = selected ? this.theme.bold(this.theme.fg("accent", "› ")) : "  ";
			const labelCol = selected
				? this.theme.bold(this.theme.fg("text", padCell(spec.label, labelW)))
				: this.theme.fg("muted", padCell(spec.label, labelW));
			const rawVal = oneLine(spec.format(s.config, s));
			const valCol = selected
				? this.theme.bold(this.theme.fg("accent", `[ ${rawVal} ]`))
				: this.theme.fg("text", `  ${rawVal}`);
			lines.push(fit(`${marker}${labelCol} ${valCol}`, width));
		}

		const focused = SETTING_ROWS[this.settingIndex];
		if (focused && lines.length + 2 <= budget) {
			lines.push("");
			lines.push(this.divider(width));
			// Ceiling 3, not 2: the settings list grew to nine rows when Stall
			// threshold joined, and a two-line cap left long helps truncated to one
			// line at ordinary heights. `budget - lines.length` still caps it, so a
			// short terminal keeps losing help lines before the footer loses rows.
			const helpBudget = Math.max(1, Math.min(3, budget - lines.length));
			const helpText = typeof focused.help === "function" ? focused.help(s.config, s) : focused.help;
			for (const line of wrapWords(helpText, width, helpBudget)) {
				lines.push(fit(this.theme.fg("muted", line), width));
			}
		}

		return lines.slice(0, budget);
	}

	invalidate(): void {}
}

export async function openCoordinatorPanel(
	ui: Pick<ExtensionUIContext, "custom">,
	actions: CoordinatorPanelActions,
	options: CoordinatorPanelOptions = {},
): Promise<CoordinatorPanelResult> {
	if (options.signal?.aborted) return { kind: "cancel" };
	const result = await ui.custom<CoordinatorPanelResult | undefined>(
		(tui, theme, _keybindings, done) => new CoordinatorPanel(tui, theme, actions, done, options),
		{
			overlay: true,
			overlayOptions: {
				width: "85%",
				maxHeight: `${PANEL_HEIGHT_PERCENT}%`,
				anchor: "center",
			},
		},
	);
	return result ?? { kind: "cancel" };
}
