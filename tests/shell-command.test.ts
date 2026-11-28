/**
 * Direct tests for the shared shell-parsing core in `extensions/shell-command.ts`.
 *
 * Two components read a command line through these functions — `co-authored-by-ai`
 * (which must not corrupt a command it patches) and `scan-guard` (which must not
 * invent a `find` that bash never runs). Both were previously carrying their own
 * walk, and each had a bug the other had already fixed, so the constructs
 * themselves are pinned here, once, at the boundary:
 *
 *  - `parseHeredocOpener` — what counts as `<<TAG`, and whether the body is data
 *  - `consumeHeredocBodies` — where the bodies sit, and whether they ended
 *  - `isCommentStart` — where `#` is a comment and where it is a word
 *  - `skipQuoted` — how far a quoted run reaches
 *
 * The end-to-end behavior of the two components is tested in their own
 * directories; this file is about the rules the two of them share.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	consumeHeredocBodies,
	countOutside,
	isCommentStart,
	parseHeredocOpener,
	skipQuoted,
} from "../extensions/shell-command.ts";

/** Parse the first `<<` in `cmd`, with the whole string taken as one command. */
const openerAt = (cmd: string, i = cmd.indexOf("<<"), nonCode: Array<[number, number]> = []) =>
	parseHeredocOpener(cmd, i, { lineStart: 0, nonCode });

describe("parseHeredocOpener: what is a here-document", () => {
	it("reads a bare tag and says where the opening line continues", () => {
		const cmd = "cat <<EOF";
		const opener = openerAt(cmd);
		assert.ok(opener);
		assert.equal(opener.tag, "EOF");
		assert.equal(opener.stripTabs, false);
		assert.equal(opener.afterTag, cmd.length);
	});

	it("reads a dash and a tag separated by whitespace", () => {
		const opener = openerAt("cat <<- \tOUT");
		assert.equal(opener?.tag, "OUT");
		assert.equal(opener?.stripTabs, true);
	});

	it("drops the quoting from a quoted or escaped tag — the tag is the literal line", () => {
		assert.equal(openerAt("python3 - <<'PY'")?.tag, "PY");
		assert.equal(openerAt("cat <<\"TXT\"")?.tag, "TXT");
		assert.equal(openerAt("cat <<\\EOF")?.tag, "EOF");
	});

	it("is not a here-string, and not the tail of one", () => {
		assert.equal(openerAt("grep x <<< y"), null);
		// The second `<` of `<<<` must not be read as an operator either.
		assert.equal(parseHeredocOpener("grep x <<< y", 9, { lineStart: 0, nonCode: [] }), null);
	});

	it("is not an arithmetic shift, counted outside the non-code regions", () => {
		assert.equal(openerAt("echo $((1<<2))"), null);
		assert.equal(openerAt("((x<<=1)); echo $x"), null);
		// A `((` inside a quoted run is data, so it cannot cancel a real body.
		const cmd = "env A='((' tee f <<EOF";
		const quoted: Array<[number, number]> = [[6, 10]]; // "'(('": the range the caller recorded
		assert.equal(openerAt(cmd, cmd.indexOf("<<"), quoted)?.tag, "EOF");
	});

	it("is nothing when there is no usable tag", () => {
		assert.equal(openerAt("cat <<"), null);
		assert.equal(openerAt("cat <<'EOF"), null); // quote opened, never closed
		assert.equal(openerAt("cat <<()"), null); // control character, not a word
	});

	it("accepts whitespace between the operator and the tag, as bash does", () => {
		const opener = openerAt("cat <<   EOF\nbody\nEOF");
		assert.equal(opener?.tag, "EOF");
		assert.equal(opener?.afterTag, 12);
	});

	it("stops the tag at a control character, so a body can open before a pipe", () => {
		const opener = openerAt("cat <<EOF | wc -l");
		assert.equal(opener?.tag, "EOF");
		assert.equal(opener?.afterTag, 9);
	});
});

