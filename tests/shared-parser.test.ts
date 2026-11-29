// One parser answers "is this byte code" — this file keeps it that way.
//
// Why this exists: `extensions/scan-guard/classify.ts` carried its own walk over
// quotes, comments and here-documents for as long as it carried its own import of
// nothing at all from `extensions/shell-command.ts`. Both halves were correct about
// what they had each been built to notice, and wrong about the rest: the guard read
// `echo $((1<<2)); find ~ -name x` as an open here-document, which means failing
// open on exactly the command it exists to warn about, and glued the command after a
// terminator onto the opener line, so `cat <<A && echo hi` hid `echo`. Neither
// symptom was visible from inside the component that caused it, and no test caught
// either — the two suites were green the whole time, because each tested its own
// parser against its own assumptions.
//
// So: the rules live in `extensions/shell-command.ts`, both readers call them, and
// what is measured as a limit is pinned here as a fact, with the corpus count that
// decided it was not worth a parser change. A reader who tightens one of the
// documented escapes has to pass this file, which is the point: the counts get
// re-measured, not assumed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { verdictForCommand, type ScanEnv } from "../extensions/scan-guard/classify.ts";
import { injectGitTrailer } from "../extensions/co-authored-by-ai/implementation.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const source = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf-8");

/** The rules themselves. A caller defining one of these has grown a second parser. */
const RULES = ["skipQuoted", "isCommentStart", "parseHeredocOpener", "consumeHeredocBodies", "scanShellCommand", "countOutside"];

/** The two readers. `shell-command.ts` is the module they must not duplicate. */
const READERS = [
	"extensions/scan-guard/classify.ts",
	"extensions/co-authored-by-ai/implementation.ts",
];

const HOME = "/home/dev";
/** Pure inputs: `verdictForCommand` reads no files and spawns nothing. */
const env: ScanEnv = { cwd: `${HOME}/Projects/app`, home: HOME, hasFd: true, scopedRoots: [`${HOME}/Projects`] };
const action = (cmd: string) => verdictForCommand(cmd, env).action;
const TRAILER = "Co-authored-by: AI (Pi/X) <noreply@pi.dev>";

describe("the shared shell parser is the only parser", () => {
	for (const rel of READERS) {
		it(`${rel} asks the shared module what is code`, () => {
			const src = source(rel);
			assert.match(
				src,
				/from "\.\.\/shell-command\.js"/,
				`${rel} must import the shared rules from ../shell-command.js. A private walk drifts silently in both directions — see the header of this file.`,
			);
		});

		it(`${rel} does not re-implement a rule`, () => {
			const src = source(rel);
			const redefined = RULES.filter((name) => new RegExp(`(function|const|let|class)\\s+${name}\\b`).test(src));
			assert.deepEqual(
				redefined,
				[],
				`${rel} defines ${redefined.join(", ")} locally. Move the rule into extensions/shell-command.ts and call it — the divergence this prevents is documented in tests/shared-parser.test.ts.`,
			);
		});
	}

	it("the shared module exports every rule the readers call", () => {
		const src = source("extensions/shell-command.ts");
		const missing = RULES.filter((name) => !new RegExp(`export function ${name}\\b`).test(src));
		assert.deepEqual(missing, [], `extensions/shell-command.ts must export ${missing.join(", ")}`);
	});
});

describe("shapes whose loss was silent when the parsers diverged", () => {
	// `<<` inside `$(( … ))` is a shift, not a here-document: the guard must still see
	// the scan. Before the fix this failed open, because unsure means allow. The last two
	// are the shape that survived that first fix: inside `$( … )` the segmenter treated the
	// paren as the line start, so the `((` was out of reach of the shift test and the `<<`
	// registered a body tagged `2`, which never ended, which hid every line after it.
	it("warns about a scan after an arithmetic shift", () => {
		assert.equal(action("echo $((1<<2)); find ~ -name x"), "block");
		assert.equal(action("echo $((1<<2))\nfind ~ -name x"), "block");
		assert.equal(action("((x=1<<3))\nfind ~ -name x"), "block");
	});

	// `<<<` is a here-string: one word, not a body to the end of input.
	it("warns about a scan after a here-string", () => {
		assert.equal(action('grep x <<< "$HOME" && find ~ -name x'), "block");
	});

	// A here-document body starts on the next line, so the rest of the opener line is
	// still code, and so is the line after the terminator.
	it("warns about a scan on the opener line and after the terminator", () => {
		assert.equal(action("cat <<A && find ~ -name here-doc-opener\nbody\nA"), "block");
		assert.equal(action("cat <<A\nbody\nA\nfind ~ -name after-terminator"), "block");
	});

	// Two bodies opened on one line are taken in order; neither leaks into the other.
	it("warns about a scan between two here-documents on one line", () => {
		assert.equal(action("cat <<A && find ~ -name two <<B\nfirst\nsecond\nA\nB"), "block");
	});

	// A comment is data-to-end-of-line for both readers, and the injector must not put
	// the flag where bash will swallow it.
	it("injects before a trailing comment, not after it", () => {
		const patched = injectGitTrailer('git commit -m "x" # see ticket', TRAILER);
		assert.ok(patched.includes(`--trailer "${TRAILER}" # see ticket`), patched);
	});
});

describe("the documented escapes are still escapes", () => {
	// Each of these really runs a scan in bash, and the guard really does not see it.
	// Measured 2026-11-28 over the 12,763 commands this machine's sessions recorded:
	// 0 of them contained a broad, unbounded scan in any of the three positions, so
	// none of them is worth a parser change today — the injector would have to descend
	// into `"$( … )"` too, and a `--trailer` inserted inside a command substitution is
	// a corrupted commit for a benefit measured at zero. Re-measure with the corpus
	// before changing any of these; if a count stops being zero, this file is the
	// thing that fails, and extensions/scan-guard/README.md § "The parser" is the
	// place the answer gets written.
	it("does not see a scan inside a quoted command substitution", () => {
		assert.equal(action('echo "$(find ~ -name x)"'), "allow");
		assert.equal(action('X="$(find / -name x)"'), "allow");
	});

	it("does not see a scan inside backticks", () => {
		assert.equal(action("X=`find ~ -name x`"), "allow");
	});

	it("does not see a scan whose segment begins with a control word", () => {
		assert.equal(action("if true; then find ~ -name x; fi"), "allow");
		assert.equal(action("while read l; do find ~ -name x; done < f"), "allow");
	});

	// The same shapes one level out *are* read, which is why these escapes are narrow
	// rather than "substitutions are invisible".
	it("does see a scan in an unquoted substitution and in a loop body", () => {
		assert.equal(action("echo $(find ~ -name x)"), "block");
		assert.equal(action("for d in $(find ~ -name x); do echo $d; done"), "block");
	});
});
