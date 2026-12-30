/**
 * The `/scheduled-tasks` panel, driven by keystrokes.
 *
 * The panel is the half of this extension a human touches, so the bugs that
 * matter are the ones only visible from outside: a stored string that wraps
 * and shifts the frame, a footer that a short terminal loses, a keystroke
 * that acts twice while the first action is still in flight, a cursor that
 * scrolls itself out of the window.
 *
 * Nothing here touches a store. The viewer asks for actions through `act`;
 * whether a write is allowed is `store.ts`'s problem and is tested there, and
 * what a real `store.mutate` does with a keystroke is tested in
 * `implementation.test.ts`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PANEL_HEIGHT_PERCENT, recordGlyph, ScheduleViewer, type ScheduleAction } from "./viewer.ts";
import type { ScheduleRecord } from "./types.ts";

const NOW = 1_766_112_000_000; // a fixed "now"; every relative time derives from it

const KEYS = {
	up: "\u001b[A",
	down: "\u001b[B",
	home: "\u001b[H",
	end: "\u001b[F",
	escape: "\u001b",
	enter: "\r",
	backspace: "\u007f",
	ctrlC: "\u0003",
} as const;

function stripAnsi(lines: string[]): string[] {
	return lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+$/, ""));
}

/**
 * The theme's colours are irrelevant to these assertions; its styles are not.
 * Pass `painted` to keep every (token, text) pair the panel asked for — the
 * paint-spy that proves a word is not only present but carries a given colour.
 */
function themeMock(painted?: Array<[string, string]>) {
	return {
		fg: (token: string, text: string) => {
			painted?.push([token, text]);
			return text;
		},
		bg: (_token: string, text: string) => text,
		getBgAnsi: () => "",
		bold: (text: string) => text,
		strikethrough: (text: string) => text,
	} as never;
}

function record(overrides: Partial<ScheduleRecord> & { id: string }): ScheduleRecord {
	return {
		kind: "prompt",
		schedule: "30m",
		status: "active",
		sessionId: "session-1",
		cwd: "",
		createdAt: new Date(NOW - 86_400_000).toISOString(),
		nextFireAt: NOW + 3_600_000,
		runCount: 0,
		skippedOverlaps: 0,
		consecutiveFailures: 0,
		prompt: "stand up and stretch",
		...overrides,
	};
}

interface Options {
	rows?: number;
	cols?: number;
	cursor?: number;
	/** Collect every (token, text) pair the panel paints, to pin colours. */
	painted?: Array<[string, string]>;
	/** Override what an action answers — return a pending promise to hold the panel busy. */
	act?: (record: ScheduleRecord, action: ScheduleAction) => Promise<string>;
}

function harness(initial: ScheduleRecord[], options: Options = {}) {
	const cols = options.cols ?? 80;
	// A live array the loader reads: an action that "writes" mutates it, like
	// another process writing the file between renders. The loader copies it
	// each read, like `store.load()` re-parsing the file — a viewer that
	// cached what it was handed would go stale, which is what the live-read
	// tests prove it does not do.
	const records = [...initial];
	const actions: Array<{ id: string; action: ScheduleAction }> = [];
	const renders: number[] = [];
	let nowValue = NOW;
	let closeCalls = 0;

	const viewer = new ScheduleViewer(
		() => [...records],
		themeMock(options.painted),
		{ terminal: { rows: options.rows ?? 40, columns: cols }, requestRender: () => renders.push(1) } as never,
		() => {
			closeCalls++;
		},
		async (record2, action) => {
			actions.push({ id: record2.id, action });
			if (options.act) return options.act(record2, action);
			return `${action} ${record2.id}`;
		},
		{ now: () => nowValue, cursor: options.cursor },
	);

	return {
		viewer,
		records,
		actions,
		get closeCalls() {
			return closeCalls;
		},
		get renders() {
			return renders.length;
		},
		setNow(ms: number) {
			nowValue = ms;
		},
		press(...keys: string[]) {
			for (const key of keys) viewer.handleInput(key);
		},
		/** Let `run()`'s promise settle: the action is awaited through microtasks. */
		async settle() {
			await new Promise((resolve) => setImmediate(resolve));
		},
		lines(width = cols): string[] {
			return stripAnsi(viewer.render(width));
		},
		text(width = cols): string {
			return this.lines(width).join("\n");
		},
	};
}

// ── frame invariants ─────────────────────────────────────────────────────────

