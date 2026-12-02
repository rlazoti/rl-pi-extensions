/** Opt-in selection policy. Lexical recall remains available through memory_search. */
import { contentTerms, type MemoryIndex } from "./search.js";

export interface RetrievalConfig {
	mode: "legacy" | "balanced";
	minScorePerTerm: number;
	minRelativeScore: number;
	topicStickiness: boolean;
	/**
	 * Apply the same relevance floor to `memory_search`'s own answer that injection already
	 * applies. Off by default: the floor was tuned for what gets injected, and a tool answer that
	 * hides a note is a different promise than a widget that hides one.
	 */
	toolFloor: "off" | "report" | "empty-only";
	/**
	 * `open` names the line where a returned note records the matter as still open; `report` also
	 * claims the notes decide nothing when none of them decides. Off by default, and it stays that way:
	 * measured 2026-12-01 over 202 logged searches, 7 are decision-shaped at all, and inside those the
	 * open-line claim spoke once on an adjacent subject while the absence claim was wrong in 2 of its 3
	 * firings. See `decisionCaveat.ts` and the handoff's `evidence/caveat-recheck.md`.
	 */
	decisionCaveat: "off" | "open" | "report";
}
export const DEFAULT_RETRIEVAL: RetrievalConfig = { mode: "legacy", minScorePerTerm: 5, minRelativeScore: 0.25, topicStickiness: true, toolFloor: "off", decisionCaveat: "off" };
export interface ContextHit { path: string; title: string; content: string; score: number }

/** What the floor did to one `memory_search` answer. */
export interface FloorOutcome {
	/** Paths that stand, in rank order. */
	kept: string[];
	dropped: Array<{ path: string; score: number; reason: string }>;
	/** True when nothing stands — the answer is "the bank does not hold this". */
	empty: boolean;
	/** The line added above the results. Null when the floor changed nothing. */
	note: string | null;
}

/**
 * The answer half of the relevance floor.
 *
 * A search that returns five weak notes reads as five notes that answer the question, and the
 * reader — usually an agent — writes the note again or states a decision nobody took. Injection
 * already refuses these (`relevanceReason`); the tool path did not. Rank one is judged too, which
 * is the point: a note that shares words with the question is not an answer to it.
 */
export function floorSearch<T extends { path: string; score: number }>(
	results: T[], query: string, config: RetrievalConfig, mode: "drop" | "empty-only" = "drop",
): FloorOutcome {
	const terms = new Set(contentTerms(query)).size || 1;
	const top = results[0]?.score ?? 0;
	const kept: string[] = [];
	const dropped: FloorOutcome["dropped"] = [];
	for (const r of results) {
		const reason = relevanceReason(r.score, top, terms, config);
		if (reason) dropped.push({ path: r.path, score: r.score, reason });
		else kept.push(r.path);
	}
	if (dropped.length === 0) return { kept, dropped, empty: false, note: null };
	if (mode === "empty-only" && kept.length > 0) {
		// Say nothing unless there is nothing to say: the reader keeps every note, and the floor
		// only speaks up when the whole list failed. Weaker recall than "drop", and it cannot
		// quietly remove the note that was the answer.
		return { kept: results.map((r) => r.path), dropped: [], empty: false, note: null };
	}
	if (kept.length === 0) {
		const floor = Math.round(config.minScorePerTerm * terms);
		return {
			kept, dropped, empty: true,
			note: `Nothing in the bank reaches the relevance floor for "${query}": ${results.length} ${results.length === 1 ? "note" : "notes"} scored under ${floor} for ${terms} content ${terms === 1 ? "word" : "words"}, which means they share words with the question rather than answering it. If the thing was never decided or never written down, that is the answer — say so instead of choosing the least-bad note. Otherwise ask again with a rarer word (a file name, a project, an identifier).`,
		};
	}
	return {
		kept, dropped, empty: false,
		note: `Relevance floor left ${kept.length} of ${results.length}; below it: ${dropped.map((d) => `${d.path} (${Math.round(d.score)})`).join(", ")}.`,
	};
}

