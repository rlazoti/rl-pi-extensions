/**
 * `/scheduled-tasks` — the interactive schedule panel.
 *
 * One framed panel over the store file: a summary line, the records grouped by
 * what needs a look (Failing first, then Due, Paused, Scheduled, Done), and
 * keys to pause, resume or delete a schedule without leaving the editor. The
 * layout borrows the repo's shared frame (`../panel.js`), and the row budget
 * follows the one-number rule: `PANEL_HEIGHT_PERCENT` is BOTH the component's
 * row budget and the `maxHeight` the host is told, because pi-tui slices the
 * overlay's lines to that cap — budget past it and the rows lost are the key
 * hints and the bottom border. Spare rows go above the footer, never below it.
 *
 * The keystroke mirror of `todos/viewer.ts` (COORDINATOR.md D5): move the
 * cursor, `enter` for detail, `p` pause/resume, `x` delete, keys in the last
 * rows.
 *
 * Writing is delegated. The viewer never touches the store: it asks for an
 * action through `act`, which is where the write (through `store.mutate`) and
 * its refusals belong. Records are re-read through `listRecords` on every
 * render, so a write by another Pi process shows without a reload.
 *
 * While an action is in flight every key is ignored. Two `x` keystrokes in a
 * row would otherwise delete whatever moved into the second one's slot.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { fit, frameLines, fillRows } from "../panel.js";
import { formatNextFire, formatRelativeTime, formatRunBudget, oneDisplayLine } from "./format.js";
import type { ScheduleRecord } from "./types.js";

export type ScheduleAction = "pause" | "resume" | "delete";

/** Runs one action. Resolves to a status line to show in the panel. */
export type ScheduleActionHandler = (record: ScheduleRecord, action: ScheduleAction) => Promise<string>;

/**
 * How much of the terminal the panel may take — and the number the host is told
 * as `maxHeight` when the overlay is opened. Both sides must be this one
 * number; see the file header.
 */
export const PANEL_HEIGHT_PERCENT = 80;

/** The key hints, in two lines: one line of every binding overflows the frame. */
const FOOTER_LINES = ["↑↓ move  enter details  p pause/resume  x delete", "q close"];
/** Keys while a record's detail is open: the only way out is back (or leave). */
const DETAIL_FOOTER_LINES = ["enter/esc back  q close"];

/** One section header plus its records; assignment is exclusive and ordered. */
interface Section {
	title: string;
	role: "error" | "warning" | "accent" | "muted" | "dim";
	records: ScheduleRecord[];
}

type Row = { kind: "section"; title: string; role: Section["role"]; count: number } | { kind: "record"; record: ScheduleRecord };

/** Leading glyph per record: the last result is part of the row's identity. */
export function recordGlyph(record: ScheduleRecord, now: number): string {
	if (record.status === "completed") return "✓";
	if (record.status === "paused") return "⏸";
	if (record.consecutiveFailures > 0) return "✗";
	if (record.nextFireAt !== null && record.nextFireAt <= now) return "▲";
	return "●";
}

export class ScheduleViewer {
	private readonly listRecords: () => ScheduleRecord[];
	private readonly now: () => number;
	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly done: () => void;
	private readonly act: ScheduleActionHandler;

	private cursor = 0;
	private offset = 0;
	private bodyRows = 1;
	private status: string | undefined;
	private busy = false;
	private closed = false;
	/** The record whose detail is open; null shows the list. */
	private detailId: string | null = null;

	constructor(
		listRecords: () => ScheduleRecord[],
		theme: Theme,
		tui: TUI,
		done: () => void,
		act: ScheduleActionHandler,
		opts: { now?: () => number; cursor?: number } = {},
	) {
		this.listRecords = listRecords;
		this.now = opts.now ?? (() => Date.now());
		this.theme = theme;
		this.tui = tui;
		this.done = done;
		this.act = act;
		this.cursor = Math.max(0, opts.cursor ?? 0);
	}

	/** Required by pi-tui's Component; nothing here is cached between frames. */
	invalidate(): void {}

	/** Test seam: the state a keystroke moves. */
	get view(): {
		cursor: number;
		offset: number;
		status: string | undefined;
		busy: boolean;
		closed: boolean;
		detailId: string | null;
	} {
		return {
			cursor: this.cursor,
			offset: this.offset,
			status: this.status,
			busy: this.busy,
			closed: this.closed,
			detailId: this.detailId,
		};
	}