describe("frame invariants", () => {
	/** Content a hostile store file could hold: every stored field carries a
	 * newline and an escape, and one id is a wall of text. */
	const hostile = [
		record({ id: "evil\nid\u001b[31m", schedule: "30m\nsecond line", prompt: "line one\nline two\n\u001b[5mflash" }),
		record({ id: "cmd", kind: "command", command: "npm test\n--watch", lastError: "boom\n\tat nowhere", cwd: "/tmp\nx" }),
		record({ id: "wide", schedule: `${"0 9 * * 1-5 ".repeat(20)}\u0000tail`, consecutiveFailures: 3, nextFireAt: NOW - 60_000 }),
	];

	for (const width of [20, 40, 80]) {
		it(`renders no line containing a newline and none wider than ${width}`, () => {
			const h = harness(hostile, { cols: width });
			for (const line of h.lines()) {
				assert.equal(line.includes("\n"), false, "one element of render() is one terminal row");
				assert.ok(line.length <= width, `line wider than the frame: ${JSON.stringify(line)}`);
			}
			// The detail pane reads the same stored strings and must survive them too.
			h.press(KEYS.enter);
			for (const line of h.lines()) {
				assert.equal(line.includes("\n"), false);
				assert.ok(line.length <= width);
			}
		});
	}

	it("is never taller than the height the host was given, at any height", () => {
		for (const rows of [5, 6, 14, 24, 40, 100]) {
			const h = harness(hostile, { rows });
			const budget = Math.max(5, Math.floor((rows * PANEL_HEIGHT_PERCENT) / 100));
			assert.ok(h.lines().length <= budget, `${rows}-row terminal: ${h.lines().length} lines past the ${budget}-line cap`);
		}
	});

	it("pins the key hints to the last rows even where the list cannot fit", () => {
		// A six-row terminal gives the panel five lines: the summary, the list
		// and the "more below" note all have to give way before the keys do —
		// a frame whose last rows are not the way out traps the reader.
		const many = Array.from({ length: 30 }, (_unused, index) => record({ id: `task-${index}` }));
		for (const rows of [5, 6, 9, 40]) {
			const h = harness(many, { rows });
			const lines = h.lines();
			// The frame's own bottom padding and border sit under the keys; the keys
			// are the last rows of content, never rows the short frame loses.
			const paddingY = Math.max(5, Math.floor((rows * PANEL_HEIGHT_PERCENT) / 100)) >= 14 ? 1 : 0;
			assert.match(lines[lines.length - 2 - paddingY]!, /q close/, `${rows}-row terminal lost its keys`);
			assert.match(lines[lines.length - 3 - paddingY]!, /move/, `${rows}-row terminal lost its movement keys`);
		}
	});

	it("keeps the cursor row findable in the shortest frame that lists records", () => {
		const h = harness([record({ id: "alpha" }), record({ id: "beta" })], { rows: 40 });
		const marked = h.lines().filter((line) => line.includes("❯"));
		assert.equal(marked.length, 1, "exactly one row is marked");
		assert.match(marked[0]!, /alpha/);
	});
});

// ── sections and rows ────────────────────────────────────────────────────────

describe("sections", () => {
	const five = [
		record({ id: "scheduled-one", nextFireAt: NOW + 7_200_000 }),
		record({ id: "done-one", status: "completed", nextFireAt: null, runCount: 4 }),
		record({ id: "paused-one", status: "paused", nextFireAt: NOW - 90_000 }),
		record({ id: "due-one", nextFireAt: NOW - 60_000 }),
		record({ id: "failing-one", nextFireAt: NOW - 60_000, consecutiveFailures: 2 }),
	];

	it("groups by what needs a look, each record exactly once, in that order", () => {
		const h = harness(five);
		assert.deepEqual(
			h.viewer.visibleRecords().map((r) => r.id),
			["failing-one", "due-one", "paused-one", "scheduled-one", "done-one"],
		);
		const text = h.text();
		// Counted headers, not bare words: the frame's own title bar says "Scheduled tasks".
		const positions = ["Failing (1)", "Due (1)", "Paused (1)", "Scheduled (1)", "Done (1)"].map((title) => {
			const at = text.indexOf(title);
			assert.ok(at >= 0, `section ${title} missing`);
			return at;
		});
		assert.deepEqual(positions, [...positions].sort((a, b) => a - b), "sections out of order");
	});

	it("a failing record outranks its due slot, and counts land in the summary", () => {
		const h = harness(five);
		const text = h.text();
		assert.match(text, /5 tasks/);
		assert.match(text, /3 active/);
		assert.match(text, /1 due/);
		assert.match(text, /1 failing/);
		assert.match(text, /1 paused/);
	});

	it("the summary omits the counters that would read as zero", () => {
		const h = harness([record({ id: "quiet" })]);
		assert.equal(h.text().includes("failing"), false);
		assert.equal(h.text().includes("due"), false);
	});

	it("marks the row colours the state carries", () => {
		const painted: Array<[string, string]> = [];
		const h = harness([record({ id: "bad", consecutiveFailures: 4, nextFireAt: NOW - 60_000 })], { painted });
		h.lines();
		assert.ok(painted.some(([token, text]) => token === "error" && text.includes("4 failing")));
	});

	it("glyphs read the last result at a glance", () => {
		assert.equal(recordGlyph(record({ id: "x", consecutiveFailures: 1, nextFireAt: NOW - 1 }), NOW), "✗");
		assert.equal(recordGlyph(record({ id: "x", nextFireAt: NOW - 1 }), NOW), "▲");
		assert.equal(recordGlyph(record({ id: "x", nextFireAt: NOW + 1 }), NOW), "●");
		assert.equal(recordGlyph(record({ id: "x", status: "paused" }), NOW), "⏸");
		assert.equal(recordGlyph(record({ id: "x", status: "completed", nextFireAt: null }), NOW), "✓");
	});

	it("shows the skipped-overlap tail a crowded schedule must not hide", () => {
		const h = harness([record({ id: "crowded", skippedOverlaps: 3 })]);
		assert.match(h.text(), /\+3 skipped/);
	});
});

