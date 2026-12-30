/**
 * The next-fire row above the editor.
 *
 * One line, `⏰ standup in 12m`, naming the earliest slot among this store's
 * active records — the question the row answers is "when is Pi next going to
 * wake me", which is the earliest slot, not the list. The text comes from
 * `format.ts` (`formatWidgetRow`), so the widget is only about lifecycle:
 *
 * - **No row before there is something counting down.** A store with no
 *   active slot registers nothing, and the row is taken back when the last
 *   active record pauses, completes or is deleted.
 * - **One registration, then repaints.** `setWidget` is called once; later
 *   changes ask the host for a repaint.
 * - **The poll is the clock, and it is unref'd.** The row shows relative
 *   times, so it repaints on a slow interval while attached (this also
 *   catches a write by another Pi process — the file is re-read every
 *   repaint, never cached). Like the pump's interval, the poll must never be
 *   the reason a Pi process stays alive, so its handle is `unref`'d.
 * - **A store that throws hides the row, not the session.** The row sits
 *   above somebody's editor; unreadable bytes take the row away and say
 *   nothing louder than the tools already said.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { fit } from "../panel.js";
import { formatWidgetRow, oneDisplayLine, type WidgetRow } from "./format.js";
import type { ScheduleRecord } from "./types.js";

/** Widget slot. Namespaced so two extensions cannot overwrite each other's row. */
export const WIDGET_KEY = "scheduled-tasks";

/** Repaint cadence: relative times read in minutes, so 30 s loses nothing. */
export const DEFAULT_POLL_MS = 30_000;

/** A started interval, as both the real timer and a test seam return it. */
export interface PollHandle {
	unref?(): void;
}

export interface WidgetOptions {
	now?: () => number;
	/** Poll interval; 0 disables the poll (tests drive `update()` directly). */
	pollMs?: number;
	setIntervalImpl?: ((fn: () => void, ms: number) => PollHandle) | null;
	clearIntervalImpl?: ((handle: PollHandle) => void) | null;
}

export class ScheduledWidget {
	private readonly loadRecords: () => ScheduleRecord[];
	private readonly now: () => number;
	private readonly pollMs: number;
	private readonly setIntervalImpl: (fn: () => void, ms: number) => PollHandle;
	private readonly clearIntervalImpl: (handle: PollHandle) => void;

	private uiCtx: ExtensionUIContext | undefined;
	private tui: TUI | undefined;
	private registered = false;
	private poll: PollHandle | undefined;

	/**
	 * @param loadRecords reads the store on every call — the file, through
	 *     `store.load()`, never a snapshot kept across turns.
	 */
	constructor(loadRecords: () => ScheduleRecord[], options: WidgetOptions = {}) {
		this.loadRecords = loadRecords;
		this.now = options.now ?? (() => Date.now());
		this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
		this.setIntervalImpl = options.setIntervalImpl ?? ((fn, ms) => globalThis.setInterval(fn, ms) as unknown as PollHandle);
		this.clearIntervalImpl = options.clearIntervalImpl ?? ((handle) => globalThis.clearInterval(handle as never));
	}

	/** Point the row at this session's UI; starts (or keeps) the repaint poll. */
	setUICtx(uiCtx: ExtensionUIContext): void {
		this.uiCtx = uiCtx;
		if (this.pollMs > 0 && !this.poll) {
			this.poll = this.setIntervalImpl(() => this.update(), this.pollMs);
			// The poll must never be the reason a Pi process cannot exit.
			this.poll.unref?.();
		}
		this.update();
	}

	/** Test seam: whether the repaint poll is running. */
	get isPolling(): boolean {
		return this.poll !== undefined;
	}

	/** Test seam: whether the row is registered with the host right now. */
	get isRegistered(): boolean {
		return this.registered;
	}

	/** Show, repaint or take back the row to match what the file says now. */
	update(): void {
		if (!this.uiCtx) return;
		const row = this.rowText();
		if (row === null) {
			if (this.registered) {
				this.uiCtx.setWidget(WIDGET_KEY, undefined);
				this.registered = false;
				this.tui = undefined;
			}
			return;
		}
		if (!this.registered) {
			this.uiCtx.setWidget(
				WIDGET_KEY,
				(tui: TUI, theme) => {
					this.tui = tui;
					return {
						render: (width: number) => {
							// Re-read on every paint: a fire by the pump or a write by
							// another process shows on the next repaint without an event.
							const current = formatWidgetRow(this.loadSafely(), this.now());
							if (current === null) return [];
							const painted = current.failing
								? theme.fg("warning", oneDisplayLine(current.text))
								: theme.fg("dim", oneDisplayLine(current.text));
							const bar = theme.fg("dim", "─".repeat(Math.max(0, width)));
							return [bar, fit(` ${painted}`, Math.max(1, width)), bar];
						},
						invalidate: () => {},
					};
				},
				{ placement: "aboveEditor" },
			);
			this.registered = true;
		} else {
			try {
				this.tui?.requestRender();
			} catch {
				// A host that refuses a repaint is not a reason to fail a keystroke.
			}
		}
	}

	/** Forget everything, stop the poll and take the row away (session shutdown). */
	dispose(): void {
		if (this.poll) {
			this.clearIntervalImpl(this.poll);
			this.poll = undefined;
		}
		if (this.registered) this.uiCtx?.setWidget(WIDGET_KEY, undefined);
		this.registered = false;
		this.tui = undefined;
		this.uiCtx = undefined;
	}

	/** The row for the current instant, or null when nothing counts down. */
	private rowText(): WidgetRow | null {
		return formatWidgetRow(this.loadSafely(), this.now());
	}

	/** Unreadable bytes take the row away; they never propagate out of a paint. */
	private loadSafely(): ScheduleRecord[] {
		try {
			return this.loadRecords();
		} catch {
			return [];
		}
	}
}