export function relevanceReason(score: number, top: number, terms: number, config: RetrievalConfig): string | null {
	if (config.mode === "legacy") return null;
	// Rank one alone is a claim only when the question carried a content word. With none — "okay! so
	// what's next?" — a note can win on an acknowledgement word, and minRelativeScore compares a note
	// with itself, so every floor above still admits it. Content terms are the same set the floor charge
	// uses, and the caller already charged `minScorePerTerm` per term: a zero-term query is charged
	// nothing there, which is exactly why a rank-one-only rule has to catch it here.
	if (score <= 0) return "under per-content-term relevance floor";
	if (terms === 0) return "no content word to match";
	if (score < config.minScorePerTerm * Math.max(1, terms)) return "under per-content-term relevance floor";	if (score < config.minRelativeScore * top) return "under relative relevance floor";
	return null;
}

/** Apply the same category admission/top-three cut as production, then a floor to
 * every slot, including rank one. No backfilling rejected slots with weaker hits.
 * `weight` is handed to the index, so it changes which files win the slots rather than
 * removing any of them from the pool.
 */
export function selectContext(index: MemoryIndex, query: string, limit: number,
	eligibility: { includeKnowledge: boolean; includeHistory: boolean }, config: RetrievalConfig, pathReason: (rel: string) => string | null = () => null,
	weight?: (rel: string) => number) {
	const candidates = index.searchForContext(query, limit, undefined, { ...eligibility, filter: (rel) => !pathReason(rel), weight });
	const terms = new Set(contentTerms(query)).size;
	const top = candidates[0]?.score ?? 0;
	const rejected = new Map<string, string>();
	const hits = candidates.filter((hit) => {
		const reason = relevanceReason(hit.score, top, terms, config);
		if (reason) rejected.set(hit.path, reason);
		return !reason;
	});
	return { hits, rejected };
}

const SWITCH = /^\s*(?:switch(?:ing)?\s+topics?|new\s+(?:topic|question)|unrelated(?:\s+question)?|forget\s+(?:that|it))\s*[:.!,-]?\s*/i;
const REFERENCE = /\b(?:it|its|that|this|those|these|them|same)\b/i;
const ACKNOWLEDGEMENT = /^\s*(?:yes|yeah|ok(?:ay)?|continue|go ahead|do it|try again|proceed|and then)[.!?\s]*$/i;

export class TopicContext {
	private query = "";
	clear(): void { this.query = ""; }
	remember(query: string, hasHits: boolean): void { this.query = hasHits ? query : ""; }
	resolve(prompt: string, index: MemoryIndex, config: RetrievalConfig): { query: string; continuation: boolean } {
		if (config.mode === "legacy" || !config.topicStickiness || !prompt.trim()) return { query: prompt, continuation: false };
		if (SWITCH.test(prompt)) return { query: prompt.replace(SWITCH, ""), continuation: false };
		if (!REFERENCE.test(prompt) && !ACKNOWLEDGEMENT.test(prompt)) return { query: prompt, continuation: false };
		// A new named subject beats a pronoun: "does it work with Postgres?" must
		// not inherit yesterday's UI query. Rare exact title terms are a conservative
		// lexical signal, not a synonym model or proof of the author's intent.
		const asked = new Set(contentTerms(prompt)), previous = new Set(contentTerms(this.query));
		const leading = index.search(prompt, 1)[0];
		const newTitleTerms = leading ? [...new Set(contentTerms(leading.title))].filter((t) => asked.has(t) && !previous.has(t)) : [];
		const namedSubject = newTitleTerms.length >= 2 || newTitleTerms.some((term) =>
			index.search(term, index.documentCount).length <= Math.max(1, Math.floor(index.documentCount * 0.1)));
		return namedSubject ? { query: prompt, continuation: false } : { query: this.query, continuation: true };
	}
}
