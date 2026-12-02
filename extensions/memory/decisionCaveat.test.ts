import { describe, expect, it } from "vitest";
import { caveatText, decisionCaveat, surfaceCaveat, type CaveatDoc } from "./decisionCaveat.js";

const doc = (path: string, ...lines: string[]): CaveatDoc => ({ path, lines });
// The real D1 pair: the question asks what was decided, and the note that answers it says the
// owner has not judged it yet.
const PLUM = "what did we decide about the plum block colour in the reader panel";
const OPEN_LINE = "- Rodrigo to judge whether the plum block reads clearly (`yours=#332c3d` in reader/src/main.tsx)";

describe("what each caveat mode is allowed to say", () => {
	const open = { kind: "open", path: "knowledge/a.md", line: "still open" } as const;
	const absent = { kind: "no-decision", docs: 2 } as const;
	it("says nothing at all when the setting is off", () => {
		expect(surfaceCaveat(open, "off")).toBeNull();
		expect(surfaceCaveat(absent, "off")).toBeNull();
		expect(surfaceCaveat(null, "report")).toBeNull();
	});
	it("keeps the quieter half in open mode", () => {
		expect(surfaceCaveat(open, "open")).toEqual(open);
		// Measured 2026-12-01 over the logged searches: the absence claim fired 3 times and was wrong
		// twice, because the decision sat in a line that does not repeat the question's words. So the
		// mode that could be turned on never speaks it.
		expect(surfaceCaveat(absent, "open")).toBeNull();
	});
	it("keeps both halves behind report, where only a measurement turns them on", () => {
		expect(surfaceCaveat(open, "report")).toEqual(open);
		expect(surfaceCaveat(absent, "report")).toEqual(absent);
	});
});

describe("the decision caveat on a search answer", () => {
	it("says nothing unless the question asks what was settled", () => {
		const notes = [doc("knowledge/semantic.md", "Hybrid fusion blends BM25 with qmd scores.", "Nothing is decided about it.")];
		expect(decisionCaveat("how does memory search combine BM25 keyword scores with qmd", notes)).toBeNull();
		expect(decisionCaveat("memory bank write limits caps word count character gate", notes)).toBeNull();
	});

	it("names the line that records the matter as open", () => {
		const notes = [doc("knowledge/pi-workstreams-reader-panel.md", "The reader paints each pane.", OPEN_LINE)];
		expect(decisionCaveat(PLUM, notes)).toEqual({
			kind: "open", path: "knowledge/pi-workstreams-reader-panel.md", line: OPEN_LINE.slice(2),
		});
	});

	it("takes the open item from the better-ranked note", () => {
		const notes = [
			doc("knowledge/a.md", "Copy from the popup is deferred; the terminal keeps the selection.", "plum block colour is deferred for now"),
			doc("knowledge/b.md", "plum block colour awaiting a decision"),
		];
		const out = decisionCaveat(PLUM, notes);
		expect(out?.kind).toBe("open");
		expect(out && out.kind === "open" ? out.path : null).toBe("knowledge/a.md");
	});

	it("does not fire on an open item about something else in the same note", () => {
		const notes = [doc("knowledge/a.md", "The estimator restart is parked until the schema settles.", "The reader paints each pane in the plum block style.")];
		expect(decisionCaveat(PLUM, notes)?.kind).not.toBe("open");
	});

	it("stays out of the way when a note really does record the decision", () => {
		const notes = [doc("knowledge/gravel-checkout.md", "We went with Stripe Checkout for the reader panel prototype and decided the plum block is the accent.")];
		expect(decisionCaveat(PLUM, notes)).toBeNull();
	});

	it("says so when the notes describe the thing without deciding it", () => {
		const notes = [
			doc("knowledge/a.md", "The plum block paints the active pane in the reader panel."),
			doc("knowledge/b.md", "Reader panel colour comes from the token file, plum block included."),
		];
		expect(decisionCaveat(PLUM, notes)).toEqual({ kind: "no-decision", docs: 2 });
	});

	it("is not silenced by a decision about something else in the same note", () => {
		const notes = [doc("knowledge/a.md", "We chose SQLite for the job estimator.", "The plum block is painted from a token in the reader panel.")];
		expect(decisionCaveat(PLUM, notes)).toEqual({ kind: "no-decision", docs: 1 });
	});

	it("reads a heading that calls the note the decision record", () => {
		// Measured shape in this bank: the call is recorded as state, not as a verb —
		// "has run `balanced` since 2026-11-29" — so the heading is the only place the note says
		// what it is. Without this the rule retracts a decision that is written down.
		const notes = [doc(
			"knowledge/budgetkite-foundation-decisions.md",
			"# BudgetKite foundation decisions (threading, AI request, recovery, dependency branches)",
			"The reader panel runs one worker per document.",
			"Threading is one queue, drained on the main thread.",
		)];
		expect(decisionCaveat("what did we decide about threading and data access in the reader panel", notes)).toBeNull();
	});
	it("is not silenced by a heading that shares nothing with the question", () => {
		const notes = [doc(
			"knowledge/a.md",
			"# Gravel billing decisions (Stripe, webhook, retry)",
			"The plum block is painted from a token in the reader panel.",
		)];
		expect(decisionCaveat(PLUM, notes)).toEqual({ kind: "no-decision", docs: 1 });
	});

	it("reads an open options question as an open question", () => {
		const notes = [doc("knowledge/budgetkite-foundation-decisions.md", "Still open by choice: the callback-lifetime rule for adapters.", "Option B remains unadopted for the toolchain.")];
		expect(decisionCaveat("which BudgetKite foundation options are still unadopted or open", notes)?.kind).toBe("open");
	});

	it("says the two things a reader can act on, in its own words", () => {
		const open = caveatText({ kind: "open", path: "knowledge/a.md", line: "awaiting a decision on the plum block colour" });
		expect(open).toContain("open rather than decided");
		expect(open).toContain("knowledge/a.md");
		expect(open).toContain("nothing yet");
		const none = caveatText({ kind: "no-decision", docs: 3 });
		expect(none).toContain("none of these 3 notes records a decision");
		expect(none).toContain("instead of choosing the least-bad note");
		expect(caveatText(null)).toBeNull();
	});
});
