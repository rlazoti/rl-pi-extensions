/**
 * The honest answer to "what did we decide about X" when the bank has notes about X and no
 * decision about X.
 *
 * What a relevance floor cannot do: a question about what was decided returns notes about the subject
 * that clear any relevance floor comfortably, because they *are* about the subject — they simply record
 * the design, the mechanics, or the fact that the question is still open. What is missing is not
 * relevance but a statement about the *content*: nothing here decides it, or here is it recorded open.
 * Verified 2026-12-01 against the live bank: `knowledge/memory-retrieval-policy.md` records the retrieval
 * mode as state ("has run `retrieval.mode: 'balanced'` since 2026-…"), which no amount of scoring reads
 * as a decision.
 *
 * So this file holds a narrow text rule over the notes already being returned. It is deliberately
 * conservative in one direction: it only speaks about what the returned text says, and it is silent
 * whenever it is not sure. That conservatism has a cost the measurement shows: the same `about()` gate
 * that keeps the rule quiet also hides the terse decision lines it should be finding, so it under-reports
 * decisions rather than over-claiming them.
 *
 * Modes (`retrieval.decisionCaveat`): `off` (default), `open` (name the line that leaves the matter
 * open), `report` (also claim that nothing decides it). The run first cited as their evidence quoted a log
 * format this extension does not write and note names that are not in the bank, so it was withdrawn on
 * 2026-12-01; the re-measurement over the real log and the real bank is in the handoff's
 * `evidence/caveat-recheck.md`, and its score is why `off` is still the default. Enable a half on a
 * measurement you can regenerate, not on this comment.
 */
import { contentTerms } from "./search.js";

/** A question about what was settled, as opposed to how something works. */
export const DECISION_ASK = /\b(decided?|decision|deciding|chose|chosen|choose|pick(?:ed)?|agree(?:d)?|adopt(?:ed)?|settled|went with|options?|alternatives?|trade.?offs?|verdict|reversed?|why did (?:we|i|you) |should (?:we|i) |plan(?:ned)? to)\b/i;

/** A line that records a call, not a description. */
export const DECISION_RECORDED = /\b(decided|decision:|decided on|we (?:chose|picked|went|kept|use|used|switched|rejected|reversed|dropped|ship)|chose|adopted|shipped|landed|settled on|the rule is|locked|final(?:ly)?|rejected)\b/i;

/** A line that says the matter is not settled: open, deferred, waiting for the owner. */
export const OPEN_RECORDED = /\b(undecided|not (?:yet )?decided|no decision|still open|open question|open by choice|to (?:decide|judge|pick|choose|confirm)|awaiting|needs? (?:a )?decision|rodrigo(?:'s)? (?:to|will|owns|decides|decided|judges|judged|picks)|owner (?:to|decides)|deferred|defers?|parked|back.?burner|out of scope|for now|tbd|to be decided|option [ab12])\b/i;

/** A heading that says this note is the decision record. Without it the rule reads a note that records
 * its calls as state rather than as verbs — `memory-retrieval-policy.md` above — as silent, and retracts
 * a real decision. Design reading, not a measured rate: see the file header for what was measured. */
export const DECISION_TITLE = /\b(decisions?|decided|choices?|conclusions?|verdict|rulings?|policy)\b/i;

export interface CaveatDoc { path: string; lines: string[] }
export type Caveat =
	| { kind: "open"; path: string; line: string }
	| { kind: "no-decision"; docs: number }
	| null;

const MIN_SHARED_TERMS = 2;

function shares(queryTerms: Set<string>, text: string, min: number): boolean {
	const inLine = new Set(contentTerms(text));
	let shared = 0;
	for (const t of queryTerms) if (inLine.has(t) && ++shared >= min) return true;
	return false;
}

/**
 * Does this line talk about what the question asks? One shared word is a coincidence in a bank
 * where "memory" and "search" are everywhere; two is the level the pilot measured as holding.
 */
function about(queryTerms: Set<string>, text: string): boolean {
	return shares(queryTerms, text, MIN_SHARED_TERMS);
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * One judgement per search. Rank order matters: an open item in the top note is a better answer than
 * one in the fifth, and the first decision-bearing line silences the caveat entirely.
 */
export function decisionCaveat(query: string, docs: CaveatDoc[]): Caveat {
	if (!DECISION_ASK.test(query)) return null;
	const qt = new Set(contentTerms(query));
	if (qt.size === 0) return null;
	let decides = false;
	for (const doc of docs) {
		const heading = doc.lines.find((l) => /^#\s/.test(l)) ?? "";
		// One shared word is enough for a heading: it is short, and it is the note's own claim
		// about what it holds.
		if (heading && shares(qt, heading, 1) && DECISION_TITLE.test(heading)) decides = true;
		for (const raw of doc.lines) {
			const line = raw.trim();
			if (!line || !about(qt, line)) continue;
			if (OPEN_RECORDED.test(line)) return { kind: "open", path: doc.path, line: clip(line.replace(/^[-*]\s*/, ""), 200) };
			if (DECISION_RECORDED.test(line)) decides = true;
		}
	}
	return decides ? null : { kind: "no-decision", docs: docs.length };
}

/** The sentence appended under the results. Null means the rule had nothing to say. */
export type CaveatMode = "off" | "open" | "report";

/**
 * Which judgement the setting lets be spoken. Measured 2026-12-01 over the 202 logged searches that have
 * a recorded result list: only 7 (3%) are decision-shaped at all, so that is the ceiling on this feature.
 * Within those 7, `open` spoke once and the line it quoted was an adjacent open item in a `history/daily/`
 * archive rather than the asked subject (0 clean wins, 0 wrong "nothing yet"), and the absence claim spoke
 * three times and was **false twice** — the returned notes did record their calls, in terse lines that do
 * not repeat the question's words, which `about()` needs to see them. So neither half earns turning on, and
 * `off` is the default the bank ships with; `report` remains the mode for measuring the absence claim, not
 * for answering. Evidence and the regeneration command:
 * `~/.pi/handoffs/2026-12-01-rl-pi-extensions-memory-kind-search/evidence/caveat-recheck.md`.
 */
export function surfaceCaveat(caveat: Caveat, mode: CaveatMode): Caveat {
	if (mode === "off" || !caveat) return null;
	if (mode === "open" && caveat.kind === "no-decision") return null;
	return caveat;
}

export function caveatText(caveat: Caveat): string | null {
	if (!caveat) return null;
	return caveat.kind === "open"
		? `Note: one of these records the matter as open rather than decided — ${caveat.path}: "${caveat.line}". If you were asking what was decided, that is the answer: nothing yet.`
		: `Note: none of these ${caveat.docs} ${caveat.docs === 1 ? "note" : "notes"} records a decision about what you asked — they describe the thing itself. If nothing was decided, say that instead of choosing the least-bad note.`;
}
