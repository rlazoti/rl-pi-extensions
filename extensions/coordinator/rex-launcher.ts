/**
 * Rex terminal launch code, the rex equivalent of launcher.ts.
 *
 * Pure argv builders return `string[]`. Live wrappers take an injected
 * CommandRunner (same shape as launcher.ts) so tests drive them with a fake.
 *
 * Measured facts this file encodes (rex 1.0.1, api_revision 31, 2026-12-24,
 * probe sessions `coord-probe-rex-launcher-*`):
 *
 * - `rex new <label> --cwd D --json -- /bin/sh -c CMD` prints
 *   `{ "session_id": "session:<uuid>",
 *     "initial_windows": [ { "window_id": "window:<uuid>",
 *                            "block_ids": ["block:<uuid>"], "revision": 1 } ] }`.
 * - `rex run -s S -b B --split=right --focus=false --json -- /bin/sh -c CMD` prints
 *   `{ "anchor_id": "block:<uuid>", "block_ids": ["block:<uuid>"],
 *      "split_ids": ["split:<uuid>"], "revision": N }`.
 *   It names no window and no session. `rex block inspect <block> --json`
 *   resolves both (`{ session_id, block: { window_id, ... } }`) and works
 *   without `-s`, so split launches backfill the ids with one extra call.
 * - `rex block ls -s S --json` prints
 *   `{ "blocks": [ { "block_id", "label", ..., "window_id" } ] }`.
 *   Full ids appear in JSON regardless of `--short`. Without `-s` outside a rex
 *   pane the CLI exits 2 ("requires one session").
 * - `rex block close <block>` and `rex kill <session>` print nothing and exit 0.
 *   A dead target exits 3 with `Error: <block|session> target "<id>" not found`.
 * - Blocks inherit the login shell environment, NOT the caller's: a block
 *   created from a tmux shell sees no `TMUX`/`TMUX_PANE`. Rex sets its own
 *   `REX_BLOCK` (plus `REX_APP`/`REX_BIN_DIR`/`REX_SERVER`) per block, and
 *   `--env NAME=VALUE` pairs arrive in the block environment.
 */

import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { CommandRunner, ProbeResult } from "./launcher.js";
import { PROBE_TIMEOUT_MS } from "./launcher.js";

export type { CommandRunner } from "./launcher.js";

/** macOS location of the rex CLI inside the server app bundle. */
export const REX_MACOS_FALLBACK =
	"~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex";

/**
 * Resolve the rex binary. Tier 1: a configured non-empty path (returned as
 * given, even when the file does not exist — builders never check existence).
 * Tier 2: an executable `rex` on `env.PATH`. Tier 3: the macOS app-bundle path
 * with `~` expanded.
 */
export const defaultRexRunner: CommandRunner = (file, args, options) =>
	execFileSync(file, args, {
		cwd: options?.cwd,
		timeout: options?.timeoutMs ?? 30000,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

export function resolveRexBinary(configured: string, env: NodeJS.ProcessEnv = process.env): string {
	const trimmed = configured?.trim();
	if (trimmed) return trimmed;

	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "rex");
		try {
			if (statSync(candidate).isFile()) {
				accessSync(candidate, constants.X_OK);
				return candidate;
			}
		} catch {
			// Not here; keep walking PATH.
		}
	}

	const home = env.HOME || homedir();
	return REX_MACOS_FALLBACK.replace(/^~/, home);
}

export interface RexTarget {
	mode: "split" | "window";
	windowName: string;
	cwd: string;
	command: string;
	targetBlock?: string;
	rexBinary: string;
	env?: Record<string, string>;
}

export interface RexLaunchResult {
	sessionId: string | null;
	windowId: string;
	blockId: string;
}

/** True when this process runs inside a rex terminal block. */
export function isInsideRex(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.REX_BLOCK && env.REX_BLOCK.trim().length > 0);
}

/** Repeatable `--env K=V` flags, sorted by key so argv is deterministic. */
function envFlags(env?: Record<string, string>): string[] {
	const args: string[] = [];
	for (const key of Object.keys(env ?? {}).sort()) {
		if (!key) continue;
		args.push("--env", `${key}=${env?.[key] ?? ""}`);
	}
	return args;
}

/** Command wrapper: rex runs the string through the login shell environment. */
function commandArgs(command: string): string[] {
	return ["--", "/bin/sh", "-c", command];
}

/**
 * `rex new <windowName> --cwd <cwd> [--env K=V]… --json -- /bin/sh -c <command>`.
 * Window mode: one session per child, `rex kill` tears it down. The caller's
 * windowName is kept intact as the session label.
 */
