import { describe, expect, it } from "vitest";
import { DEFAULT_RETRIEVAL, floorSearch, relevanceReason, TopicContext } from "./retrieval.js";
import { changeSetting, defaultSettings, parseSettings } from "./settings.js";
import type { MemoryIndex } from "./search.js";
const balanced = { ...DEFAULT_RETRIEVAL, mode: "balanced" as const };

describe("explicit relevance policy", () => {
	it("floors rank one too, with a positive-score requirement and inclusive boundaries", () => {
		expect(relevanceReason(0, 0, 0, balanced)).toContain("per-content-term");
		expect(relevanceReason(9, 9, 2, balanced)).toContain("per-content-term");
		expect(relevanceReason(10, 10, 2, balanced)).toBeNull();
		expect(relevanceReason(24, 100, 1, balanced)).toContain("relative");
		expect(relevanceReason(25, 100, 1, balanced)).toBeNull();
		expect(relevanceReason(0, 100, 20, DEFAULT_RETRIEVAL)).toBeNull();
		// A prompt with no content word ("okay! so what's next?") has nothing a note can be about.
		// Measured live 2026-12-03: the acknowledgement words alone pulled an Emacs key-chord note into
		// a session about memory, and the relative floor could not drop it — with one slot, a note is
		// 100 % of the top score. Legacy keeps its old behaviour: no floor speaks in that mode.
		expect(relevanceReason(74, 74, 0, balanced)).toContain("no content word");
		expect(relevanceReason(74, 74, 0, DEFAULT_RETRIEVAL)).toBeNull();
	});
	it("inherits a referential query, not an arbitrary short query, and clears it", () => {
		const index = { search: () => [], documentCount: 20 } as unknown as MemoryIndex;
		const topic = new TopicContext(); topic.remember("orchid callback naming", true);
		expect(topic.resolve("What are its goods, bads and possible improvements?", index, balanced)).toEqual({ query: "orchid callback naming", continuation: true });
		expect(topic.resolve("Postgres", index, balanced).query).toBe("Postgres");
		expect(topic.resolve("Switch topics: 2 + 2?", index, balanced)).toEqual({ query: "2 + 2?", continuation: false });
		topic.clear(); expect(topic.resolve("Do it.", index, balanced).query).toBe("");
	});
	it("keeps experimental settings off by default and validates every numeric boundary", () => {
		expect(defaultSettings().retrieval.mode).toBe("legacy");
		expect(parseSettings({ retrieval: { mode: "unknown", minScorePerTerm: -1, minRelativeScore: Infinity, topicStickiness: "false" } })).toEqual(defaultSettings());
		expect(changeSetting(defaultSettings(), "retrieval.mode", "balanced").retrieval.mode).toBe("balanced");
		expect(changeSetting(defaultSettings(), "retrieval.topicStickiness", "false").retrieval.topicStickiness).toBe(false);
		for (const [key, value] of [["retrieval.minScorePerTerm", "-1"], ["retrieval.minRelativeScore", "1.1"], ["retrieval.topicStickiness", "off"], ["retrieval.toolFloor", "on"], ["unknown", "1"]]) {
			expect(() => changeSetting(defaultSettings(), key, value)).toThrow();
		}
	});
});

