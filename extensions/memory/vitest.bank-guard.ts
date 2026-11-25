/**
 * Test-process isolation plus after-the-fact detection on the original banks.
 * HOME/USERPROFILE and PI_MEMORY_DIR are redirected before worker imports and
 * inherited by subprocesses. This protects ordinary default-path use, not code
 * deliberately naming an outside absolute path. The snapshot guard detects
 * persistent additions, overwrites and deletions; it cannot attribute a change
 * to tests versus a concurrent live session, or catch writes undone before exit.
 *
 * logs/*.jsonl is exempt from the addition rule and from the whole-file rule: a
 * live Pi session appends usage events there while the suite runs, and a test
 * cannot reach this bank at all (HOME is redirected), so a new or longer log is
 * evidence of the operator's session rather than of a leak. A log that shrinks,
 * has its existing bytes changed, or disappears is still reported — that is a
 * rewrite. PI_MEMORY_GUARD_ALLOW_LOGS=1 skips the log checks for deliberate log
 * maintenance, which rewrites history on purpose.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

/** Usage logs are the only session-owned, append-only paths under the bank root. */
const SESSION_LOG = /^logs[\\/][^\\/]+\.jsonl$/;
/** Above this size the prefix proof is skipped and only the digest is compared. */
const LOG_BODY_LIMIT = 32 * 1024 * 1024;

type Entry = { digest: string; body?: Buffer };

function snapshot(root: string): Map<string, Entry> {
	const found = new Map<string, Entry>();
	const walk = (full: string) => {
		let stat: fs.Stats;
		try { stat = fs.lstatSync(full); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error; // an unreadable original bank is not a successful snapshot
		}
		const rel = path.relative(root, full) || ".";
		let rootLink = "";
		if (stat.isSymbolicLink()) {
			const link = `link:${fs.readlinkSync(full)}`;
			if (full !== root) { found.set(rel, { digest: link }); return; }
			// A configured bank root may be a symlink. Guard its contents too,
			// without descending arbitrary symlinks below that root.
			rootLink = link + ":";
			stat = fs.statSync(full);
		}
		if (stat.isDirectory()) {
			found.set(rel, { digest: rootLink + "directory" });
			for (const name of fs.readdirSync(full)) walk(path.join(full, name));
		} else if (stat.isFile()) {
			// Log bodies are kept so an append can be told from a rewrite; every
			// other path keeps only its digest.
			const body = SESSION_LOG.test(rel) && stat.size <= LOG_BODY_LIMIT ? fs.readFileSync(full) : undefined;
			found.set(rel, {
				digest: `file:${createHash("sha256").update(body ?? fs.readFileSync(full)).digest("hex")}`,
				body,
			});
		} else found.set(rel, { digest: `special:${stat.mode}` });
	};
	walk(root);
	return found;
}

/** A changed session log is a leak only when existing bytes were rewritten or the
 * file vanished; the append a concurrent live session makes while tests run is not.
 */
function logRewritten(before: Entry | undefined, after: Entry | undefined): boolean {
	if (!after) return true; // deleted
	if (!before) return false; // created by a live session mid-run
	if (!before.body) return true; // grew past the body limit, so the digest moved
	if (!after.body) return true; // grew past the body limit
	if (after.body.length < before.body.length) return true;
	return !after.body.subarray(0, before.body.length).equals(before.body);
}

/** Exported so detection — deletions, log rules, explicit overrides — is tested
 * against throwaway banks rather than mutating the operator's real bank.
 */
export function guardBank(root: string, opts: { allowLogs?: boolean } = {}): () => void {
	const before = snapshot(root);
	const allowLogs = opts.allowLogs ?? process.env.PI_MEMORY_GUARD_ALLOW_LOGS === "1";
	return () => {
		const after = snapshot(root);
		const changed = [...new Set([...before.keys(), ...after.keys()])]
			.filter((rel) => {
				if (before.get(rel)?.digest === after.get(rel)?.digest) return false;
				if (!SESSION_LOG.test(rel)) return true;
				return allowLogs ? false : logRewritten(before.get(rel), after.get(rel));
			});
		if (changed.length) throw new Error(
			`bank isolation leak: original bank changed at ${root}:\n` +
			changed.slice(0, 20).map((rel) => `  ${rel}`).join("\n") +
			"\nAdded, overwritten or deleted paths were detected. Concurrent live-bank writes can also trigger this check; it does not undo changes." +
			"\nAppends to logs/*.jsonl are allowed; a rewritten, shortened or deleted log is reported. For deliberate log maintenance set PI_MEMORY_GUARD_ALLOW_LOGS=1.",
		);
	};
}

export default function setup() {
	const keys = ["HOME", "USERPROFILE", "PI_MEMORY_DIR", "PI_MEMORY_TEST_SUITE_ROOT"] as const;
	const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	const roots = new Set([path.join(os.homedir(), ".pi", "memory3")]);
	if (process.env.PI_MEMORY_DIR) roots.add(path.resolve(process.env.PI_MEMORY_DIR));
	// An override is another original bank to protect, not permission to disable
	// detection. The opt-out only disables detection, never sandboxing.
	const guards = process.env.PI_MEMORY_GUARD === "off" ? [] : [...roots].map((root) => guardBank(root));
	const suite = fs.mkdtempSync(path.join(os.tmpdir(), "memory-suite-"));
	const home = path.join(suite, "home"), bank = path.join(suite, "bank");
	fs.mkdirSync(home); fs.mkdirSync(bank);
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.PI_MEMORY_DIR = bank;
	process.env.PI_MEMORY_TEST_SUITE_ROOT = suite;
	return () => {
		try { for (const guard of guards) guard(); }
		finally {
			for (const key of keys) {
				if (original[key] === undefined) delete process.env[key];
				else process.env[key] = original[key];
			}
			fs.rmSync(suite, { recursive: true, force: true });
		}
	};
}