describe("parseHeredocOpener: whose stdin the body is", () => {
	const feeds = (cmd: string) => openerAt(cmd)?.feedsShell;

	it("is commands when the shell itself reads stdin", () => {
		assert.equal(feeds("bash <<EOF"), true);
		assert.equal(feeds("bash -s <<'EOF'"), true);
		assert.equal(feeds("DEBUG=1 /bin/zsh -x <<EOF"), true);
	});

	it("is commands when the rest of the line pipes into a shell", () => {
		assert.equal(feeds("cat <<EOF | bash"), true);
		assert.equal(feeds("cat <<EOF | sh -x"), true);
		assert.equal(feeds("cat <<EOF | tee out | bash"), true);
	});

	it("is data when stdin belongs to something else", () => {
		assert.equal(feeds("python3 - <<'PY'"), false);
		assert.equal(feeds("node <<'JS'"), false);
		assert.equal(feeds("tee out.txt <<EOF"), false);
	});

	it("is data when the shell was handed a script instead of stdin", () => {
		assert.equal(feeds("bash -c 'echo hi' <<EOF"), false);
		assert.equal(feeds("bash script.sh <<EOF"), false);
		// A flag that is not `-c` still leaves stdin as the command source.
		assert.equal(feeds("bash -e <<EOF"), true);
	});

	it("is data when the pipe carries output rather than the body", () => {
		// `printf x | sh <<EOF` really does hand sh this body, but the shell sits
		// *before* the operator, where this reader cannot see the redirection. The
		// fail-safe reading is data: missing an injection beats rewriting a script.
		assert.equal(feeds("printf 'x' | sh <<EOF"), false);
		assert.equal(feeds("cat file | head <<EOF"), false);
	});
});

describe("consumeHeredocBodies: where the bodies sit", () => {
	const bodies = (cmd: string, policy: { shellFedAsData: boolean } = { shellFedAsData: false }) => {
		const opener = parseHeredocOpener(cmd, cmd.indexOf("<<"), { lineStart: 0, nonCode: [] });
		assert.ok(opener, "the fixture must open a here-document");
		const nl = cmd.indexOf("\n");
		assert.ok(nl >= 0, "the fixture must have an opening newline");
		return { ranges: consumeHeredocBodies(cmd, nl, [opener], policy), cmd };
	};
	const slice = (cmd: string, [s, e]: [number, number]) => cmd.slice(s, e);

	it("records the body with its terminator line, and none of the opening line", () => {
		const cmd = "cat <<EOF\nfirst line\nsecond\nEOF";
		const { ranges, cmd: c } = bodies(cmd);
		assert.equal(ranges.terminated, true);
		assert.equal(ranges.bodies.length, 1);
		assert.equal(slice(c, ranges.bodies[0]), "first line\nsecond\nEOF");
		assert.equal(ranges.end, cmd.length);
	});

	it("counts a terminator on the last line, with no newline after it, as terminated", () => {
		// The shape almost every recorded call has: the command ends at its tag.
		const { ranges } = bodies("python3 - <<'PY'\nprint(1)\nPY");
		assert.equal(ranges.terminated, true);
		assert.equal(ranges.end, "python3 - <<'PY'\nprint(1)\nPY".length);
	});

	it("says so when the terminator never arrives, and reads to the end", () => {
		const cmd = "cat <<EOF\nno terminator here";
		const { ranges, cmd: c } = bodies(cmd);
		assert.equal(ranges.terminated, false);
		assert.equal(slice(c, ranges.bodies[0]), "no terminator here");
	});

	it("lets `<<-` end on a tab-indented terminator, and `<<` not", () => {
		const dash = bodies("cat <<-\tEOF\n\tbody\n\tEOF\nafter");
		assert.equal(dash.ranges.terminated, true);
		// `end` is the newline that follows the terminator, which the caller splits on.
		assert.equal(dash.ranges.end, "cat <<-\tEOF\n\tbody\n\tEOF".length);
		const plain = bodies("cat <<EOF\nbody\n\tEOF\nafter");
		assert.equal(plain.ranges.terminated, false);
	});

	it("does not end a body on a line that merely contains the tag", () => {
		const { ranges, cmd } = bodies("cat <<EOF\nEOF is not alone\nEOF\nrest");
		assert.equal(ranges.terminated, true);
		assert.equal(slice(cmd, ranges.bodies[0]), "EOF is not alone\nEOF");
	});

	it("takes the bodies of several openers in order, after the line that opened them", () => {
		const cmd = "cat <<A <<B\nfirst\nA\nsecond\nB\nrest";
		const a = parseHeredocOpener(cmd, cmd.indexOf("<<"), { lineStart: 0, nonCode: [] });
		const b = parseHeredocOpener(cmd, cmd.indexOf("<<", 6), { lineStart: 0, nonCode: [] });
		assert.ok(a && b);
		const result = consumeHeredocBodies(cmd, cmd.indexOf("\n"), [a, b], { shellFedAsData: false });
		assert.equal(result.terminated, true);
		assert.deepEqual(result.bodies.map(([s, e]) => cmd.slice(s, e)), ["first\nA", "second\nB"]);
		assert.equal(cmd.slice(result.end), "\nrest");
	});

	it("leaves a shell-fed body as commands, unless the caller wants it as data", () => {
		const cmd = "bash <<EOF\nfind / -name x\nEOF";
		const asCommands = consumeHeredocBodies(cmd, cmd.indexOf("\n"), [parseHeredocOpener(cmd, 5, { lineStart: 0, nonCode: [] })!], { shellFedAsData: false });
		assert.equal(asCommands.opaque, false);
		assert.equal(asCommands.bodies.length, 0);
		assert.equal(asCommands.end, cmd.indexOf("\n") + 1); // resume at the first body line

		const asData = consumeHeredocBodies(cmd, cmd.indexOf("\n"), [parseHeredocOpener(cmd, 5, { lineStart: 0, nonCode: [] })!], { shellFedAsData: true });
		assert.equal(asData.opaque, true);
		assert.equal(asData.bodies.length, 1);
	});
});

