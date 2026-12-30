/**
 * The next-fire row's behaviour: when it appears, what it says, when it goes
 * away, and what it must never do to the process it decorates.
 *
 * The text itself is `format.ts`'s `formatWidgetRow` and is tested there.
 * What matters here is the lifecycle, because the row sits above somebody's
 * editor: a row that outlives the schedule, a timer that keeps a Pi process
 * alive, or a store that throws and takes the session with it are all worse
 * than no widget.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { DEFAULT_POLL_MS, ScheduledWidget, WIDGET_KEY, type PollHandle } from "./widget.ts";
import type { ScheduleRecord } from "./types.ts";

const NOW = 1_766_112_000_000;

function record(overrides: Partial<ScheduleRecord> & { id: string }): ScheduleRecord {
	return {
		kind: "prompt",
		schedule: "30m",
		status: "active",
		sessionId: "session-1",
		cwd: "",
		createdAt: new Date(NOW - 86_400_000).toISOString(),
		nextFireAt: NOW + 720_000,
		runCount: 0,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		prompt: "stand up",
		...overrides,
	};
}

interface Recorded {
	key: string;
	options?: { placement?: string };
}

function harness(initial: ScheduleRecord[] = [], options: { pollMs?: number; loadFails?: boolean } = {}) {
	const calls: Recorded[] = [];
	let factory: ((tui: unknown, theme: unknown) => { render: (width: number) => string[]; invalidate(): void }) | undefined;
	const uiCtx = {
		setWidget: (key: string, fn: unknown, opts?: Recorded["options"]) => {
			calls.push({ key, options: opts });
			factory = fn as typeof factory;
		},
	} as never;
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender: mock.fn(() => {}) };
	const colours: Array<{ token: string; text: string }> = [];
	const theme = {
		fg: (token: string, text: string) => {
			colours.push({ token, text });
			return text;
		},
		bold: (text: string) => text,
		strikethrough: (text: string) => text,
	};

	const records = [...initial];
	let loadFails = options.loadFails ?? false;
	const widget = new ScheduledWidget(
		() => {
			if (loadFails) throw new Error("EACCES: the store is unreadable");
			// A fresh array each read, like `store.load()` parsing the file.
			return [...records];
		},
		{ now: () => NOW, pollMs: options.pollMs ?? 1_000 },
	);

	const strip = (lines: string[]): string[] =>
		lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+$/, ""));
	const framedRows = (width = 80): string[] => strip(factory?.(tui, theme).render(width) ?? []);
	const rows = (width = 80): string[] => framedRows(width).slice(1, -1).map((line) => line.trimStart());

	return {
		widget,
		uiCtx,
		records,
		tui,
		colours,
		calls,
		setLoadFails(value: boolean) {
			loadFails = value;
		},
		setNow(_ms: number) {
			// NOW is fixed; the poll test uses mock timers, not this.
		},
		framedRows,
		rows,
		get registrations() {
			return calls.filter((call) => call.key === WIDGET_KEY && call.options !== undefined).length;
		},
		get removals() {
			return calls.filter((call) => call.key === WIDGET_KEY && call.options === undefined).length;
		},
		get repaints() {
			return tui.requestRender.mock.callCount();
		},
	};
}

beforeEach(() => {
	// The poll is a fake interval; Date is mocked too so relative text and the
	// poll share one clock.
	mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
});

afterEach(() => {
	mock.timers.reset();
});

describe("registration", () => {
	it("shows nothing until something counts down, so an empty session loses no row", () => {
		const h = harness();
		h.widget.setUICtx(h.uiCtx);
		h.widget.update();
		assert.equal(h.registrations, 0);
		assert.deepEqual(h.rows(), []);
	});

	it("ignores stores with no slot and records that cannot fire", () => {
		const h = harness([record({ id: "paused", status: "paused" }), record({ id: "done", status: "completed" })]);
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.registrations, 0, "a paused or finished schedule wakes nobody");
	});

	it("registers once, then repaints — one registration for a hundred changes", () => {
		const h = harness([record({ id: "standup" })]);
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.registrations, 1);
		assert.equal(h.calls[0]!.key, WIDGET_KEY);
		assert.equal(h.calls[0]!.options?.placement, "aboveEditor");
		// Paint once so the widget knows its TUI, then change the store.
		h.rows();
		h.records.push(record({ id: "other", nextFireAt: NOW + 60_000 }));
		h.widget.update();
		h.widget.update();
		assert.equal(h.registrations, 1, "a second setWidget would stack a second row");
		assert.equal(h.repaints, 2);
	});

	it("the row names the earliest countdown and survives a re-read", () => {
		const h = harness([record({ id: "later", nextFireAt: NOW + 7_200_000 }), record({ id: "soon", nextFireAt: NOW + 720_000 })]);
		h.widget.setUICtx(h.uiCtx);
		assert.deepEqual(h.rows(), ["⏰ soon in 12m"]);
		// A closer schedule arriving between paints changes the next row,
		// without an event: the row reads the file, not a snapshot.
		h.records.push(record({ id: "urgent", nextFireAt: NOW + 60_000 }));
		assert.deepEqual(h.rows(), ["⏰ urgent in 1m"]);
	});

	it("marks a failing record in the alert colour, and a healthy one dim", () => {
		const failing = harness([record({ id: "bad", consecutiveFailures: 2 })]);
		failing.widget.setUICtx(failing.uiCtx);
		assert.deepEqual(failing.rows(), ["⏰ bad in 12m · 2 failing"]);
		assert.equal(failing.colours.at(-2)?.token, "warning", "the row itself, not the rule above it, is the warning");

		const healthy = harness([record({ id: "fine" })]);
		healthy.widget.setUICtx(healthy.uiCtx);
		healthy.rows();
		assert.equal(healthy.colours.at(-2)?.token, "dim");
	});

	it("fits the width it is given, and frames the row with dim rules", () => {
		const h = harness([record({ id: "a-very-long-schedule-name-for-a-test", nextFireAt: NOW + 60_000 })]);
		h.widget.setUICtx(h.uiCtx);
		for (const line of h.framedRows(20)) {
			assert.equal(line.includes("\n"), false, "one element of render() is one terminal row");
			assert.ok(line.length <= 20, `row escapes the width: ${JSON.stringify(line)}`);
		}
		const framed = h.framedRows(80);
		assert.equal(framed.length, 3);
		assert.match(framed[0]!, /^─+$/);
		assert.match(framed[2]!, /^─+$/);
	});
});

describe("teardown", () => {
	it("takes the row back when the last countdown pauses, completes or is deleted", () => {
		const h = harness([record({ id: "only" })]);
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.registrations, 1);
		h.records[0]!.status = "paused";
		h.widget.update();
		assert.equal(h.removals, 1);
		assert.equal(h.widget.isRegistered, false);
		// And no repaint storm against a row that is gone.
		h.widget.update();
		assert.equal(h.removals, 1);
		assert.equal(h.registrations, 1, "still the one registration, removed and not re-added");
	});

	it("re-registers when a new countdown appears after the row was taken back", () => {
		const h = harness([record({ id: "only" })]);
		h.widget.setUICtx(h.uiCtx);
		h.records.length = 0;
		h.widget.update();
		h.records.push(record({ id: "again" }));
		h.widget.update();
		assert.equal(h.registrations, 2);
		assert.deepEqual(h.rows(), ["⏰ again in 12m"]);
	});

	it("dispose takes the row back, stops the poll, and survives being called twice", () => {
		const h = harness([record({ id: "only" })]);
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.widget.isPolling, true);
		h.widget.dispose();
		assert.equal(h.removals, 1);
		assert.equal(h.widget.isPolling, false);
		assert.doesNotThrow(() => h.widget.dispose());
		// After dispose the widget is deaf: an update changes nothing.
		h.widget.update();
		assert.equal(h.removals, 1);
	});

	it("an update before any UI is attached is a no-op, not a crash", () => {
		const h = harness([record({ id: "only" })]);
		assert.doesNotThrow(() => h.widget.update());
		assert.equal(h.calls.length, 0);
	});
});

describe("the poll", () => {
	it("repaints on the interval, catching relative time and outside writes", () => {
		const h = harness([], { pollMs: DEFAULT_POLL_MS });
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.registrations, 0);
		// Another Pi process creates a schedule; no event reaches this session.
		h.records.push(record({ id: "elsewhere" }));
		mock.timers.tick(DEFAULT_POLL_MS);
		assert.equal(h.registrations, 1, "the poll is what notices a write from outside");
	});

	it("the poll handle is unref'd: a schedule must never be why Pi cannot exit", () => {
		const handles: Array<PollHandle & { unrefCalls: number }> = [];
		const widget = new ScheduledWidget(() => [], {
			pollMs: 1_000,
			setIntervalImpl: (fn, ms) => {
				const handle: PollHandle & { unrefCalls: number } = { unrefCalls: 0, unref() {} };
				handle.unref = () => {
					handle.unrefCalls += 1;
				};
				handles.push(handle);
				void fn;
				void ms;
				return handle;
			},
			clearIntervalImpl: () => {},
		});
		widget.setUICtx({ setWidget: () => {} } as never);
		assert.equal(handles.length, 1);
		assert.equal(handles[0]!.unrefCalls, 1);
	});

	it("dispose stops the poll; setting the UI again does not stack a second one", () => {
		const h = harness([record({ id: "only" })], { pollMs: 1_000 });
		h.widget.setUICtx(h.uiCtx);
		h.rows(); // hand the widget its tui
		h.widget.setUICtx(h.uiCtx);
		const baseline = h.repaints; // the re-attach's own update repaints once
		mock.timers.tick(1_000);
		assert.equal(h.repaints - baseline, 1, "exactly one poll ticked the row, not two");
		h.widget.dispose();
		mock.timers.tick(30_000);
		assert.equal(h.repaints, baseline + 1, "a poll that outlives dispose repaints a dead row");
	});

	it("pollMs 0 means no poll at all (tests and headless hosts drive update themselves)", () => {
		const h = harness([record({ id: "only" })], { pollMs: 0 });
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.widget.isPolling, false);
		assert.equal(h.registrations, 1, "the row still shows");
	});
});

describe("a store that fails", () => {
	it("hides the row instead of throwing, and never paints the error", () => {
		const h = harness([record({ id: "only" })]);
		h.widget.setUICtx(h.uiCtx);
		assert.equal(h.registrations, 1);
		h.setLoadFails(true);
		assert.doesNotThrow(() => h.widget.update());
		assert.equal(h.removals, 1, "unreadable bytes take the row away");
	});

	it("a load that throws before the first registration registers nothing", () => {
		const h = harness([], { loadFails: true });
		assert.doesNotThrow(() => h.widget.setUICtx(h.uiCtx));
		assert.equal(h.registrations, 0);
	});

	it("a host that refuses a repaint does not fail the update", () => {
		const h = harness([record({ id: "only" })]);
		h.widget.setUICtx(h.uiCtx);
		h.rows(); // hand the widget our tui
		h.tui.requestRender = mock.fn(() => {
			throw new Error("tui is shutting down");
		});
		h.records.push(record({ id: "second", nextFireAt: NOW + 60_000 }));
		assert.doesNotThrow(() => h.widget.update());
	});
});
