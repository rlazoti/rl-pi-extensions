/**
 * Tests for rex-launcher.ts.
 *
 * Unit half: always runs; drives live wrappers with fake CommandRunners.
 * Live half: runs only with COORD_REX_LIVE=1 against the real rex server,
 * creating and killing only `coord-probe-rex-launcher-<pid>-*` sessions.
 * Without the flag every live test skips with a visible message, so the full
 * suite stays deterministic (parallel real-terminal tests race).
 *
 * All FIXTURE_* constants below are verbatim captures from live probes on
 * rex 1.0.1 (api_revision 31) on 2026-12-24, except FIXTURE_INSPECT whose
 * large `api` schema object is replaced by an empty one; the id-carrying keys
 * are verbatim.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	buildLaunchBlockArgs,
	buildNewSessionArgs,
	closeRexBlock,
	closeRexSession,
	defaultRexRunner,
	isInsideRex,
	isRexBlockAlive,
	openRexTarget,
	parseBlockIds,
	probeRexBlocks,
	resolveRexBinary,
	REX_MACOS_FALLBACK,
	type CommandRunner,
	type RexTarget,
} from "./rex-launcher.ts";
import { PROBE_TIMEOUT_MS } from "./launcher.ts";

const BLOCK_A = "block:01a2a65f-54f3-771c-b02c-640358dfb213";
const BLOCK_B = "block:01a2a65f-c624-71ad-8b1b-ad78a50cfdb1";
const SESSION = "session:01a2a65f-54f3-761e-8885-13623fbfa21b";
const WINDOW = "window:01a2a65f-5512-7140-9bd1-0dbfcf87b022";

const FIXTURE_NEW = `{
  "session_id": "${SESSION}",
  "initial_windows": [
    {
      "window_id": "${WINDOW}",
      "block_ids": [
        "${BLOCK_A}"
      ],
      "revision": 1
    }
  ]
}`;

const FIXTURE_RUN_SPLIT = `{
  "anchor_id": "${BLOCK_A}",
  "block_ids": [
    "${BLOCK_B}"
  ],
  "split_ids": [
    "split:01a2a65f-c652-794e-aae3-21af3f112cfc"
  ],
  "revision": 5
}`;

const FIXTURE_BLOCK_LS = `{
  "blocks": [
    {
      "block_id": "${BLOCK_A}",
      "label": "shell",
      "creator_name": "com.superlogical.terminal",
      "flavor": "com.superlogical.terminal.shell",
      "host_id": "dd4d1bff-d429-4b3e-839b-ddb55465c25b",
      "placement": "placed",
      "window_id": "${WINDOW}"
    },
    {
      "block_id": "${BLOCK_B}",
      "label": "shell",
      "creator_name": "com.superlogical.terminal",
      "flavor": "com.superlogical.terminal.shell",
      "host_id": "dd4d1bff-d429-4b3e-839b-ddb55465c25b",
      "placement": "placed",
      "window_id": "${WINDOW}"
    }
  ]
}`;

const FIXTURE_INSPECT = `{
  "session_id": "${SESSION}",
  "block": {
    "block_id": "${BLOCK_B}",
    "label": "shell",
    "creator_name": "com.superlogical.terminal",
    "flavor": "com.superlogical.terminal.shell",
    "host_id": "dd4d1bff-d429-4b3e-839b-ddb55465c25b",
    "placement": "placed",
    "window_id": "window:01a2a663-663c-747c-9260-32ff3def72c1"
  },
  "api": {}
}`;

function baseTarget(overrides: Partial<RexTarget & { direction?: string }> = {}): RexTarget {
	return {
		mode: "window",
		windowName: "coord-demo:worker",
		cwd: "/tmp/coord-demo",
		command: "env -u TMUX pi --",
		rexBinary: "rexbin",
		...overrides,
	};
}

interface Call {
	file: string;
	args: string[];
	cwd?: string;
}

function fakeRunner(outputs: (string | Error)[]): { run: (...a: Parameters<typeof defaultRexRunner>) => string; calls: Call[] } {
	const calls: Call[] = [];
	let i = 0;
	return {
		calls,
		run: (file, args, options) => {
			calls.push({ file, args, cwd: options?.cwd });
			const out = outputs[Math.min(i, outputs.length - 1)];
			i += 1;
			if (out instanceof Error) throw out;
			return out;
		},
	};
}

// ---------------------------------------------------------------------------
// isInsideRex
// ---------------------------------------------------------------------------

test("isInsideRex is true only for a non-empty REX_BLOCK", () => {
	assert.equal(isInsideRex({}), false);
	assert.equal(isInsideRex({ REX_BLOCK: "" }), false);
	assert.equal(isInsideRex({ REX_BLOCK: "   " }), false);
	assert.equal(isInsideRex({ REX_BLOCK: BLOCK_A }), true);
});

// ---------------------------------------------------------------------------
// resolveRexBinary — three tiers
// ---------------------------------------------------------------------------

test("resolveRexBinary: configured value wins even when the file does not exist", () => {
	const missing = "/nonexistent/rex-does-not-exist/rex";
	// PATH deliberately holds a real executable rex; tier 1 must still win.
	const dir = mkdtempSync(join(tmpdir(), "rex-bin-"));
	try {
		const fake = join(dir, "rex");
		writeFileSync(fake, "#!/bin/sh\nexit 0\n");
		chmodSync(fake, 0o755);
		assert.equal(resolveRexBinary(missing, { PATH: dir, HOME: tmpdir() }), missing);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveRexBinary: executable rex on PATH wins over the macOS fallback", () => {
	const dir = mkdtempSync(join(tmpdir(), "rex-bin-"));
	try {
		const fake = join(dir, "rex");
		writeFileSync(fake, "#!/bin/sh\nexit 0\n");
		chmodSync(fake, 0o755);
		assert.equal(resolveRexBinary("", { PATH: dir, HOME: tmpdir() }), fake);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveRexBinary: a non-executable rex on PATH is skipped", () => {
	const dir = mkdtempSync(join(tmpdir(), "rex-bin-"));
	try {
		writeFileSync(join(dir, "rex"), "not a program\n"); // mode 644 — present but not executable
		const resolved = resolveRexBinary("", { PATH: dir, HOME: "/home/tester" });
		assert.equal(resolved, "/home/tester" + REX_MACOS_FALLBACK.slice(1));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveRexBinary: fallback expands ~ and never leaves a tilde path", () => {
	const resolved = resolveRexBinary("  ", { PATH: "/definitely-not-here", HOME: "/home/tester" });
	assert.equal(resolved, "/home/tester/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex");
	assert.ok(!resolved.startsWith("~"));
	assert.ok(resolved.startsWith("/"));
});

// ---------------------------------------------------------------------------
// Builders — argv pinned exactly (order + values)
// ---------------------------------------------------------------------------

test("buildNewSessionArgs pins argv: new <name> --cwd --env pairs --json -- /bin/sh -c <command>", () => {
	const target = baseTarget({
		env: { ZEBRA: "last", ALPHA: "first" },
		command: "env -u TMUX -u TMUX_PANE pi -- 'read the handoff'",
	});
	const args = buildNewSessionArgs(target);
	assert.deepEqual(args, [
		"new",
		"coord-demo:worker",
		"--cwd",
		"/tmp/coord-demo",
		"--env",
		"ALPHA=first",
		"--env",
		"ZEBRA=last",
		"--json",
		"--",
		"/bin/sh",
		"-c",
		"env -u TMUX -u TMUX_PANE pi -- 'read the handoff'",
	]);
});

test("buildNewSessionArgs keeps the caller's window label intact (no truncation, no quoting)", () => {
	const long = `s:${"x".repeat(60)}`;
	const args = buildNewSessionArgs(baseTarget({ windowName: long }));
	assert.equal(args[1], long);
});

test("buildLaunchBlockArgs pins argv with anchor, direction default, focus guard, env, wrapper", () => {
	const target = baseTarget({
		mode: "split",
		targetBlock: BLOCK_A,
		env: { PI_COORD_CHILD: "w1" },
	});
	const args = buildLaunchBlockArgs(target);
	assert.deepEqual(args, [
		"run",
		"-b",
		BLOCK_A,
		"--split=right",
		"--focus=false",
		"--cwd",
		"/tmp/coord-demo",
		"--env",
		"PI_COORD_CHILD=w1",
		"--json",
		"--",
		"/bin/sh",
		"-c",
		"env -u TMUX pi --",
	]);
});

test("buildLaunchBlockArgs: --focus=false is present on every launch and never bare --focus", () => {
	for (const overrides of [
		{ mode: "split" as const },
		{ mode: "split" as const, targetBlock: BLOCK_A, direction: "below" },
		{ mode: "split" as const, env: { A: "1", B: "2" } },
	]) {
		const args = buildLaunchBlockArgs(baseTarget(overrides));
		assert.ok(args.includes("--focus=false"), `--focus=false missing from ${JSON.stringify(args)}`);
		// A bare "--focus" or a "--focus true" pair would focus the block and steal the user's view.
		assert.ok(
			!args.some((a, i) => a === "--focus" || (a === "--focus" && args[i + 1] === "true") || a === "--focus=true"),
			`a focusing --focus flag leaked into ${JSON.stringify(args)}`,
		);
	}
});

test("buildLaunchBlockArgs: --json and the command wrapper are always the tail", () => {
	const args = buildLaunchBlockArgs(baseTarget({ mode: "split" }));
	assert.ok(args.includes("--json"));
	assert.deepEqual(args.slice(-4), ["--", "/bin/sh", "-c", "env -u TMUX pi --"]);
});

test("buildLaunchBlockArgs: -b anchor appears only when targetBlock is given", () => {
	const anchored = buildLaunchBlockArgs(baseTarget({ mode: "split", targetBlock: BLOCK_A }));
	assert.ok(anchored.includes("-b"));
	const unanchored = buildLaunchBlockArgs(baseTarget({ mode: "split" }));
	assert.ok(!unanchored.includes("-b"), JSON.stringify(unanchored));
});

test("buildLaunchBlockArgs: explicit direction wins, whitespace falls back to right", () => {
	assert.ok(buildLaunchBlockArgs(baseTarget({ mode: "split", direction: "above" })).includes("--split=above"));
	assert.ok(buildLaunchBlockArgs(baseTarget({ mode: "split", direction: "  " })).includes("--split=right"));
	assert.ok(buildLaunchBlockArgs(baseTarget({ mode: "split", direction: undefined })).includes("--split=right"));
});

test("builders resolve a relative cwd to an absolute path", () => {
	const args = buildNewSessionArgs(baseTarget({ cwd: "." }));
	const cwd = args[args.indexOf("--cwd") + 1];
	assert.ok(cwd.startsWith("/"), `expected absolute cwd, got ${cwd}`);
});

test("builders pass the command through with no shell re-quoting", () => {
	const command = `pi --name 'a:b' -- "quoted $HOME" and 'single'`;
	const args = buildLaunchBlockArgs(baseTarget({ mode: "split", command }));
	assert.equal(args[args.length - 1], command);
});

// ---------------------------------------------------------------------------
// parseBlockIds — fixtures + hostile input, never throws
// ---------------------------------------------------------------------------

test("parseBlockIds reads the measured block ls fixture", () => {
	assert.deepEqual(parseBlockIds(FIXTURE_BLOCK_LS), [BLOCK_A, BLOCK_B]);
});

test("parseBlockIds tolerates strings, id-keyed entries, and precedence of block_id", () => {
	assert.deepEqual(parseBlockIds(`{"blocks":["${BLOCK_A}","${BLOCK_B}"]}`), [BLOCK_A, BLOCK_B]);
	assert.deepEqual(parseBlockIds(`{"blocks":[{"id":"${BLOCK_A}"}]}`), [BLOCK_A]);
	assert.deepEqual(parseBlockIds(`{"blocks":[{"block_id":"${BLOCK_A}","id":"other"}]}`), [BLOCK_A]);
	assert.deepEqual(parseBlockIds(`["${BLOCK_A}"]`), [BLOCK_A], "top-level array tolerated");
});

test("parseBlockIds returns [] for hostile input and never throws", () => {
	for (const junk of [
		"",
		"   ",
		"not json",
		"{",
		"null",
		"5",
		'"a string"',
		"[]",
		"{}",
		'{"blocks":"nope"}',
		'{"blocks":null}',
		'{"blocks":{}}',
		'{"block_id":"block:loose"}',
		"[null, 1, true, [], {}]",
		'{"blocks":[{"block_id":42},{"block_id":""},{"block_id":"  "},{"nope":1}]}',
	]) {
		assert.deepEqual(parseBlockIds(junk), [], `expected [] for ${JSON.stringify(junk)}`);
	}
});

// ---------------------------------------------------------------------------
// isRexBlockAlive — membership rule proved by pinning it exactly
// ---------------------------------------------------------------------------

test("isRexBlockAlive pins argv and matches the live fixture", () => {
	const { run, calls } = fakeRunner([FIXTURE_BLOCK_LS]);
	assert.equal(isRexBlockAlive(BLOCK_B, { session: SESSION, rexBinary: "rexbin", run }), true);
	assert.deepEqual(calls[0], { file: "rexbin", args: ["block", "ls", "-s", SESSION, "--json"], cwd: undefined });
});

test("isRexBlockAlive membership is exact: prefixes and extensions do not match", () => {
	// If membership were a substring test, both of these would wrongly return true.
	const { run } = fakeRunner([FIXTURE_BLOCK_LS]);
	assert.equal(isRexBlockAlive(BLOCK_A.slice(0, BLOCK_A.length - 1), { session: SESSION, rexBinary: "rexbin", run }), false);
	assert.equal(isRexBlockAlive(`${BLOCK_A}extra`, { session: SESSION, rexBinary: "rexbin", run }), false);
	assert.equal(isRexBlockAlive(BLOCK_A, { session: SESSION, rexBinary: "rexbin", run }), true);
});

test("isRexBlockAlive drops -s when no session is given (inside-rex default)", () => {
	const { run, calls } = fakeRunner([FIXTURE_BLOCK_LS]);
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run }), true);
	assert.deepEqual(calls[0].args, ["block", "ls", "--json"]);
});

test("isRexBlockAlive reads garbage and CLI failure as not alive, and skips empty ids", () => {
	const garbage = fakeRunner(["not json"]);
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run: garbage.run }), false);
	const boom = fakeRunner([new Error("rex exited 2")]);
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run: boom.run }), false);
	let called = 0;
	assert.equal(isRexBlockAlive("", { rexBinary: "rexbin", run: () => { called += 1; return FIXTURE_BLOCK_LS; } }), false);
	assert.equal(isRexBlockAlive(null, { rexBinary: "rexbin", run: () => { called += 1; return FIXTURE_BLOCK_LS; } }), false);
	assert.equal(called, 0, "empty id must not call the CLI");
});

// ---------------------------------------------------------------------------
// closeRexBlock / closeRexSession
// ---------------------------------------------------------------------------

test("closeRexBlock pins argv with and without the session anchor", () => {
	const { run, calls } = fakeRunner([""]);
	assert.equal(closeRexBlock(BLOCK_A, { rexBinary: "rexbin", run }), true);
	assert.deepEqual(calls[0].args, ["block", "close", BLOCK_A]);
	assert.equal(closeRexBlock(BLOCK_A, { sessionId: SESSION, rexBinary: "rexbin", run }), true);
	assert.deepEqual(calls[1].args, ["block", "close", BLOCK_A, "-s", SESSION]);
});

test("closeRexBlock never escalates to a session kill", () => {
	// The measured kill shape; block close must not produce it.
	const { run, calls } = fakeRunner([""]);
	closeRexBlock(BLOCK_A, { sessionId: SESSION, rexBinary: "rexbin", run });
	for (const call of calls) {
		assert.ok(!call.args.includes("kill"), `block close called kill: ${JSON.stringify(call.args)}`);
	}
});

test("closeRexBlock reports false when the CLI fails (dead block exits 3) and skips empty ids", () => {
	const err = new Error("Command failed");
	(err as Error & { stderr?: string }).stderr = `Error: block target "${BLOCK_A}" not found`;
	const { run } = fakeRunner([err]);
	assert.equal(closeRexBlock(BLOCK_A, { rexBinary: "rexbin", run }), false);
	let called = 0;
	assert.equal(closeRexBlock(null, { rexBinary: "rexbin", run: () => { called += 1; return ""; } }), false);
	assert.equal(called, 0);
});

test("closeRexSession pins the kill argv and reports success or failure", () => {
	const ok = fakeRunner([""]);
	assert.equal(closeRexSession(SESSION, { rexBinary: "rexbin", run: ok.run }), true);
	assert.deepEqual(ok.calls[0].args, ["kill", SESSION]);
	const err = new Error("Command failed");
	(err as Error & { stderr?: string }).stderr = `Error: session target "${SESSION}" not found`;
	const bad = fakeRunner([err]);
	assert.equal(closeRexSession(SESSION, { rexBinary: "rexbin", run: bad.run }), false);
	let called = 0;
	assert.equal(closeRexSession("", { rexBinary: "rexbin", run: () => { called += 1; return ""; } }), false);
	assert.equal(called, 0);
});

// ---------------------------------------------------------------------------
// openRexTarget — creation-output parsing
// ---------------------------------------------------------------------------

test("openRexTarget window mode runs the new builder and parses the captured fixture", () => {
	const target = baseTarget({ mode: "window" });
	const { run, calls } = fakeRunner([FIXTURE_NEW]);
	const result = openRexTarget(target, run);
	assert.deepEqual(result, { sessionId: SESSION, windowId: WINDOW, blockId: BLOCK_A });
	assert.deepEqual(calls[0].args, buildNewSessionArgs(target));
	assert.equal(calls[0].cwd, target.cwd);
});

test("openRexTarget split mode parses block_ids and backfills ids via block inspect", () => {
	const target = baseTarget({ mode: "split", targetBlock: BLOCK_A });
	const { run, calls } = fakeRunner([FIXTURE_RUN_SPLIT, FIXTURE_INSPECT]);
	const result = openRexTarget(target, run);
	assert.equal(result.blockId, BLOCK_B);
	assert.equal(result.sessionId, SESSION, "sessionId backfilled from block inspect");
	assert.equal(result.windowId, "window:01a2a663-663c-747c-9260-32ff3def72c1");
	assert.deepEqual(calls[1].args, ["block", "inspect", BLOCK_B, "--json"]);
});

test("openRexTarget split mode survives a failed backfill with unknown ids", () => {
	const target = baseTarget({ mode: "split", targetBlock: BLOCK_A });
	const { run } = fakeRunner([FIXTURE_RUN_SPLIT, new Error("rex block inspect failed")]);
	assert.deepEqual(openRexTarget(target, run), { sessionId: null, windowId: "", blockId: BLOCK_B });
});

test("openRexTarget throws with rex stderr when the CLI fails", () => {
	const target = baseTarget({ mode: "window" });
	const err = new Error("Command failed: rex new");
	(err as Error & { stderr?: string }).stderr = "Error: no running rex server";
	const { run } = fakeRunner([err]);
	assert.throws(() => openRexTarget(target, run), /no running rex server/);
});

test("openRexTarget throws Unexpected-output errors for garbage and missing fields", () => {
	for (const [label, out, pattern] of [
		["window garbage", "not json at all", /Unexpected rex window output/],
		["window missing session", '{"initial_windows":[{"window_id":"window:w","block_ids":["block:b"]}]}', /Unexpected rex new output/],
		["window missing block", `{"session_id":"${SESSION}","initial_windows":[]}`, /Unexpected rex new output/],
		["split garbage", "{}", /Unexpected rex run output/],
		["split missing block_ids", '{"anchor_id":"block:x","revision":2}', /Unexpected rex run output/],
	] as const) {
		const mode = label.startsWith("window") ? "window" : "split";
		const target = baseTarget({ mode, targetBlock: mode === "split" ? BLOCK_A : undefined });
		const { run } = fakeRunner([out, FIXTURE_INSPECT]);
		assert.throws(() => openRexTarget(target, run), pattern, label);
	}
});

// ---------------------------------------------------------------------------
// probeRexBlocks — tri-state batched liveness, fake-runner table
// ---------------------------------------------------------------------------

interface RecordedCall {
	file: string;
	args: string[];
	options?: { cwd?: string; timeoutMs?: number };
}

function recordingRunner(outputs: (string | Error)[]): { run: CommandRunner; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	let i = 0;
	return {
		calls,
		run: (file, args, options) => {
			calls.push({ file, args, options });
			const out = outputs[Math.min(i, outputs.length - 1)];
			i += 1;
			if (out instanceof Error) throw out;
			return out;
		},
	};
}

test("probeRexBlocks answers for every block from ONE block ls exec, capped at PROBE_TIMEOUT_MS", () => {
	const fake = recordingRunner([FIXTURE_BLOCK_LS]);
	const result = probeRexBlocks({ session: SESSION, rexBinary: "rexbin", run: fake.run });
	assert.equal(result.ok, true);
	if (result.ok) assert.deepEqual([...result.ids], [BLOCK_A, BLOCK_B]);
	assert.equal(fake.calls.length, 1, "one exec must answer for all blocks in the session");
	assert.deepEqual(fake.calls[0], {
		file: "rexbin",
		args: ["block", "ls", "-s", SESSION, "--json"],
		options: { timeoutMs: PROBE_TIMEOUT_MS },
	});

	// Inside rex (no session): the -s flag drops, the cap stays.
	const inside = recordingRunner([FIXTURE_BLOCK_LS]);
	assert.equal(probeRexBlocks({ rexBinary: "rexbin", run: inside.run }).ok, true);
	assert.deepEqual(inside.calls[0]!.args, ["block", "ls", "--json"]);
	assert.equal(inside.calls[0]!.options?.timeoutMs, 1500, "probe cap literal is pinned too; changing it must be deliberate");
});

test("probeRexBlocks reads a throwing runner as unknown ({ ok: false }), never throws", () => {
	// The invariant: a timeout or CLI failure is NOT evidence of absence.
	for (const reason of ["ETIMEDOUT", "ENOENT rex", "rex exited 2", "killed by SIGKILL"]) {
		const fake = recordingRunner([new Error(reason)]);
		assert.deepEqual(probeRexBlocks({ session: SESSION, rexBinary: "rexbin", run: fake.run }), { ok: false }, reason);
	}
});

test("probeRexBlocks reads replies that are not a blocks list as unknown", () => {
	// "{}" names no blocks array, so it is no answer about blocks — unknown,
	// not an authoritative "nothing here".
	for (const junk of [
		"",
		"   ",
		"not json",
		"{",
		"null",
		"5",
		'"a string"',
		"{}",
		'{"blocks":"nope"}',
		'{"blocks":null}',
		'{"blocks":{}}',
		'{"block_id":"block:loose"}',
	]) {
		assert.deepEqual(
			probeRexBlocks({ session: SESSION, rexBinary: "rexbin", run: () => junk }),
			{ ok: false },
			JSON.stringify(junk),
		);
	}
});

test("probeRexBlocks reads an EMPTY blocks list as an authoritative 'nothing here'", () => {
	// This is the whole point of the tri-state: empty means absent, not unknown.
	for (const empty of ['{"blocks":[]}', "[]"]) {
		const result = probeRexBlocks({ session: SESSION, rexBinary: "rexbin", run: () => empty });
		assert.equal(result.ok, true, empty);
		if (result.ok) assert.equal(result.ids.size, 0, empty);
	}
});

test("probeRexBlocks membership is exact: prefixes and extensions do not match", () => {
	const result = probeRexBlocks({ session: SESSION, rexBinary: "rexbin", run: () => FIXTURE_BLOCK_LS });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.ids.has(BLOCK_A), true);
	assert.equal(result.ids.has(BLOCK_A.slice(0, BLOCK_A.length - 1)), false, "prefix must not match");
	assert.equal(result.ids.has(`${BLOCK_A}extra`), false, "extension must not match");
});

test("isRexBlockAlive maps the tri-state onto its old boolean contract", () => {
	// unknown → false, alive → true, authoritative-empty → false.
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run: () => '{"blocks":[]}' }), false);
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run: () => "not json" }), false);
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run: () => { throw new Error("timeout"); } }), false);
	assert.equal(isRexBlockAlive(BLOCK_A, { rexBinary: "rexbin", run: () => FIXTURE_BLOCK_LS }), true);
});

test("rex launch and close execs never carry the probe cap", () => {
	const opened = recordingRunner([FIXTURE_NEW]);
	openRexTarget(baseTarget({ mode: "window" }), opened.run);
	for (const call of opened.calls) {
		assert.equal(call.options?.timeoutMs, undefined, `launch exec carried the probe cap: ${JSON.stringify(call.args)}`);
	}
	const block = recordingRunner([""]);
	assert.equal(closeRexBlock(BLOCK_A, { sessionId: SESSION, rexBinary: "rexbin", run: block.run }), true);
	const session = recordingRunner([""]);
	assert.equal(closeRexSession(SESSION, { rexBinary: "rexbin", run: session.run }), true);
	for (const call of [...block.calls, ...session.calls]) {
		assert.equal(call.options?.timeoutMs, undefined, `close exec carried the probe cap: ${JSON.stringify(call.args)}`);
	}
});

// ---------------------------------------------------------------------------
// Live probes — COORD_REX_LIVE=1 only
// ---------------------------------------------------------------------------

const LIVE = process.env.COORD_REX_LIVE === "1";
const LIVE_SKIP = LIVE ? false : "live rex probe — set COORD_REX_LIVE=1 to run it";
const LIVE_PREFIX = `coord-probe-rex-launcher-${process.pid}`;
const LIVE_BINARY = resolveRexBinary("", process.env);

function rexLive(args: string[]): string {
	return defaultRexRunner(LIVE_BINARY, args, { timeoutMs: 15000 });
}

function liveSessionIds(): { session_id: string; label?: string }[] {
	const parsed = JSON.parse(rexLive(["session", "ls", "--json"]));
	return Array.isArray(parsed?.sessions) ? parsed.sessions : [];
}

function purgeStaleProbes(): void {
	// Kill only sessions this test family names — never anything else.
	for (const s of liveSessionIds()) {
		if (typeof s.label === "string" && s.label.startsWith(LIVE_PREFIX) && s.session_id) {
			try {
				rexLive(["kill", s.session_id]);
			} catch {
				// Best-effort.
			}
		}
	}
}

function skipUnlessServerReachable(t: { skip: (message?: string) => unknown }): boolean {
	try {
		rexLive(["session", "ls", "--json"]);
		return true;
	} catch (error) {
		t.skip(`rex server unreachable: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
		return false;
	}
}

test("live: rex new → block ls → block close → kill flow matches the pinned fixtures", { skip: LIVE_SKIP }, (t) => {
	if (!skipUnlessServerReachable(t)) return;
	purgeStaleProbes();
	const name = `${LIVE_PREFIX}-new`;
	let sessionId: string | undefined;
	t.after(() => {
		if (sessionId) {
			try {
				rexLive(["kill", sessionId]);
			} catch {
				// Cleanup is best-effort; the final test verifies.
			}
		}
	});

	// Creation result shape (fixture pinned above).
	const result = openRexTarget(
		{ mode: "window", windowName: name, cwd: tmpdir(), command: "sleep 180", rexBinary: LIVE_BINARY },
		defaultRexRunner,
	);
	sessionId = result.sessionId ?? undefined;
	assert.match(result.sessionId ?? "", /^session:/);
	assert.match(result.windowId, /^window:/);
	assert.match(result.blockId, /^block:/);

	// Live block ls carries the block exactly (membership rule, real server).
	assert.equal(isRexBlockAlive(result.blockId, { session: sessionId, rexBinary: LIVE_BINARY }), true);
	assert.equal(isRexBlockAlive(`${result.blockId}x`, { session: sessionId, rexBinary: LIVE_BINARY }), false);

	// Measured teardown: close prints nothing, exits 0; the block leaves the listing.
	assert.equal(closeRexBlock(result.blockId, { sessionId, rexBinary: LIVE_BINARY }), true);
	assert.equal(isRexBlockAlive(result.blockId, { session: sessionId, rexBinary: LIVE_BINARY }), false);

	// Measured kill: rc 0, session gone; a second kill exits 3 → false.
	assert.equal(closeRexSession(sessionId, { rexBinary: LIVE_BINARY }), true);
	sessionId = undefined;
	assert.equal(closeRexSession(result.sessionId, { rexBinary: LIVE_BINARY }), false);
});

test("live: rex run --split against own block; block env carries --env pairs and no caller TMUX (D1)", { skip: LIVE_SKIP }, (t) => {
	if (!skipUnlessServerReachable(t)) return;
	purgeStaleProbes();
	const anchorName = `${LIVE_PREFIX}-split`;
	const envFile = join(tmpdir(), `coord-rex-env-${process.pid}.txt`);
	let sessionId: string | null = null;
	t.after(() => {
		try {
			rmSync(envFile, { force: true });
		} catch {
			// Ignore.
		}
		if (sessionId) {
			try {
				rexLive(["kill", sessionId]);
			} catch {
				// Best-effort.
			}
		}
	});

	const anchor = openRexTarget(
		{ mode: "window", windowName: anchorName, cwd: tmpdir(), command: "sleep 180", rexBinary: LIVE_BINARY },
		defaultRexRunner,
	);
	sessionId = anchor.sessionId;

	// The real split launch: rex run -b <own block> --split=right --focus=false … --json.
	const split = openRexTarget(
		{
			mode: "split",
			windowName: anchorName,
			cwd: tmpdir(),
			command: `/usr/bin/env > ${JSON.stringify(envFile)}`,
			targetBlock: anchor.blockId,
			rexBinary: LIVE_BINARY,
			env: { PI_COORD_PROBE: "1" },
		},
		defaultRexRunner,
	);
	assert.match(split.blockId, /^block:/);
	assert.equal(split.sessionId, anchor.sessionId, "backfill resolves the split block's session");
	assert.match(split.windowId, /^window:/);

	// Wait for the block's command to write the env capture.
	const deadline = Date.now() + 20000;
	while (!existsSync(envFile) && Date.now() < deadline) {
		const stop = Date.now() + 250;
		while (Date.now() < stop) {
			/* spin */
		}
	}
	assert.ok(existsSync(envFile), `block env file was not written: ${envFile}`);
	const envText = readFileSync(envFile, "utf8");
	const keys = new Set(envText.split("\n").filter(Boolean).map((l) => l.slice(0, l.indexOf("="))));

	// D1 answer (measured 2026-12-24): the caller's tmux vars do NOT leak.
	// The parent test process runs inside tmux, so TMUX/TMUX_PANE are set here.
	assert.ok(!keys.has("TMUX"), "TMUX leaked into the rex block environment");
	assert.ok(!keys.has("TMUX_PANE"), "TMUX_PANE leaked into the rex block environment");
	// Rex names the block in its own environment, and --env pairs arrive.
	const rexBlockLine = envText.split("\n").find((l) => l.startsWith("REX_BLOCK="));
	assert.equal(rexBlockLine, `REX_BLOCK=${split.blockId}`);
	assert.ok(envText.split("\n").includes("PI_COORD_PROBE=1"), "--env pair did not reach the block");
});

test("live: no coord-probe-* sessions are left behind", { skip: LIVE_SKIP }, (t) => {
	if (!skipUnlessServerReachable(t)) return;
	purgeStaleProbes();
	for (const s of liveSessionIds()) {
		assert.ok(
			typeof s.label !== "string" || !s.label.startsWith("coord-probe-"),
			`leftover probe session: ${s.label} (${s.session_id})`,
		);
	}
});
