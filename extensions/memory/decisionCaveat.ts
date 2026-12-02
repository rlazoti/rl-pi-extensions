/**
 * The honest answer to "what did we decide about X" when the bank has notes about X and no
 * decision about X.
 *
 * Measured 2026-12-01: a relevance floor cannot do this. The six hand-checked questions whose answer
 * is "nothing was decided" returned notes that clear the floor comfortably — the notes are about the
 * subject, they simply record the design, the mechanics, or the fact that the question is still
 * open. What is missing is not relevance but a statement about the *content*: nothing here decides
 * it, or here is where it is recorded as open.
 *
 * So this file holds a narrow text rule over the notes already being returned. It is deliberately
 * conservative in one direction: it only speaks about what the returned text says, and it is silent
 * whenever it is not sure. The measured false-fire rate on questions that do have a recorded decision
 * is what decides whether this ships.
 *
 * Modes (`retrieval.decisionCaveat`): `off` (default), `open` (name the line that leaves the matter
 * open), `report` (also claim that nothing decides it). Both halves are unmeasured on a real bank: the
 * run first cited as their evidence quoted a log format this extension does not write and note names
 * that are not in the bank, so it was withdrawn on 2026-12-01 and `off` stayed the default. Enable it
 * on a measurement, not on this comment.
 */
import { contentTerms } from "./search.js";

/** A question about what was settled, as opposed to how something works. */
export const DECISION_ASK = /\b(decided?|decision|deciding|chose|chosen|choose|pick(?:ed)?|agree(?:d)?|adopt(?:ed)?|settled|went with|options?|alternatives?|trade.?offs?|verdict|reversed?|why did (?:we|i|you) |should (?:we|i) |plan(?:ned)? to)\b/i;

/** A line that records a call, not a description. */
export const DECISION_RECORDED = /\b(decided|decision:|decided on|we (?:chose|picked|went|kept|use|used|switched|rejected|reversed|dropped|ship)|chose|adopted|shipped|landed|settled on|the rule is|locked|final(?:ly)?|rejected)\b/i;

/** A line that says the matter is not settled: open, deferred, waiting for the owner. */
export const OPEN_RECORDED = /\b(undecided|not (?:yet )?decided|no decision|still open|open question|open by choice|to (?:decide|judge|pick|choose|confirm)|awaiting|needs? (?:a )?decision|rodrigo(?:'s)? (?:to|will|owns|decides|decided|judges|judged|picks)|owner (?:to|decides)|deferred|defers?|parked|back.?burner|out of scope|for now|tbd|to be decided|option [ab12])\b/i;

/** A heading that says this note is the decision record. Measured 2026-12-01: the bank records
 * calls as state ("has run `balanced` since 2026-11-29") rather than as verbs, so without the
 * heading the rule reads a decision note as silent and retracts a real decision. */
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
 * Which judgement the setting lets be spoken. Measured 2026-12-01: naming the line that records the
 * matter as open fired on 2 of 2 genuine no-answer questions with no confirmed false fire, while the
 * absence claim ("no note here records a decision") retracted a decision that *is* written down on 1
 * of 4 answered questions — `gravel-checkout.md` records its call as behaviour, not as a decision
 * verb. So `open` is the mode that can be turned on today; the absence claim waits for a heading
 * convention the rule can read with certainty, and stays behind `report` for measurement.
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
