/**
 * Priority visibility in the widget rows: a `▲` painted with the `error` role
 * before the status icon on high rows, a dim title on low pending rows, and
 * nothing at all on medium rows. The marker has no reserved column — the shift
 * of the high row is the signal — so every test here asserts the exact rendered
 * row, which is what makes a stray column fail.
 *
 * Roles are read through a paint spy that returns the text unchanged, so one
 * pass proves both "which role" and "what text". render.test.ts keeps owning
 * the general widget rules; this file owns the priority rule.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import { SPINNER_FRAMES, widgetLines, type LineRole, type Paint } from "./render.ts";
import type { Task, TaskPriority, TaskStatus } from "./types.ts";

const MARKER = "▲";
const ALL_STATUSES: TaskStatus[] = ["pending", "in_progress", "completed", "blocked", "failed", "cancelled"];
const ALL_PRIORITIES: TaskPriority[] = ["high", "medium", "low"];

function task(overrides: Partial<Task> & { id: string }): Task {
	return {
		content: `Task ${overrides.id}`,
		status: "pending",
		priority: "medium",
		metadata: {},
		blocks: [],
		blockedBy: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

/** A `Paint` that records every (role, text) pair and hands back the bare text. */
function paintSpy(): { paint: Paint; calls: Array<{ role: LineRole; text: string }> } {
	const calls: Array<{ role: LineRole; text: string }> = [];
	return { calls, paint: (role, text) => (calls.push({ role, text }), text) };
}

/** The roles a given text was painted with on the rendered rows. */
function rolesFor(calls: Array<{ role: LineRole; text: string }>, text: string): LineRole[] {
	return calls.filter((call) => call.text === text).map((call) => call.role);
}

const activeOptions = {
	activeIds: new Set(["t1"]),
	startedAt: new Map([["t1", 1_000]]),
	now: 43_000,
	frame: 0,
};

describe("the high marker", () => {
	it("sits between the tree prefix and the status icon on a pending row", () => {
		const lines = widgetLines([task({ id: "t1", priority: "high" })], { width: 80 });
		assert.equal(lines[1], `└─ ${MARKER} ◻ Task t1`);
	});

	it("is painted with the error role", () => {
		const spy = paintSpy();
		widgetLines([task({ id: "t1", priority: "high" })], { width: 80, paint: spy.paint });
		assert.deepEqual(spy.calls.filter((call) => call.text === MARKER), [{ role: "error", text: MARKER }]);
	});

	it("appears on the active-spinner row too", () => {
		const lines = widgetLines([task({ id: "t1", priority: "high", status: "in_progress" })], {
			width: 80,
			...activeOptions,
		});
		assert.equal(lines[1], `└─ ${MARKER} ${SPINNER_FRAMES[0]} Task t1 (42s)`);
	});

	it("lands after the full tree prefix on a subtask row", () => {
		const lines = widgetLines(
			[task({ id: "t1" }), task({ id: "t2", parentId: "t1", priority: "high" })],
			{ width: 80 },
		);
		assert.equal(lines[2], `   └─ ${MARKER} ◻ Task t2`, "the marker goes beside the icon, not over the tree");
	});

	it("marks every high row and no medium or low row, in every status", () => {
		for (const status of ALL_STATUSES) {
			for (const priority of ALL_PRIORITIES) {
				const lines = widgetLines([task({ id: "t1", status, priority })], { width: 80 });
				const row = lines[1]!;
				const marks = row.split(MARKER).length - 1;
				assert.equal(marks, priority === "high" ? 1 : 0, `${priority}/${status} row: ${row}`);
			}
		}
	});

	it("is inherited by the contracted attention density", () => {
		const lines = widgetLines([task({ id: "t1", status: "in_progress", priority: "high" })],
			{ width: 80, density: "attention" });
		assert.equal(lines[1], `└─ ${MARKER} ◼ Task t1`);
	});

	it("never appears in minimal density, which has no task rows", () => {
		const running = task({ id: "t1", status: "in_progress", priority: "high" });
		const active = widgetLines([running], { width: 80, density: "minimal", ...activeOptions });
		const idle = widgetLines([task({ id: "t1", priority: "high" })], { width: 80, density: "minimal" });
		for (const lines of [active, idle]) {
			assert.ok(!lines.some((line) => line.includes(MARKER)), lines.join("\n"));
		}
	});
});

