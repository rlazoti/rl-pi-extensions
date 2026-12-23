import assert from "node:assert/strict";
import test from "node:test";
import { evaluateSendPolicy, handoffContainsQuote } from "./policy.ts";

const HANDOFF = "# Handoff: w1\n\n## Acceptance\n1. Create a.txt with hello a and pass npm test.\n2. Keep changes local only.\n";
const SHA = "a".repeat(64);

function baseChild(overrides: Partial<Parameters<typeof evaluateSendPolicy>[0]["child"]> = {}) {
	return {
		name: "w1",
		level: "bounded" as const,
		maxRounds: 3,
		roundsUsed: 0,
		autoMessagesUsed: 0,
		seenFindingIds: [] as string[],
		handoffSha256: SHA,
		...overrides,
	};
}

test("bounded correction with finding_id, acceptance_item, and evidence is automatic within limits", () => {
	const res = evaluateSendPolicy({
		child: baseChild(),
		config: { maxAutomaticMessages: 10 },
		kind: "correction",
		findingId: "F1",
		acceptanceItem: "A1: pass npm test",
		evidence: "npm test failed with 1 error",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.deepEqual(res, { decision: "auto" });
});

test("correction at or above round limit is refused (even in ask mode)", () => {
	for (const level of ["bounded", "ask"] as const) {
		const res = evaluateSendPolicy({
			child: baseChild({ level, roundsUsed: 3, maxRounds: 3 }),
			config: { maxAutomaticMessages: 10 },
			kind: "correction",
			findingId: "F4",
			acceptanceItem: "A1",
			evidence: "cmd output",
			currentHandoffSha256: SHA,
			handoffText: HANDOFF,
		});
		assert.equal(res.decision, "refuse");
		assert.match(res.reason, /Correction round limit reached/);
		assert.match(res.reason, /\/coord rounds w1/);
	}
});

test("ask-first child requires confirmation for correction and answer", () => {
	const corr = evaluateSendPolicy({
		child: baseChild({ level: "ask" }),
		config: { maxAutomaticMessages: 10 },
		kind: "correction",
		findingId: "F1",
		acceptanceItem: "A1",
		evidence: "repro",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.equal(corr.decision, "confirm");

	const ans = evaluateSendPolicy({
		child: baseChild({ level: "ask" }),
		config: { maxAutomaticMessages: 10 },
		kind: "answer",
		handoffQuote: "Keep changes local only.",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.equal(ans.decision, "confirm");
});

test("change always requires confirmation even for bounded children", () => {
	const res = evaluateSendPolicy({
		child: baseChild(),
		config: { maxAutomaticMessages: 10 },
		kind: "change",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.equal(res.decision, "confirm");
	assert.match(res.reason, /Scope or design changes/);
});

test("modified handoff pauses automatic messages until confirmed", () => {
	const res = evaluateSendPolicy({
		child: baseChild(),
		config: { maxAutomaticMessages: 10 },
		kind: "correction",
		findingId: "F1",
		acceptanceItem: "A1",
		evidence: "repro",
		currentHandoffSha256: "b".repeat(64),
		handoffText: HANDOFF,
	});
	assert.equal(res.decision, "confirm");
	assert.match(res.reason, /Handoff file changed/);
});

test("correction missing finding_id, acceptance_item, or evidence requires confirmation", () => {
	const base = {
		child: baseChild(),
		config: { maxAutomaticMessages: 10 },
		kind: "correction" as const,
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	};
	assert.equal(evaluateSendPolicy({ ...base, acceptanceItem: "A1", evidence: "out" }).decision, "confirm");
	assert.equal(evaluateSendPolicy({ ...base, findingId: "F1", evidence: "out" }).decision, "confirm");
	assert.equal(evaluateSendPolicy({ ...base, findingId: "F1", acceptanceItem: "A1" }).decision, "confirm");
});

test("repeated finding_id (case-insensitive) requires confirmation", () => {
	const res = evaluateSendPolicy({
		child: baseChild({ seenFindingIds: ["F1"] }),
		config: { maxAutomaticMessages: 10 },
		kind: "correction",
		findingId: " f1 ",
		acceptanceItem: "A1",
		evidence: "repro again",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.equal(res.decision, "confirm");
	assert.match(res.reason, /already sent/);
});

test("bounded answer is automatic only when handoff_quote matches handoff text verbatim", () => {
	assert.equal(handoffContainsQuote(HANDOFF, "Create a.txt with hello a"), true);
	assert.equal(handoffContainsQuote(HANDOFF, "short"), false);
	assert.equal(handoffContainsQuote(HANDOFF, "not in the handoff at all"), false);

	const ok = evaluateSendPolicy({
		child: baseChild(),
		config: { maxAutomaticMessages: 10 },
		kind: "answer",
		handoffQuote: "Create a.txt with hello a and pass npm test.",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.deepEqual(ok, { decision: "auto" });

	const bad = evaluateSendPolicy({
		child: baseChild(),
		config: { maxAutomaticMessages: 10 },
		kind: "answer",
		handoffQuote: "Invented rule not in handoff",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.equal(bad.decision, "confirm");
	assert.match(bad.reason, /not found verbatim/);
});

test("total automatic message cap (maxAutomaticMessages) triggers confirmation", () => {
	const res = evaluateSendPolicy({
		child: baseChild({ autoMessagesUsed: 10 }),
		config: { maxAutomaticMessages: 10 },
		kind: "answer",
		handoffQuote: "Keep changes local only.",
		currentHandoffSha256: SHA,
		handoffText: HANDOFF,
	});
	assert.equal(res.decision, "confirm");
	assert.match(res.reason, /Automatic message limit reached/);
});