	/** Test seam: the records the cursor can reach, in panel order. */
	visibleRecords(records: ScheduleRecord[] = this.listRecords()): ScheduleRecord[] {
		return this.sections(records).flatMap((section) => section.records);
	}

	handleInput(data: string): void {
		if (this.closed || this.busy) return;

		if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, "q")) {
			this.close();
			return;
		}

		if (this.detailId !== null) {
			// Detail mode has no actions: escape/enter go back to the list, and
			// leaving the detail is never also a close (escape leaves first).
			if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter) || matchesKey(data, Key.backspace)) {
				this.detailId = null;
				this.changed();
			}
			return;
		}

		if (matchesKey(data, Key.escape)) {
			this.close();
			return;
		}

		const records = this.visibleRecords();
		if (records.length === 0) {
			// Nothing to move a cursor over: the panel is a message, and enter leaves it.
			if (matchesKey(data, Key.enter)) this.close();
			return;
		}

		this.cursor = Math.min(this.cursor, records.length - 1);
		const selected = records[this.cursor]!;

		if (matchesKey(data, Key.up) || matchesKey(data, "k")) this.cursor = Math.max(0, this.cursor - 1);
		else if (matchesKey(data, Key.down) || matchesKey(data, "j")) this.cursor = Math.min(records.length - 1, this.cursor + 1);
		else if (matchesKey(data, Key.home) || matchesKey(data, "g")) this.cursor = 0;
		else if (matchesKey(data, Key.end)) this.cursor = records.length - 1;
		else if (matchesKey(data, Key.enter)) {
			this.detailId = selected.id;
		} else if (matchesKey(data, "p")) void this.run(selected, selected.status === "paused" ? "resume" : "pause");
		else if (matchesKey(data, "x")) void this.run(selected, "delete");
		else return;

		this.scrollIntoView(records.length);
		this.changed();
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.done();
	}

	private async run(record: ScheduleRecord, action: ScheduleAction): Promise<void> {
		this.busy = true;
		this.status = `${action} ${record.id}…`;
		this.changed();
		try {
			this.status = await this.act(record, action);
		} catch (error) {
			// A refused action is reported in the panel, never thrown into the UI loop.
			this.status = error instanceof Error ? error.message : String(error);
		} finally {
			this.busy = false;
			// The acted-on record may be gone; the detail pane falls back to the list.
			const visible = this.visibleRecords();
			this.cursor = Math.min(this.cursor, Math.max(0, visible.length - 1));
			if (this.detailId !== null && !visible.some((record2) => record2.id === this.detailId)) this.detailId = null;
			this.changed();
		}
	}

	/**
	 * The panel's sections in display order, each record in exactly one of them.
	 * A failure streak outranks a due slot: `p` and `x` matter more for a
	 * schedule that keeps failing than for one that is merely waiting.
	 */
	sections(records: readonly ScheduleRecord[]): Section[] {
		const now = this.now();
		const isDue = (r: ScheduleRecord) =>
			r.status === "active" && r.consecutiveFailures === 0 && r.nextFireAt !== null && r.nextFireAt <= now;
		const sections: Section[] = [
			{ title: "Failing", role: "error", records: records.filter((r) => r.status === "active" && r.consecutiveFailures > 0) },
			{ title: "Due", role: "warning", records: records.filter(isDue) },
			{ title: "Paused", role: "muted", records: records.filter((r) => r.status === "paused") },
			{
				title: "Scheduled",
				role: "accent",
				records: records.filter((r) => r.status === "active" && r.consecutiveFailures === 0 && !isDue(r)),
			},
			{ title: "Done", role: "dim", records: records.filter((r) => r.status === "completed") },
		];
		return sections.filter((section) => section.records.length > 0);
	}

	private rows(records: readonly ScheduleRecord[]): Row[] {
		const rows: Row[] = [];
		for (const section of this.sections(records)) {
			rows.push({ kind: "section", title: section.title, role: section.role, count: section.records.length });
			for (const record of section.records) rows.push({ kind: "record", record });
		}
		return rows;
	}

	/** Keep the cursor inside the window; the window moves, the list does not. */
	private scrollIntoView(total: number): void {
		const max = Math.max(0, total - this.bodyRows);
		if (this.cursor < this.offset) this.offset = Math.max(0, Math.min(this.cursor, max));
		else if (this.cursor >= this.offset + this.bodyRows) {
			this.offset = Math.max(0, Math.min(this.cursor - this.bodyRows + 1, max));
		} else this.offset = Math.max(0, Math.min(this.offset, max));
	}

	private changed(): void {
		try {
			this.tui.requestRender();
		} catch {
			// A host that refuses a repaint is not a reason to fail a keystroke.
		}
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, Math.floor(width));
		const availableRows = Math.max(5, Math.floor((this.tui.terminal.rows * PANEL_HEIGHT_PERCENT) / 100));
		const paddingY = availableRows >= 14 ? 1 : 0;
		const contentWidth = safeWidth - 4;
		const contentRows = availableRows - 2 - paddingY * 2;

		const detail = this.detailId === null ? null : this.listRecords().find((r) => r.id === this.detailId) ?? null;
		const footerLines = this.detailId !== null ? DETAIL_FOOTER_LINES : FOOTER_LINES;
		const chrome = 1 + (this.status ? 1 : 0) + footerLines.length;

		const body: string[] = [];
		if (this.detailId !== null) {
			// The detail pane reads like a record card; the footer and status still
			// get their rows, so the card is capped to what is left. A spilling
			// tail (cwd last) is cut before the keys are — the keys are the way out.
			const budget = Math.max(1, contentRows - chrome);
			const card = detail ? this.detailLines(detail) : [this.theme.fg("dim", "  (this record is gone — another process removed it)")];
			for (const line of card.slice(0, budget)) body.push(fit(line, contentWidth));
		} else {
			const records = this.listRecords();
			const visible = this.visibleRecords(records);
			const headings = this.sections(records).length;
			this.bodyRows = Math.max(1, contentRows - chrome - headings);
			// The "N more below" line is structural too: it tells the reader the
			// list did not fit, so it gets its row before the records take the last one.
			if (visible.length > this.bodyRows) this.bodyRows = Math.max(1, this.bodyRows - 1);

			body.push(fit(this.summaryLine(records), contentWidth));
			if (records.length === 0) {
				body.push(
					fit(
						this.theme.fg("dim", "No scheduled tasks. Ask the agent: \"every weekday at 9, run npm test\"."),
						contentWidth,
					),
				);
			} else {
				this.cursor = Math.min(this.cursor, visible.length - 1);
				this.scrollIntoView(visible.length);
				let index = -1;
				for (const row of this.rows(records)) {
					if (row.kind === "section") {
						body.push(fit(this.sectionLine(row.title, row.role, row.count), contentWidth));
						continue;
					}
					index++;
					if (index < this.offset || index >= this.offset + this.bodyRows) continue;
					body.push(fit(this.recordLine(row.record, index === this.cursor), contentWidth));
				}
				const hidden = visible.length - Math.min(visible.length, this.bodyRows);
				if (hidden > 0) body.push(fit(this.theme.fg("dim", `… ${hidden} more below (↓ to scroll)`), contentWidth));
			}
		}

		const statusLine: string[] = [];
		const footer: string[] = [];
		if (this.status) statusLine.push(fit(this.theme.fg("dim", this.status), contentWidth));
		for (const line of footerLines) footer.push(fit(this.theme.fg("dim", line), contentWidth));
		// The keys are the way out, so they are never the rows a short terminal
		// loses: the body is capped to what is left, and a too-long body sheds its
		// own tail rows, never the footer. Spare rows then go between the list and
		// the keys — padding under the footer leaves the keys floating mid-frame,
		// where a reader looks for the way out and finds an empty row.
		const maxBody = Math.max(0, contentRows - statusLine.length - footer.length);
		if (body.length > maxBody) body.length = maxBody;
		else for (let row = body.length; row < maxBody; row++) body.push("");
		body.push(...statusLine, ...footer);

		return frameLines(this.theme, fillRows(body, contentRows), safeWidth, paddingY, " Scheduled tasks ");
	}

	private summaryLine(records: readonly ScheduleRecord[]): string {
		const now = this.now();
		const active = records.filter((r) => r.status === "active");
		const failing = active.filter((r) => r.consecutiveFailures > 0).length;
		const due = active.filter((r) => r.consecutiveFailures === 0 && r.nextFireAt !== null && r.nextFireAt <= now).length;
		const parts = [
			this.theme.fg("muted", `${records.length} task${records.length === 1 ? "" : "s"}`),
			this.theme.fg("dim", `${active.length} active`),
		];
		if (due > 0) parts.push(this.theme.fg("warning", `${due} due`));
		if (failing > 0) parts.push(this.theme.fg("error", `${failing} failing`));
		const paused = records.filter((r) => r.status === "paused").length;
		if (paused > 0) parts.push(this.theme.fg("dim", `${paused} paused`));
		return `  ${parts.join(this.theme.fg("dim", " · "))}`;
	}

	private sectionLine(title: string, role: Section["role"], count: number): string {
		return `  ${this.theme.fg(role, this.theme.bold(title))} ${this.theme.fg("dim", `(${count})`)}`;
	}

	/**
	 * One row per record: cursor, last-result glyph, id, schedule, next fire,
	 * run budget, and the tails a failing or skipping record must not hide.
	 * Every stored string passes through `oneDisplayLine` — a hand-edited file
	 * can carry anything, and one element of `render()` is one terminal row.
	 */
	private recordLine(record: ScheduleRecord, focused: boolean): string {
		const cursor = focused ? this.theme.fg("accent", "❯") : " ";
		const glyph =
			record.consecutiveFailures > 0
				? this.theme.fg("error", recordGlyph(record, this.now()))
				: record.status === "completed" || record.status === "paused"
					? this.theme.fg("dim", recordGlyph(record, this.now()))
					: this.theme.fg("accent", recordGlyph(record, this.now()));
		const id = this.theme.bold(oneDisplayLine(record.id));
		const kind = this.theme.fg("dim", record.kind === "prompt" ? "⚡" : "$");
		const schedule = this.theme.fg("muted", oneDisplayLine(record.schedule));
		const next = this.theme.fg("dim", `next ${formatNextFire(record, this.now())}`);
		const runs = this.theme.fg("dim", `runs ${formatRunBudget(record)}`);
		const tails: string[] = [];
		if (record.consecutiveFailures > 0) tails.push(this.theme.fg("error", `${record.consecutiveFailures} failing`));
		if (record.skippedOverlaps > 0) tails.push(this.theme.fg("warning", `+${record.skippedOverlaps} skipped`));
		return `  ${cursor} ${glyph} ${kind} ${id}  ${schedule}  ${next}  ${runs}${tails.length ? `  ${tails.join(" ")}` : ""}`;
	}

	/** The detail pane: state, slot, budget, and the error the list row hides. */
	private detailLines(record: ScheduleRecord): string[] {
		const lines: string[] = [];
		lines.push(`  ${this.theme.fg("accent", this.theme.bold(oneDisplayLine(record.id)))} ${this.theme.fg("dim", `(${record.status})`)}`);
		lines.push(`  ${this.theme.fg("dim", "kind")}      ${record.kind === "prompt" ? "⚡ prompt" : "$ command"}`);
		lines.push(`  ${this.theme.fg("dim", "schedule")}  ${this.theme.fg("muted", oneDisplayLine(record.schedule))}`);
		const slot =
			record.status === "active" && record.nextFireAt !== null
				? `${formatRelativeTime(record.nextFireAt, this.now())}  ${this.theme.fg("dim", `(${new Date(record.nextFireAt).toISOString()})`)}`
				: this.theme.fg("dim", formatNextFire(record, this.now()));
		lines.push(`  ${this.theme.fg("dim", "next fire")} ${slot}`);
		lines.push(`  ${this.theme.fg("dim", "runs")}      ${formatRunBudget(record)}`);
		if (record.lastFiredAt !== undefined) {
			lines.push(`  ${this.theme.fg("dim", "last fire")} ${formatRelativeTime(record.lastFiredAt, this.now())}`);
		}
		if (record.skippedOverlaps > 0) {
			lines.push(`  ${this.theme.fg("dim", "skipped")}   ${this.theme.fg("warning", `${record.skippedOverlaps} overlaps`)}`);
		}
		if (record.consecutiveFailures > 0) {
			lines.push(`  ${this.theme.fg("dim", "failures")}  ${this.theme.fg("error", `${record.consecutiveFailures} in a row`)}`);
		}
		const body = record.kind === "prompt" ? record.prompt : record.command;
		if (body) {
			lines.push(`  ${this.theme.fg("dim", record.kind === "prompt" ? "prompt" : "command")}`);
			for (const raw of body.split(/\r?\n/).slice(0, 6)) {
				const line = oneDisplayLine(raw);
				if (line) lines.push(this.theme.fg("muted", `    ${line}`));
			}
		}
		if (record.lastError) {
			lines.push(`  ${this.theme.fg("error", this.theme.bold("last error"))}`);
			for (const raw of record.lastError.split(/\r?\n/).slice(0, 6)) {
				const line = oneDisplayLine(raw);
				if (line) lines.push(this.theme.fg("error", `    ${line}`));
			}
		}
		if (record.cwd) lines.push(`  ${this.theme.fg("dim", "cwd")}       ${oneDisplayLine(record.cwd)}`);
		return lines;
	}
}