describe("the relevance floor applied to memory_search's own answer", () => {
	const hit = (path: string, score: number) => ({ path, score });
	// "postgres release checklist" — three content words, so the per-term floor is 15.
	const q = "postgres release checklist";

	it("says nothing at all when the floor would change nothing", () => {
		const out = floorSearch([hit("knowledge/a.md", 90), hit("knowledge/b.md", 60)], q, balanced);
		expect(out).toEqual({ kept: ["knowledge/a.md", "knowledge/b.md"], dropped: [], empty: false, note: null });
	});
	it("names what it left out, with the score it left it at", () => {
		const out = floorSearch([hit("knowledge/a.md", 90), hit("knowledge/b.md", 15), hit("knowledge/c.md", 3)], q, balanced);
		expect(out.kept).toEqual(["knowledge/a.md"]);
		expect(out.empty).toBe(false);
		expect(out.note).toContain("left 1 of 3");
		expect(out.note).toContain("knowledge/b.md (15)");
		expect(out.note).toContain("knowledge/c.md (3)");
	});
	it("answers that the bank does not hold it when everything is below the floor", () => {
		const out = floorSearch([hit("knowledge/a.md", 8), hit("knowledge/b.md", 4)], q, balanced);
		expect(out.empty).toBe(true);
		expect(out.kept).toEqual([]);
		// The three things a reader needs: that this is a real absence and not a bug, that
		// "never decided" is a permitted answer, and how to ask so a real note can surface.
		expect(out.note).toContain("relevance floor");
		expect(out.note).toContain("under 15 for 3 content words");
		expect(out.note).toContain("say so instead of choosing the least-bad note");
		expect(out.note).toContain("rarer word");
	});
	it("judges rank one with the rest — a lone weak note is not an answer", () => {
		const out = floorSearch([hit("knowledge/a.md", 14)], q, balanced);
		expect(out.empty).toBe(true);
		expect(out.dropped[0]?.reason).toContain("per-content-term");
	});
	it("leaves every note alone while the policy is legacy", () => {
		const out = floorSearch([hit("knowledge/a.md", 0), hit("knowledge/b.md", 1)], q, DEFAULT_RETRIEVAL);
		expect(out).toEqual({ kept: ["knowledge/a.md", "knowledge/b.md"], dropped: [], empty: false, note: null });
	});
	it("floors by content words, so a stopword-heavy question is not charged for its grammar", () => {
		// "what did we decide about it" reduces to `decide` (plus `we`/`it` handled as stop
		// words): one content word, floor 5, and a score of 6 stands.
		const out = floorSearch([hit("knowledge/a.md", 6)], "what did we decide about it", balanced);
		expect(out.kept).toEqual(["knowledge/a.md"]);
		const many = floorSearch([hit("knowledge/a.md", 6)], "postgres release checklist migration tls verify", balanced);
		expect(many.empty).toBe(true);
	});
	it("empty-only leaves the list whole and speaks only when every note failed", () => {
		const mixed = floorSearch([hit("knowledge/a.md", 90), hit("knowledge/b.md", 3)], q, balanced, "empty-only");
		expect(mixed).toEqual({ kept: ["knowledge/a.md", "knowledge/b.md"], dropped: [], empty: false, note: null });
		const allWeak = floorSearch([hit("knowledge/a.md", 8), hit("knowledge/b.md", 4)], q, balanced, "empty-only");
		expect(allWeak.empty).toBe(true);
		expect(allWeak.note).toContain("relevance floor");
	});
	it("is off until asked, and only accepts the two documented values", () => {
		expect(defaultSettings().retrieval.toolFloor).toBe("off");
		expect(changeSetting(defaultSettings(), "retrieval.toolFloor", "report").retrieval.toolFloor).toBe("report");
		expect(changeSetting(defaultSettings(), "retrieval.toolFloor", "empty-only").retrieval.toolFloor).toBe("empty-only");
		expect(parseSettings({ retrieval: { toolFloor: "on" } }).retrieval.toolFloor).toBe("off");
		for (const value of ["on", "always", "0", "true"]) {
			expect(() => changeSetting(defaultSettings(), "retrieval.toolFloor", value)).toThrow();
		}
	});
	it("offers the decision caveat in three modes and no more", () => {
		expect(defaultSettings().retrieval.decisionCaveat).toBe("off");
		expect(changeSetting(defaultSettings(), "retrieval.decisionCaveat", "open").retrieval.decisionCaveat).toBe("open");
		expect(changeSetting(defaultSettings(), "retrieval.decisionCaveat", "report").retrieval.decisionCaveat).toBe("report");
		expect(parseSettings({ retrieval: { decisionCaveat: "sometimes" } }).retrieval.decisionCaveat).toBe("off");
		for (const value of ["on", "true", "no-decision"]) {
			expect(() => changeSetting(defaultSettings(), "retrieval.decisionCaveat", value)).toThrow();
		}
	});
});