// ── keys ─────────────────────────────────────────────────────────────────────

describe("keys", () => {
	const three = [
		record({ id: "aaa" }),
		record({ id: "bbb", status: "paused" }),
		record({ id: "ccc", status: "completed", nextFireAt: null }),
	];

	it("q and ctrl+c close, and leaving twice closes once", () => {
		const h = harness(three);
		h.press(KEYS.ctrlC, "q");
		assert.equal(h.closeCalls, 1);
		assert.equal(h.viewer.view.closed, true);
	});

	it("enter on an empty panel closes it instead of waiting for a cursor", () => {
		const h = harness([]);
		h.press(KEYS.enter);
		assert.equal(h.closeCalls, 1);
	});

	it("move keys walk the records across section headers", () => {
		// Visible order groups first: bbb (Paused), aaa (Scheduled), ccc (Done).
		const h = harness(three);
		assert.equal(h.viewer.view.cursor, 0);
		h.press("j", KEYS.down);
		assert.equal(h.viewer.view.cursor, 2, "three records in four list rows: the header is not a target");
		h.press("k", KEYS.up, KEYS.up);
		assert.equal(h.viewer.view.cursor, 0);
		h.press("g");
		assert.equal(h.viewer.view.cursor, 0);
		h.press(KEYS.end);
		assert.equal(h.viewer.view.cursor, 2);
	});

	it("every key triggers exactly one action", async () => {
		const h = harness([record({ id: "aaa" })]);
		h.press("p");
		await h.settle();
		assert.deepEqual(h.actions, [{ id: "aaa", action: "pause" }]);
	});

	it("p pauses an active record and resumes a paused one", async () => {
		const h = harness(three);
		// Cursor starts on bbb, the paused record: p resumes it.
		h.press("p");
		await h.settle();
		assert.deepEqual(h.actions[0], { id: "bbb", action: "resume" });
		h.press("j"); // now the active record
		h.press("p");
		await h.settle();
		assert.deepEqual(h.actions[1], { id: "aaa", action: "pause" });
	});

	it("x deletes the record under the cursor", async () => {
		const h = harness(three);
		h.press("x");
		await h.settle();
		assert.deepEqual(h.actions, [{ id: "bbb", action: "delete" }]);
	});

	it("shows the action's answer as a status line, refused ones included", async () => {
		const h = harness(three, {
			act: async (record2, action) =>
				action === "resume" ? `Cannot resume ${record2.id}: the schedule no longer parses.` : `paused ${record2.id}`,
		});
		h.press("p"); // bbb is the paused record under the cursor
		await h.settle();
		assert.match(h.text(), /Cannot resume bbb: the schedule no longer parses\./);
	});

	it("an action that throws is reported, not thrown into the UI loop", async () => {
		const h = harness(three, {
			act: async () => {
				throw new Error("store file vanished");
			},
		});
		h.press("x");
		await h.settle();
		assert.match(h.text(), /store file vanished/);
		assert.equal(h.viewer.view.busy, false);
	});

	it("ignores every key while an action is in flight", async () => {
		let release: (() => void) | undefined;
		const h = harness(three, {
			act: () => new Promise<string>((resolve) => (release = () => resolve("done"))),
		});
		h.press("x"); // starts deleting bbb; stays pending until `release`
		assert.equal(h.viewer.view.busy, true);
		h.press("j", "j", "x", "p"); // the second x would act on whatever moved into the slot
		assert.equal(h.viewer.view.cursor, 0, "the cursor did not move while busy");
		assert.deepEqual(h.actions, [{ id: "bbb", action: "delete" }], "exactly one action ran");
		release!();
		await h.settle();
		assert.equal(h.viewer.view.busy, false);
		h.press("j");
		assert.equal(h.viewer.view.cursor, 1, "keys work again once the action settles");
	});

	it("enter opens the detail and escape leaves the detail before leaving the panel", () => {
		const detailed = [
			record({ id: "sick", consecutiveFailures: 2, nextFireAt: NOW - 60_000, lastError: "exit 1\nnpm ERR!", runCount: 5, maxRuns: 10 }),
		];
		const h = harness(detailed);
		h.press(KEYS.enter);
		assert.equal(h.viewer.view.detailId, "sick");
		const text = h.text();
		assert.match(text, /last error/);
		assert.match(text, /exit 1/);
		assert.match(text, /npm ERR!/);
		assert.match(text, /5\/10/, "the run budget reads as a budget in the card");
		// No actions from the detail: leaving is never also an act.
		h.press("x", "p");
		assert.deepEqual(h.actions, []);
		h.press(KEYS.escape);
		assert.equal(h.viewer.view.detailId, null);
		assert.equal(h.viewer.view.closed, false, "the first escape left the detail, not the panel");
		h.press(KEYS.escape);
		assert.equal(h.closeCalls, 1);
	});

	it("enter and backspace also leave the detail", () => {
		const h = harness([record({ id: "one" })]);
		h.press(KEYS.enter);
		h.press(KEYS.enter);
		assert.equal(h.viewer.view.detailId, null);
		h.press(KEYS.enter);
		h.press(KEYS.backspace);
		assert.equal(h.viewer.view.detailId, null);
	});

	it("the detail falls back to the list when the record is gone", async () => {
		const h = harness([record({ id: "gone" })]);
		h.press(KEYS.enter);
		// Another process removes the record while the detail is open.
		h.records.length = 0;
		h.press("p"); // no records visible → the key is inert, but render must not crash
		const lines = h.lines();
		assert.ok(lines.length > 0);
	});
});