describe("isCommentStart: where `#` ends the line", () => {
	it("starts at the beginning of input and after whitespace or an operator", () => {
		assert.equal(isCommentStart("# note", 0), true);
		assert.equal(isCommentStart("git commit -m x # note", 16), true);
		assert.equal(isCommentStart("true; # note", 6), true);
		assert.equal(isCommentStart("true && # note", 8), true);
		assert.equal(isCommentStart("( # note", 2), true);
		assert.equal(isCommentStart("echo a\n# note", 7), true);
	});

	it("is part of a word when a word could not begin there", () => {
		assert.equal(isCommentStart("https://x.dev/a#anchor", 16), false);
		assert.equal(isCommentStart("FOO=bar#baz", 7), false);
		assert.equal(isCommentStart("echo x#y", 6), false);
	});
});

describe("skipQuoted: how far a quoted run reaches", () => {
	it("ends after the matching quote", () => {
		assert.deepEqual(skipQuoted("echo 'a b' c", 5), { end: 10, closed: true });
		assert.deepEqual(skipQuoted('echo "a b" c', 5), { end: 10, closed: true });
	});

	it("honours backslash escapes inside double quotes only", () => {
		// `echo "a\"b" c` — the escaped quote is inside the run, which ends at the next real one.
		assert.deepEqual(skipQuoted('echo "a\\"b" c', 5), { end: 11, closed: true });
		assert.deepEqual(skipQuoted("echo 'a\\'b' c", 5), { end: 9, closed: true });
	});

	it("reaches the end of input when the quote never closes", () => {
		const cmd = 'echo "never closed';
		assert.deepEqual(skipQuoted(cmd, 5), { end: cmd.length, closed: false });
	});
});

describe("countOutside: counting what is code", () => {
	it("skips the covered ranges", () => {
		const cmd = "a '((' b '((' c";
		assert.equal(countOutside(cmd, [], 0, cmd.length, "(("), 2);
		assert.equal(countOutside(cmd, [[2, 6]], 0, cmd.length, "(("), 1);
	});

	it("counts each occurrence once, without overlapping itself", () => {
		assert.equal(countOutside("((((", [], 0, 4, "(("), 2);
	});
});