export function buildNewSessionArgs(params: RexTarget): string[] {
	const args = ["new", params.windowName, "--cwd", resolve(params.cwd)];
	args.push(...envFlags(params.env));
	args.push("--json", ...commandArgs(params.command));
	return args;
}

/**
 * `rex run [-b <targetBlock>] --split=<direction> --focus=false --cwd <cwd>
 * [--env K=V]… --json -- /bin/sh -c <command>`.
 *
 * `rex run --split` is the chosen split command (measured rc=0 against a live
 * server); `rex split` is not used. Direction defaults to "right".
 * `--focus=false` is mandatory: the rex default focuses the new block and
 * would steal the user's view.
 */
export function buildLaunchBlockArgs(params: RexTarget & { direction?: string }): string[] {
	const direction = params.direction?.trim() || "right";
	const args = ["run"];
	if (params.targetBlock) {
		args.push("-b", params.targetBlock);
	}
	args.push(`--split=${direction}`, "--focus=false", "--cwd", resolve(params.cwd));
	args.push(...envFlags(params.env));
	args.push("--json", ...commandArgs(params.command));
	return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function runOrThrow(
	run: CommandRunner,
	binary: string,
	args: string[],
	cwd?: string,
): string {
	try {
		return run(binary, args, cwd ? { cwd } : undefined);
	} catch (error) {
		const err = error as { message?: string; stderr?: string | Buffer };
		const stderr = err.stderr === undefined ? "" : String(err.stderr).trim();
		const detail = stderr || (err.message ?? String(error));
		throw new Error(`rex ${args[0] ?? ""} failed: ${detail}`);
	}
}

/**
 * Create the child terminal and read its ids back.
 * Window mode runs `rex new`; split mode runs `rex run --split` anchored on
 * `targetBlock` (the coordinator's own block). A split creation result names
 * no window and no session, so split mode backfills both with a best-effort
 * `rex block inspect` call; when that call fails the ids come back empty.
 * Throws a plain Error carrying the rex stderr when the launch or its output
 * is unusable, mirroring `openTmuxTarget`.
 */
export function openRexTarget(
	params: RexTarget & { direction?: string },
	run: CommandRunner = defaultRexRunner,
): RexLaunchResult {
	const args =
		params.mode === "window" ? buildNewSessionArgs(params) : buildLaunchBlockArgs(params);
	const out = runOrThrow(run, params.rexBinary, args, params.cwd);

	let parsed: unknown;
	try {
		parsed = JSON.parse(out);
	} catch {
		throw new Error(`Unexpected rex ${params.mode} output: "${out}"`);
	}
	if (!isRecord(parsed)) {
		throw new Error(`Unexpected rex ${params.mode} output: "${out}"`);
	}

	if (params.mode === "window") {
		const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : "";
		const first = Array.isArray(parsed.initial_windows) ? parsed.initial_windows[0] : undefined;
		const windowId = isRecord(first) && typeof first.window_id === "string" ? first.window_id : "";
		const blockId =
			isRecord(first) && Array.isArray(first.block_ids) && typeof first.block_ids[0] === "string"
				? first.block_ids[0]
				: "";
		if (!sessionId || !windowId || !blockId) {
			throw new Error(`Unexpected rex new output: "${out}"`);
		}
		return { sessionId, windowId, blockId };
	}

	const blockId =
		Array.isArray(parsed.block_ids) && typeof parsed.block_ids[0] === "string"
			? parsed.block_ids[0]
			: "";
	if (!blockId) {
		throw new Error(`Unexpected rex run output: "${out}"`);
	}
	const ids = inspectRexBlock(params.rexBinary, blockId, run);
	return { sessionId: ids.sessionId, windowId: ids.windowId, blockId };
}

/** Resolve a block's session and window ids. Best-effort: missing or broken output reads as "unknown". */
function inspectRexBlock(
	rexBinary: string,
	blockId: string,
	run: CommandRunner,
): { sessionId: string | null; windowId: string } {
	try {
		const out = run(rexBinary, ["block", "inspect", blockId, "--json"]);
		const parsed: unknown = JSON.parse(out);
		const sessionId = isRecord(parsed) && typeof parsed.session_id === "string" ? parsed.session_id : "";
		const block = isRecord(parsed) && isRecord(parsed.block) ? parsed.block : {};
		const windowId = typeof block.window_id === "string" ? block.window_id : "";
		return { sessionId: sessionId || null, windowId };
	} catch {
		return { sessionId: null, windowId: "" };
	}
}

/** Extract ids from a blocks list: entries as objects with `block_id`/`id`, or plain strings. */
function idsFromEntries(entries: unknown[]): string[] {
	const ids: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			if (entry.trim()) ids.push(entry);
			continue;
		}
		if (isRecord(entry)) {
			const id = typeof entry.block_id === "string" ? entry.block_id : typeof entry.id === "string" ? entry.id : "";
			if (id.trim()) ids.push(id);
		}
	}
	return ids;
}