describe("the low-priority title", () => {
	it("dims a pending title through the row's Paint", () => {
		const spy = paintSpy();
		widgetLines([task({ id: "t1", priority: "low" })], { width: 80, paint: spy.paint });
		assert.deepEqual(rolesFor(spy.calls, "Task t1"), ["dim"]);
	});

	it("shows no marker on a low row", () => {
		const spy = paintSpy();
		widgetLines([task({ id: "t1", priority: "low" })], { width: 80, paint: spy.paint });
		assert.equal(spy.calls.filter((call) => call.text === MARKER).length, 0);
	});

	it("keeps the status paint when the status already paints the title", () => {
		const expected: Array<[TaskStatus, LineRole]> = [
			["completed", "strike"],
			["in_progress", "bold"],
			["blocked", "muted"],
			["failed", "error"],
			["cancelled", "dim"],
		];
		for (const [status, role] of expected) {
			const spy = paintSpy();
			widgetLines([task({ id: "t1", status, priority: "low" })], { width: 80, paint: spy.paint });
			assert.deepEqual(rolesFor(spy.calls, "Task t1"), [role], `${status} keeps its own title paint`);
		}
	});

	it("never dims the active-spinner title", () => {
		const spy = paintSpy();
		widgetLines([task({ id: "t1", status: "in_progress", priority: "low" })], {
			width: 80,
			paint: spy.paint,
			...activeOptions,
		});
		assert.deepEqual(rolesFor(spy.calls, "Task t1"), ["accent"]);
	});

	it("dims a low pending row that also carries a blocker hint", () => {
		const spy = paintSpy();
		const tasks = [task({ id: "t1", status: "in_progress" }),
			task({ id: "t2", priority: "low", blockedBy: ["t1"] })];
		widgetLines(tasks, { width: 80, paint: spy.paint });
		assert.deepEqual(rolesFor(spy.calls, "Task t2"), ["dim"]);
		assert.ok(rolesFor(spy.calls, "Task t1").includes("bold"), "the blocker row keeps its own paint");
	});
});

describe("medium rows pay nothing", () => {
	it("renders byte-identical rows in every status", () => {
		const glyphs: Record<TaskStatus, string> = {
			pending: "◻", in_progress: "◼", completed: "✔", blocked: "⏸", failed: "✗", cancelled: "⊘",
		};
		for (const status of ALL_STATUSES) {
			const lines = widgetLines([task({ id: "t1", status })], { width: 80 });
			assert.equal(lines[1], `└─ ${glyphs[status]} Task t1`);
		}
	});

	it("renders a byte-identical active row", () => {
		const lines = widgetLines([task({ id: "t1", status: "in_progress" })], { width: 80, ...activeOptions });
		assert.equal(lines[1], `└─ ${SPINNER_FRAMES[0]} Task t1 (42s)`);
	});
});

describe("the frame still holds around markers", () => {
	it("fits a long high title in a narrow frame without wrapping", () => {
		const long = "Ship the painted priority marker across every density and terminal host in the repo";
		const lines = widgetLines([task({ id: "t1", priority: "high", content: long })], { width: 40 });
		assert.equal(lines[1]!.startsWith(`└─ ${MARKER} ◻ `), true, "the marker survives the clip");
		for (const line of lines) {
			assert.ok(!line.includes("\n"), `a row is one terminal row: ${line}`);
			assert.ok(visibleWidth(line) <= 40, `row exceeds the frame: ${line}`);
		}
	});

	it("keeps every row short enough and newline-free across priorities and statuses", () => {
		for (const status of ALL_STATUSES) {
			for (const priority of ALL_PRIORITIES) {
				const lines = widgetLines([task({ id: "t1", status, priority })], { width: 40 });
				for (const line of lines) {
					assert.ok(!line.includes("\n"));
					assert.ok(visibleWidth(line) <= 40, `${priority}/${status}: ${line}`);
				}
			}
		}
	});
});
