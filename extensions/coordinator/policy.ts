import type { ChildRecord, CoordinatorConfig, SendKind } from "./types.js";

export interface SendPolicyInput {
	child: Pick<
		ChildRecord,
		"name" | "level" | "maxRounds" | "roundsUsed" | "autoMessagesUsed" | "seenFindingIds" | "handoffSha256"
	>;
	config: Pick<CoordinatorConfig, "maxAutomaticMessages">;
	kind: SendKind;
	findingId?: string;
	acceptanceItem?: string;
	evidence?: string;
	handoffQuote?: string;
	currentHandoffSha256: string | null;
	handoffText: string | null;
}

export type SendPolicyVerdict =
	| { decision: "auto" }
	| { decision: "confirm"; reason: string }
	| { decision: "refuse"; reason: string };

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function normalizeFindingId(id: string | undefined): string {
	return (id ?? "").trim().toLowerCase();
}

/**
 * Verify that `quote` appears verbatim in `handoffText` (allowing collapsed whitespace
 * so line wraps do not cause false negatives, while requiring at least 8 non-space chars).
 */
export function handoffContainsQuote(handoffText: string | null, quote: string | undefined): boolean {
	if (!handoffText || !quote) return false;
	const normQuote = normalizeWhitespace(quote);
	if (normQuote.length < 8) return false;
	const normHandoff = normalizeWhitespace(handoffText);
	return normHandoff.includes(normQuote);
}

/**
 * Pure bounded-autonomy policy for `child_send`.
 *
 * Enforced rules:
 * - `ask` level always confirms.
 * - `change` always confirms.
 * - Handoff modified after approval stops automatic sends until the user confirms.
 * - `correction`: refused at round limit (`roundsUsed >= maxRounds`); requires
 *   `findingId`, `acceptanceItem`, and `evidence`; repeated `findingId` confirms;
 *   total automatic message cap confirms; otherwise automatic.
 * - `answer`: requires a verbatim quote found in the handoff and total automatic
 *   message cap not reached; otherwise confirms.
 */
export function evaluateSendPolicy(input: SendPolicyInput): SendPolicyVerdict {
	const { child, config, kind } = input;

	if (kind === "correction" && child.roundsUsed >= child.maxRounds) {
		return {
			decision: "refuse",
			reason: `Correction round limit reached for "${child.name}" (${child.roundsUsed}/${child.maxRounds}). Summarize the remaining issue for the user; more rounds can be granted with /coord rounds ${child.name} <n>.`,
		};
	}

	if (child.level === "ask") {
		return {
			decision: "confirm",
			reason: `Child "${child.name}" is in ask-first mode.`,
		};
	}

	if (kind === "change") {
		return {
			decision: "confirm",
			reason: "Scope or design changes always require user confirmation.",
		};
	}

	if (!input.currentHandoffSha256 || input.currentHandoffSha256 !== child.handoffSha256) {
		return {
			decision: "confirm",
			reason: "Handoff file changed or is unreadable since approval; automatic messages pause until the user confirms.",
		};
	}

	if (child.autoMessagesUsed >= config.maxAutomaticMessages) {
		return {
			decision: "confirm",
			reason: `Automatic message limit reached for "${child.name}" (${child.autoMessagesUsed}/${config.maxAutomaticMessages}).`,
		};
	}

	if (kind === "correction") {
		const fid = normalizeFindingId(input.findingId);
		const acceptance = (input.acceptanceItem ?? "").trim();
		const evidence = (input.evidence ?? "").trim();

		if (!fid || !acceptance || !evidence) {
			return {
				decision: "confirm",
				reason: "Automatic correction requires finding_id, acceptance_item, and evidence.",
			};
		}

		const seen = new Set(child.seenFindingIds.map((s) => normalizeFindingId(s)));
		if (seen.has(fid)) {
			return {
				decision: "confirm",
				reason: `Finding "${input.findingId}" was already sent to "${child.name}" in an earlier round; same problem returned.`,
			};
		}

		return { decision: "auto" };
	}

	// kind === "answer"
	if (!handoffContainsQuote(input.handoffText, input.handoffQuote)) {
		return {
			decision: "confirm",
			reason: "Answer quote was missing or not found verbatim in the approved handoff file.",
		};
	}

	return { decision: "auto" };
}