/**
 * Tolerant read of `rex block ls --json`: the ids out of `{ "blocks": [...] }`.
 * Entries are accepted as objects with `block_id` (measured shape) or `id`, or
 * as plain strings. Non-JSON, missing fields, and a `blocks` value that is not
 * an array all read as an empty list. This never throws.
 */
export function parseBlockIds(json: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}

	const entries = Array.isArray(parsed)
		? parsed
		: isRecord(parsed) && Array.isArray(parsed.blocks)
			? parsed.blocks
			: [];
	return idsFromEntries(entries);
}

/**
 * Strict sibling of {@link parseBlockIds} for the tri-state probe: it keeps
 * the difference between "the server answered with a blocks list" and "the
 * reply is no answer". A JSON array (tolerated list shape) or an object with
 * an array `blocks` — empty or not — is an answer, so an empty list is an
 * authoritative "nothing here". Non-JSON, and any other document (a bare
 * scalar, an object naming no list), return null = unknown. Junk entries
 * inside a real list are dropped by the shared entry extraction, as always.
 */
function parseBlockListAnswer(json: string): string[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return null;
	}
	if (Array.isArray(parsed)) return idsFromEntries(parsed);
	if (isRecord(parsed) && Array.isArray(parsed.blocks)) return idsFromEntries(parsed.blocks);
	return null;
}

/**
 * One `rex block ls [-s <session>] --json` exec answers for every block in
 * the session at once, capped at {@link PROBE_TIMEOUT_MS}. Tri-state:
 * a runner that throws, or a reply that is not a blocks list, is
 * `{ ok: false }` (unknown); a valid blocks list — even `{"blocks":[]}` — is
 * `{ ok: true; ids }`, and an id missing from `ids` is authoritatively
 * absent. Membership is exact: a prefix or an extension of an id does not
 * match. Outside a rex pane `-s <session>` is required (the CLI exits 2
 * without it), so callers that are not inside rex must pass `session`.
 */
export function probeRexBlocks(
	options: { session?: string; rexBinary?: string; run?: CommandRunner } = {},
): ProbeResult {
	const run = options.run ?? defaultRexRunner;
	const binary = options.rexBinary || resolveRexBinary("");
	const args = ["block", "ls"];
	if (options.session) {
		args.push("-s", options.session);
	}
	args.push("--json");
	let out: string;
	try {
		out = run(binary, args, { timeoutMs: PROBE_TIMEOUT_MS });
	} catch {
		return { ok: false };
	}
	const ids = parseBlockListAnswer(out);
	return ids === null ? { ok: false } : { ok: true, ids: new Set(ids) };
}

/**
 * True when the exact id appears in `rex block ls [-s <session>] --json`.
 * Membership is exact: a prefix or an extension of the id does not match.
 * Outside a rex pane `-s <session>` is required (the CLI exits 2 without it),
 * so callers that are not inside rex must pass `session`. Any failure to get
 * an authoritative answer reads as "not alive", exactly as before this
 * primitive existed.
 */
export function isRexBlockAlive(
	blockId: string | null | undefined,
	options: { session?: string; rexBinary?: string; run?: CommandRunner } = {},
): boolean {
	if (!blockId) return false;
	const result = probeRexBlocks(options);
	return result.ok && result.ids.has(blockId);
}

/**
 * Close one block (`rex block close <blockId>`). A sessionId only anchors the
 * target lookup (`-s`); it never escalates to a session kill — that is
 * closeRexSession's job. A dead or unknown block exits non-zero and reads as
 * false, like closeTmuxPane on a dead pane.
 */
export function closeRexBlock(
	blockId: string | null | undefined,
	options: { sessionId?: string; rexBinary?: string; run?: CommandRunner } = {},
): boolean {
	if (!blockId) return false;
	const run = options.run ?? defaultRexRunner;
	const binary = options.rexBinary || resolveRexBinary("");
	const args = ["block", "close", blockId];
	if (options.sessionId) {
		args.push("-s", options.sessionId);
	}
	try {
		run(binary, args);
		return true;
	} catch {
		return false;
	}
}

/** End a whole session and everything in it (`rex kill <sessionId>`). */
export function closeRexSession(
	sessionId: string | null | undefined,
	options: { rexBinary?: string; run?: CommandRunner } = {},
): boolean {
	if (!sessionId) return false;
	const run = options.run ?? defaultRexRunner;
	const binary = options.rexBinary || resolveRexBinary("");
	try {
		run(binary, ["kill", sessionId]);
		return true;
	} catch {
		return false;
	}
}