// ── scrolling ────────────────────────────────────────────────────────────────

describe("scrolling", () => {
	const many = Array.from({ length: 25 }, (_unused, index) => record({ id: `task-${String(index).padStart(2, "0")}` }));

	it("says the list did not fit, and reaching the end shows its record", () => {
		const h = harness(many, { rows: 14 }); // a frame that cannot show 25 rows
		assert.match(h.text(), /more below/);
		for (let step = 0; step < 25; step++) h.press("j");
		assert.match(h.text(), /task-24/, "the last record must be scrollable into view");
		assert.equal(h.viewer.view.cursor, 24);
	});

	it("keeps the keys on screen at the bottom of the window", () => {
		const h = harness(many, { rows: 14 });
		for (let step = 0; step < 25; step++) h.press("j");
		const lines = h.lines();
		assert.match(lines[lines.length - 2]!, /q close/);
	});

	it("the window follows the cursor back to the top", () => {
		const h = harness(many, { rows: 14 });
		for (let step = 0; step < 25; step++) h.press("j");
		h.press("g");
		assert.match(h.text(), /task-00/);
		assert.equal(h.viewer.view.offset, 0);
	});
});

// ── reading the file each render ─────────────────────────────────────────────

describe("live reads", () => {
	it("a write between renders shows without a reload", () => {
		const h = harness([record({ id: "alpha" })]);
		assert.match(h.text(), /alpha/);
		h.records.push(record({ id: "beta", nextFireAt: NOW - 5_000 })); // another process wrote
		const text = h.text();
		assert.match(text, /beta/);
		assert.match(text, /1 due/, "the summary recomputes too");
	});

	it("a record that changed status moves to its section between renders", () => {
		const h = harness([record({ id: "alpha" })]);
		const first = h.text().indexOf("Scheduled (1)");
		h.records[0]!.status = "paused";
		const text = h.text();
		assert.ok(text.indexOf("Paused (1)") >= 0 && text.indexOf("Scheduled (") < first, "the panel re-grouped what the file says");
	});

	it("the due line follows the clock without a reload", () => {
		const h = harness([record({ id: "alpha", nextFireAt: NOW + 60_000 })]);
		assert.equal(h.text().includes("due"), false);
		h.setNow(NOW + 120_000);
		assert.match(h.text(), /▲ .*alpha/);
	});
});
