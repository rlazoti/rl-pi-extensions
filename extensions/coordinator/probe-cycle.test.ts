import assert from "node:assert/strict";
import test from "node:test";
import {
	groupProbeTargetsBySession,
	probeMapFromResult,
	probeMapFromSingleIdAnswer,
	probeToken,
	uniqueProbeIds,
} from "./probe-cycle.ts";

test("probeMapFromResult: an ok answer decides by exact membership", () => {
	const ids = ["%1", "%2", "%3"];
	const result = { ok: true as const, ids: new Set(["%1", "%3"]) };
	const map = probeMapFromResult(result, ids);
	assert.equal(map.get("%1"), "alive");
	assert.equal(map.get("%2"), "absent");
	assert.equal(map.get("%3"), "alive");
});

test("probeMapFromResult: a failed answer is unknown for every id, never absent", () => {
	// The invariant carrier: tmux hung / rex CLI missing / hostile output all
	// collapse to { ok: false } upstream, and none of them may read as absent.
	const map = probeMapFromResult({ ok: false }, ["%1", "block:a"]);
	assert.deepEqual([...map.values()], ["unknown", "unknown"]);
	assert.ok(![...map.values()].includes("absent"));
});

test("probeMapFromResult: an empty ok answer is an authoritative absence for all", () => {
	const map = probeMapFromResult({ ok: true, ids: new Set() }, ["%1"]);
	assert.equal(map.get("%1"), "absent");
});

test("probeMapFromSingleIdAnswer maps the two-valued answer to the old reading", () => {
	const map = probeMapFromSingleIdAnswer(["%1", "%2"], (id) => id === "%1");
	assert.equal(map.get("%1"), "alive");
	assert.equal(map.get("%2"), "absent"); // false stays authoritative absent, as before T2
	assert.ok(![...map.values()].includes("unknown")); // this adapter cannot produce unknown
});

test("uniqueProbeIds trims, drops empty ids, and de-duplicates in first-seen order", () => {
	const ids = uniqueProbeIds([
		{ paneId: " %2 " },
		{ paneId: "%1" },
		{ paneId: "%2" },
		{ paneId: null },
		{ paneId: undefined },
		{ paneId: "  " },
		{ paneId: "" },
	]);
	assert.deepEqual(ids, ["%2", "%1"]);
});

test("groupProbeTargetsBySession: one bucket per distinct rex session, null for the current one", () => {
	const groups = groupProbeTargetsBySession([
		{ paneId: "b1", rexSessionId: "S1" },
		{ paneId: "b2" },
		{ paneId: "b3", rexSessionId: "S1" },
		{ paneId: "b4", rexSessionId: null },
		{ paneId: "b5", rexSessionId: "  " },
	]);
	assert.deepEqual([...groups.keys()], ["S1", null]);
	assert.deepEqual(groups.get("S1"), ["b1", "b3"]);
	// Split children (no session id) and blank ids all answer from the
	// coordinator's own session: one `block ls` without -s.
	assert.deepEqual(groups.get(null), ["b2", "b4", "b5"]);
});

test("groupProbeTargetsBySession: ids are trimmed, empties skipped, duplicates folded once per group", () => {
	const groups = groupProbeTargetsBySession([
		{ paneId: " b1 " },
		{ paneId: "b1" },
		{ paneId: "" },
		{ paneId: null },
	]);
	assert.deepEqual([...groups.keys()], [null]);
	assert.deepEqual(groups.get(null), ["b1"]);
});

test("probeToken: live, probe?, and pane-off are distinct; only absent and no-entry read as off", () => {
	assert.equal(probeToken("alive"), " live");
	assert.equal(probeToken("unknown"), " probe?");
	assert.equal(probeToken("absent"), " pane-off");
	// No entry means the child had no id to probe: the historical pane-off.
	assert.equal(probeToken(undefined), " pane-off");
	// The unknown token must be distinguishable from the dead token at a glance.
	assert.notEqual(probeToken("unknown"), probeToken("absent"));
});
