/**
 * The shared shell scanner (`../shell-command.ts`) decides whether a `git
 * commit` in a command is real, and where a flag may be appended to it. This
 * runs it over every `bash` command this machine's Pi sessions actually ran —
 * 12,763 of them at the time of writing — exported by
 * `scripts/export-bash-corpus.mjs`.
 *
 * The commands are not committed (they are whatever those sessions happened to
 * type), so this file skips with instructions when the fixture is missing: a
 * skipped test that says how to generate the data is honest, a red one is noise.
 *
 * What is asserted are invariants, not a diff against the previous scanner —
 * the old code is gone and a saved list of its verdicts would only prove it was
 * never re-run:
 *
 *   never throws      a throw inside a `tool_call` hook would surface as an
 *                     error on every bash call in the session.
 *   exact split       `splitShellCommand(cmd).join("")` is `cmd`. The scanner
 *                     cuts the command into segments and separators and the
 *                     injection puts it back; anything lost there is lost from
 *                     the user's command.
 *   honest patch      a command that changed had an unquoted `git commit` in it,
 *                     the `--trailer` is itself readable as code in the result
 *                     (not the tail of a comment), and no quoted text, comment
 *                     or here-document body differs between input and output —
 *                     which is the whole claim of the here-document work, since
 *                     a body that is data must come out byte-identical.
 *   still parseable   `bash -n` accepts the patched command whenever it
 *                     accepted the original, over the here-document commands.
 *
 * The counts are printed every run, and the minimums below exist so that a
 * quietly-shrinking fixture cannot turn these invariants into a vacuous pass.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildTrailer, containsUnquoted, injectGitTrailer } from "./implementation.ts";
import { scanShellCommand, splitShellCommand } from "../shell-command.ts";

const REPO = new URL("../..", import.meta.url).pathname;
const FIXTURE = join(REPO, "tests", "fixtures", "bash-commands.jsonl");
const have = existsSync(FIXTURE);
const skip = have ? false : `corpus not generated: run node scripts/export-bash-corpus.mjs (looked in ${FIXTURE})`;

const TRAILER = buildTrailer({ name: "Corpus Run", provider: "anthropic" });
const INSERT = ` --trailer "${TRAILER}"`;
const GIT_COMMIT_RE = /\bgit\s+commit\b/;

interface Record_ {
	id: string;
	cmd: string;
}

function load(): Record_[] {
	return readFileSync(FIXTURE, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record_);
}

/**
 * Everything the scanner treats as not-code — quoted text, comments,
 * here-document bodies — as the literal text of it. The trailer the injection
 * adds carries its own quotes, so that one range is the expected difference.
 */
const nonCode = (s: string) =>
	scanShellCommand(s)
		.quotedRanges.map(([start, end]) => s.slice(start, end))
		.filter((text) => text !== `"${TRAILER}"`);

const bashAccepts = (cmd: string): boolean => {
	try {
		execFileSync("bash", ["-n"], { input: cmd, stdio: ["pipe", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
};

describe("the corpus of real bash commands, through the shared scanner", { skip }, () => {
	const records = load();

	it("never throws, on any command", () => {
		for (const record of records) {
			assert.doesNotThrow(() => injectGitTrailer(record.cmd, TRAILER), record.cmd.slice(0, 160));
			assert.doesNotThrow(() => splitShellCommand(record.cmd), record.cmd.slice(0, 160));
		}
	});

	it("reconstructs every command exactly — split then join is the identity", () => {
		for (const record of records) {
			assert.equal(splitShellCommand(record.cmd).join(""), record.cmd, record.cmd.slice(0, 160));
		}
	});

	it("patches only commands that run git commit, and never edits text bash does not read", () => {
		let patched = 0;
		const started = Date.now();
		for (const record of records) {
			const before = record.cmd;
			const after = injectGitTrailer(before, TRAILER);
			if (after === before) continue;
			patched++;
			assert.ok(
				containsUnquoted(before, GIT_COMMIT_RE),
				`patched a command with no unquoted git commit: ${before.slice(0, 200)}`,
			);
			// The flag has to be something bash reads as an argument. Appending it
			// past a trailing comment would satisfy every other assertion here and
			// still lose the attribution.
			assert.ok(containsUnquoted(after, /--trailer/), `the trailer is not code: ${after.slice(0, 200)}`);
			assert.deepEqual(
				nonCode(after),
				nonCode(before),
				`patching changed quoted text, a comment or a here-document body: ${before.slice(0, 200)}`,
			);
		}
		const elapsed = Date.now() - started;
		console.log(`    corpus: ${records.length} commands · ${patched} patched · ${elapsed} ms`);
		// The fixture must still contain the shape this is about, or the assertions
		// above are only checking the pass-through path.
		assert.ok(patched > 100, `only ${patched} of ${records.length} commands patched — the corpus is not what it was`);
		assert.ok(elapsed < 10_000, `${elapsed} ms over the corpus — the injection runs on every bash call`);
	});

	it("keeps every here-document command it patched a program bash accepts", () => {
		let checked = 0;
		for (const record of records) {
			if (!record.cmd.includes("<<")) continue;
			const after = injectGitTrailer(record.cmd, TRAILER);
			if (after === record.cmd) continue;
			checked++;
			if (!bashAccepts(record.cmd)) continue; // already not a program; nothing to preserve
			assert.ok(bashAccepts(after), `patching made bash reject the command: ${after.slice(0, 240)}`);
		}
		console.log(`    corpus: ${checked} here-document commits checked with bash -n`);
		assert.ok(checked > 50, `only ${checked} here-document commands in the corpus — the hard cases are under-represented`);
	});

	it("has enough breadth that the invariants above mean something", () => {
		assert.ok(records.length > 10_000, `${records.length} commands is too few to claim anything`);
		const withCommit = records.filter((r) => GIT_COMMIT_RE.test(r.cmd)).length;
		const withHeredoc = records.filter((r) => /<<[-~]?-?\s*['"]?[A-Za-z_]/.test(r.cmd)).length;
		const withComment = records.filter((r) => /(^|\s)#/.test(r.cmd)).length;
		console.log(`    corpus: ${withCommit} mention git commit · ${withHeredoc} mention << · ${withComment} mention #`);
		assert.ok(withCommit > 200, `only ${withCommit} commands mention git commit`);
		assert.ok(withHeredoc > 100, `only ${withHeredoc} commands mention a here-document`);
		assert.ok(withComment > 100, `only ${withComment} commands mention a comment`);
	});
});
