import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	buildTrailer,
	containsGitCommit,
	containsUnquoted,
	hasOnlyEmptyMessageLiteral,
	hasOurTrailer,
	injectGitTrailer,
	messageIsOnlyTrailer,
	splitShellCommand,
} from "./implementation.ts";

const TEST_MODEL = { name: "Claude Sonnet 4", provider: "anthropic" };
const TRAILER = buildTrailer(TEST_MODEL);

// =============================================================================
// buildTrailer
// =============================================================================

describe("buildTrailer", () => {
	it("puts the model name in the parenthetical", () => {
		assert.equal(
			buildTrailer({ name: "Claude Sonnet 4", provider: "anthropic" }),
			"Co-authored-by: AI (Pi/Claude Sonnet 4) <noreply@pi.dev>",
		);
	});

	it("keeps provider variant suffixes verbatim", () => {
		assert.equal(
			buildTrailer({ name: "Claude Opus 4.6 [1M]", provider: "anthropic-1m" }),
			"Co-authored-by: AI (Pi/Claude Opus 4.6 [1M]) <noreply@pi.dev>",
		);
	});

	it("uses the same email for every provider", () => {
		for (const provider of ["anthropic", "openai", "google", "xai", "mistral", "some-provider"]) {
			assert.match(buildTrailer({ name: "Model", provider }), /<noreply@pi\.dev>$/);
		}
	});

	it("falls back to Pi-only when there is no model", () => {
		assert.equal(buildTrailer(), "Co-authored-by: AI (Pi) <noreply@pi.dev>");
		assert.equal(buildTrailer(undefined), "Co-authored-by: AI (Pi) <noreply@pi.dev>");
	});

	it("keeps the stable prefix every tooling grep depends on", () => {
		assert.match(buildTrailer(), /^Co-authored-by: AI\b/);
		assert.match(buildTrailer(TEST_MODEL), /^Co-authored-by: AI\b/);
		assert.match(buildTrailer({ name: "Custom", provider: "unknown" }), /^Co-authored-by: AI\b/);
	});
});

// =============================================================================
// hasOurTrailer — the only thing that stops the injection
// =============================================================================

describe("hasOurTrailer", () => {
	it("recognises its own trailer in any casing, flag or message body", () => {
		for (const cmd of [
			`git commit --trailer "${TRAILER}"`,
			'git commit --trailer "Co-authored-by: AI (Pi) <noreply@pi.dev>"',
			'git commit --trailer="Co-authored-by: AI (Pi/GPT-9) <noreply@pi.dev>"',
			'git commit --trailer "CO-AUTHORED-BY: AI (Pi/Whatever) <noreply@pi.dev>"',
			`git commit -m "subject\\n\\nbody" --trailer "${TRAILER}" && git push`,
			// A real line of a message the command carries with it, in both the
			// quoting styles an agent writes messages in.
			'git commit -m "subject\n\n' + TRAILER + '"',
			"git commit -m $'subject\n\n" + TRAILER + "'",
			`cat > m.txt <<'MSGEOF'\nsubject\n\n${TRAILER}\nMSGEOF\ngit commit -F m.txt`,
			// Whitespace inside the closing quote and after it. The second one is
			// the case that keeps the `\\s` in the line regex honest: an unescaped
			// `\s` in a template literal silently means the letter s, and only a
			// space *after* the quote notices.
			`git commit -m "subject\n\n${TRAILER}  "`,
			`cat > m.txt <<'MSGEOF'\nsubject\n\n${TRAILER}"  \nMSGEOF\ngit commit -F m.txt`,
		]) {
			assert.equal(hasOurTrailer(cmd), true, cmd);
		}
	});

	it("refuses to mistake a lookalike, a human or prose for its own trailer", () => {
		for (const cmd of [
			// The shape that actually ate twelve commits.
			'git commit -F m.txt --trailer "Co-authored-by: AI"',
			'git commit -m "fix" --trailer "Co-authored-by: AI (Pi)"',
			// Right prefix, somebody else's address.
			'git commit -m "fix" --trailer "Co-authored-by: AI (Pi/x) <noreply@example.com>"',
			'git commit -m "fix" --trailer "Co-authored-by: Human <h@example.com>"',
			// A sentence that happens to contain the trailer, not a trailer line.
			'git commit -m "Adds the extension: it writes Co-authored-by: AI (Pi/m) <noreply@pi.dev> for you"',
			// A literal backslash-n inside the -m is two characters, so this is one
			// line: not a trailer, and git would not read one out of it either.
			'git commit -m "subject\\n\\n' + TRAILER + '"',
			'git commit -m "fix bug"',
			'git commit -m "co-authored"',
		]) {
			assert.equal(hasOurTrailer(cmd), false, cmd);
		}
	});

	it("answers the same way twice — the matcher is not sticky", () => {
		const cmd = `git commit -m "x" --trailer "${TRAILER}"`;
		assert.equal(hasOurTrailer(cmd), true);
		assert.equal(hasOurTrailer(cmd), true, "a global regex would alternate here");
	});
});

// =============================================================================
// splitShellCommand
// =============================================================================

describe("splitShellCommand", () => {
	it("returns a single segment for a simple command", () => {
		assert.deepEqual(splitShellCommand("git commit -m 'x'"), ["git commit -m 'x'"]);
	});

	it("splits on && with surrounding whitespace absorbed into the separator", () => {
		assert.deepEqual(splitShellCommand('git add -A && git commit -m "x"'), [
			"git add -A",
			" && ",
			'git commit -m "x"',
		]);
	});

	it("splits on ||, |, ; and newline", () => {
		assert.deepEqual(splitShellCommand("a || b"), ["a", " || ", "b"]);
		assert.deepEqual(splitShellCommand("a | b"), ["a", " | ", "b"]);
		assert.deepEqual(splitShellCommand("a; b"), ["a", "; ", "b"]);
		assert.deepEqual(splitShellCommand("a\nb"), ["a", "\n", "b"]);
	});

	it("distinguishes || from |", () => {
		// `||` is one 2-char operator; `|` is its own 1-char operator. Splitting
		// on `|` is what keeps `git commit … | tail -5` from having --trailer
		// appended to tail.
		assert.deepEqual(splitShellCommand("a || b | c"), ["a", " || ", "b", " | ", "c"]);
	});

	it("does not split inside quoted strings", () => {
		assert.deepEqual(splitShellCommand('echo "a; b && c || d"'), ['echo "a; b && c || d"']);
		assert.deepEqual(splitShellCommand("echo 'a; b && c || d'"), ["echo 'a; b && c || d'"]);
		assert.deepEqual(splitShellCommand('echo "x | y"'), ['echo "x | y"']);
	});

	it("honours backslash escapes inside double quotes only", () => {
		// \" is escaped, so the following " does not close the string.
		assert.deepEqual(splitShellCommand('echo "a\\"; b"'), ['echo "a\\"; b"']);
		// In single quotes the \ is literal, so the next ' closes the string.
		assert.deepEqual(splitShellCommand("echo 'a\\'; b"), ["echo 'a\\'", "; ", "b"]);
	});

	it("does not split an unterminated quote", () => {
		assert.deepEqual(splitShellCommand('echo "a; b'), ['echo "a; b']);
	});

	it("handles multiple separators, and edges of the input", () => {
		assert.deepEqual(splitShellCommand("a && b || c; d\ne"), [
			"a",
			" && ",
			"b",
			" || ",
			"c",
			"; ",
			"d",
			"\n",
			"e",
		]);
		assert.deepEqual(splitShellCommand(""), [""]);
		assert.deepEqual(splitShellCommand("; a"), ["", "; ", "a"]);
		assert.deepEqual(splitShellCommand("a;"), ["a", ";", ""]);
		assert.deepEqual(splitShellCommand("a   ;\t b"), ["a", "   ;\t ", "b"]);
	});

	it("does not treat a single & as a separator", () => {
		assert.deepEqual(splitShellCommand("a & b"), ["a & b"]);
	});

	it("always reconstructs the original via join (join is the round trip)", () => {
		for (const cmd of [
			"a",
			"",
			"a && b",
			"  a  ;  b  ",
			'git commit -m "x; y"\necho done',
			'echo "a\\"b"; c',
			"git commit -m 'it'\''s here' && git push",
		]) {
			assert.equal(splitShellCommand(cmd).join(""), cmd);
		}
	});
});

// =============================================================================
// containsUnquoted
// =============================================================================

describe("containsUnquoted", () => {
	const RE = /\bgit\s+commit\b/;

	it("matches only where bash would run it", () => {
		assert.equal(containsUnquoted("git commit -m 'x'", RE), true);
		assert.equal(containsUnquoted('echo "git commit" && git commit', RE), true);
	});

	it("ignores the pattern inside quotes of either kind", () => {
		assert.equal(containsUnquoted('echo "git commit"', RE), false);
		assert.equal(containsUnquoted("echo 'git commit'", RE), false);
	});

	it("ignores the pattern entirely when there is no match", () => {
		assert.equal(containsUnquoted("git status", RE), false);
		assert.equal(containsUnquoted("", RE), false);
	});

	it("respects backslash escapes inside double quotes", () => {
		// The first " is escaped, so the whole "…" is one quoted span covering
		// the 'git commit' literal.
		assert.equal(containsUnquoted('echo "\\" git commit \\""', RE), false);
	});

	it("treats an unterminated quote as swallowing the rest", () => {
		assert.equal(containsUnquoted('echo "unterminated git commit', RE), false);
	});

	it("works with a global regex", () => {
		assert.equal(containsUnquoted("git commit here", /\bgit\s+commit\b/g), true);
	});

	it("skips zero-length matches without hanging", () => {
		assert.equal(containsUnquoted("abc", /x*/), true);
		// The lookbehind forces the match to start *after* the opening quote, so
		// the first zero-length match sits inside the quoted range. Without the
		// lastIndex guard this loop never terminates.
		assert.equal(containsUnquoted('\\"abc\\"', /(?<=\")x*/), true);
	});
});

// =============================================================================
// injectGitTrailer
// =============================================================================

describe("injectGitTrailer", () => {
	it("appends the trailer to a plain commit", () => {
		assert.equal(
			injectGitTrailer('git commit -m "fix something"', TRAILER),
			`git commit -m "fix something" --trailer "${TRAILER}"`,
		);
	});

	it("tolerates odd spacing and trailing whitespace", () => {
		assert.equal(injectGitTrailer('git  commit -m "msg"', TRAILER), `git  commit -m "msg" --trailer "${TRAILER}"`);
		assert.equal(injectGitTrailer('git commit -m "msg"   ', TRAILER), `git commit -m "msg" --trailer "${TRAILER}"`);
	});

	it("puts the trailer before a trailing comment, where bash can still read it", () => {
		// Appending at the end of the line put the flag inside the comment: the
		// command ran, git recorded no attribution, and nothing reported it.
		assert.equal(
			injectGitTrailer('git commit -qm "subject" # note to self', TRAILER),
			`git commit -qm "subject" --trailer "${TRAILER}" # note to self`,
		);
		assert.equal(
			injectGitTrailer("git commit -F - <<'EOF' # message on stdin\nsubject\nEOF", TRAILER),
			`git commit -F - <<'EOF' --trailer "${TRAILER}" # message on stdin\nsubject\nEOF`,
		);
		// A `#` inside the message is not a comment, so the trailer still goes last.
		assert.equal(
			injectGitTrailer('git commit -qm "fix #12 loudly"', TRAILER),
			`git commit -qm "fix #12 loudly" --trailer "${TRAILER}"`,
		);
	});

	it("modifies only the committing segment of a chained command", () => {
		assert.equal(
			injectGitTrailer('git add -A && git commit -m "msg"', TRAILER),
			`git add -A && git commit -m "msg" --trailer "${TRAILER}"`,
		);
		assert.equal(
			injectGitTrailer('echo hi; git commit -m "msg"', TRAILER),
			`echo hi; git commit -m "msg" --trailer "${TRAILER}"`,
		);
		assert.equal(
			injectGitTrailer('git commit -m "msg" || echo failed', TRAILER),
			`git commit -m "msg" --trailer "${TRAILER}" || echo failed`,
		);
	});

	it("leaves a command with no commit untouched", () => {
		assert.equal(injectGitTrailer("git add -A", TRAILER), "git add -A");
	});

	// --- Regressions, carried over from the extension this one replaces ---

	it("does not treat ; inside a quoted -m message as a separator", () => {
		// Bug: a `;` in the commit subject sliced the segment in half and spliced
		// the trailer into the middle of the message.
		assert.equal(
			injectGitTrailer('git commit -m "Remove X from git; canonical data lives in Y"', TRAILER),
			`git commit -m "Remove X from git; canonical data lives in Y" --trailer "${TRAILER}"`,
		);
	});

	it("does not treat && or || or | inside a quoted message as separators", () => {
		assert.equal(
			injectGitTrailer('git commit -m "fix foo && bar"', TRAILER),
			`git commit -m "fix foo && bar" --trailer "${TRAILER}"`,
		);
		assert.equal(
			injectGitTrailer('git commit -m "handle a || b case"', TRAILER),
			`git commit -m "handle a || b case" --trailer "${TRAILER}"`,
		);
		assert.equal(
			injectGitTrailer('git commit -m "feat: add | to splitter"', TRAILER),
			`git commit -m "feat: add | to splitter" --trailer "${TRAILER}"`,
		);
	});

	it("treats a newline as a separator, so cleanup commands stay clean", () => {
		// Bug: `git commit -F /tmp/m\nrm /tmp/m` appended --trailer to `rm`:
		// `rm: --trailer: No such file or directory`.
		assert.equal(
			injectGitTrailer("git commit -F /tmp/m\nrm /tmp/m", TRAILER),
			`git commit -F /tmp/m --trailer "${TRAILER}"\nrm /tmp/m`,
		);
	});

	it("appends to the commit segment, never to a piped tail/grep/head", () => {
		// Bug: the trailer landed on the last token of the whole pipeline
		// (`tail -5 --trailer …` → `unrecognized option '--trailer'`). The commit
		// still happened, silently without attribution.
		assert.equal(
			injectGitTrailer("git commit -F /tmp/msg.txt 2>&1 | tail -5", TRAILER),
			`git commit -F /tmp/msg.txt 2>&1 --trailer "${TRAILER}" | tail -5`,
		);
	});

	it("does not inject when 'git commit' appears only inside quotes", () => {
		// Bug: `node -e 'const x = "git commit"'` matched and got the trailer
		// spliced into the node script.
		assert.equal(injectGitTrailer(`node -e 'const x = "git commit"'`, TRAILER), `node -e 'const x = "git commit"'`);
		assert.equal(injectGitTrailer('rg "git commit" .', TRAILER), 'rg "git commit" .');
		assert.equal(injectGitTrailer('echo "git commit"', TRAILER), 'echo "git commit"');
	});

	it("still injects when the same command also quotes 'git commit'", () => {
		assert.equal(
			injectGitTrailer('echo "git commit" && git commit -m "msg"', TRAILER),
			`echo "git commit" && git commit -m "msg" --trailer "${TRAILER}"`,
		);
	});

	it("handles a multi-line -m message", () => {
		assert.equal(
			injectGitTrailer('git commit -m "subject\\n\\nbody"', TRAILER),
			`git commit -m "subject\\n\\nbody" --trailer "${TRAILER}"`,
		);
	});

	it("injects into an amend, which is where attribution is otherwise lost", () => {
		// The reused message is the message; git deduplicates an identical
		// trailer rather than stacking it (see the real-git tests below).
		assert.equal(
			injectGitTrailer("git commit --amend --no-edit", TRAILER),
			`git commit --amend --no-edit --trailer "${TRAILER}"`,
		);
	});
});

// =============================================================================
// git global options — the shape that made commit ba58f82 escape silently
// =============================================================================

describe("git global options before the subcommand", () => {
	it("patches a commit behind each documented option form", () => {
		for (const command of [
			// The exact shape of the real miss (repo commit ba58f82, 2026-12-29).
			'git -c user.name=n -c user.email=e commit -m "x"',
			"git -c commit.gpgsign=false commit -m x",
			"git -C /tmp commit -m x",
			"git --no-pager commit -m x",
			"git --git-dir /r/.git --work-tree /r commit -m x",
			"git --git-dir=/r/.git --work-tree=/r commit -m x",
			"git -cK=V commit -m x",
		]) {
			assert.equal(
				injectGitTrailer(command, TRAILER),
				`${command} --trailer "${TRAILER}"`,
				`${command} must carry the trailer`,
			);
			assert.equal(containsGitCommit(command), true, command);
		}
	});

	it("consumes a separate option value instead of reading it as the subcommand", () => {
		// The value of `-c` begins with the subcommand's own name here: the first
		// `commit` token is an argument, the second is what git runs. And a value
		// that only *begins* like a command must not open the gate for it.
		assert.equal(containsGitCommit("git -c commit.gpgsign=false commit -m x"), true);
		assert.equal(containsGitCommit("git -c commit.gpgsign=false status"), false);
		assert.equal(
			injectGitTrailer("git -c commit.gpgsign=false status", TRAILER),
			"git -c commit.gpgsign=false status",
		);
	});

	it("patches only the committing segment when an option-bearing chain is split", () => {
		assert.equal(
			injectGitTrailer("git add a; git -c k=v commit -m x", TRAILER),
			`git add a; git -c k=v commit -m x --trailer "${TRAILER}"`,
		);
	});

	it("does not patch a different subcommand that starts with commit", () => {
		// The old boundary regex matched `commit-tree` — `\b` is true before a
		// `-` — and the trailer it appended made git fail with `unknown option
		// 'trailer'` (exit 129, measured). A miss is allowed; breaking the
		// command is not.
		for (const command of ["git commit-tree abc -m x", "git commit-graph verify", "git commit-tree abc"]) {
			assert.equal(injectGitTrailer(command, TRAILER), command, command);
			assert.equal(containsGitCommit(command), false, command);
		}
	});

	it("accepts a quoted option value and keeps its separators quoted", () => {
		// A quoted value is an argument, not code the gate must distrust; and
		// the scanner already knows a `;` inside quotes hides nothing.
		assert.equal(
			injectGitTrailer('git -c "user.name=Mr X" commit -m y', TRAILER),
			`git -c "user.name=Mr X" commit -m y --trailer "${TRAILER}"`,
		);
		assert.equal(
			injectGitTrailer('git -c "a;b" commit -m x', TRAILER),
			`git -c "a;b" commit -m x --trailer "${TRAILER}"`,
		);
	});

	it("still refuses a git commit that exists only inside quotes", () => {
		// The span check moved from the whole match to the two command words;
		// these are the shapes that made the old whole-match check, and they
		// must stay unpatched.
		assert.equal(containsGitCommit('echo "git commit"'), false);
		// The git token inside a quoted run is data even when the trailing
		// `commit` is not: bash would run one word `git -c k`, not git.
		assert.equal(containsGitCommit('"git -c k" commit -m x'), false);
		assert.equal(containsGitCommit('rg "git -c x commit" .'), false);
		assert.equal(injectGitTrailer('echo git -c x "commit"', TRAILER), 'echo git -c x "commit"');
		assert.equal(containsGitCommit('echo "git commit -m x"'), false);
	});

	it("reads a line continuation as one command for the gate", () => {
		// Bash folds `\`+newline before it reads words, so this is one commit.
		// The injection cannot place a flag inside it — the pieces were split
		// apart — and the hook says so loudly (see hooks.test.ts).
		assert.equal(containsGitCommit("git \\\ncommit -m x"), true);
		assert.equal(injectGitTrailer("git \\\ncommit -m x", TRAILER), "git \\\ncommit -m x");
		// Without the backslash the newline separates commands: `commit` alone
		// is somebody else's program, so this stays a non-event.
		assert.equal(containsGitCommit("git\ncommit -m x"), false);
	});

	it("puts the trailer before a continuation backslash, where it stays an argument", () => {
		// Appended after the backslash, the trailer would turn `commit \`+newline
		// into `commit \ `+space: the backslash escapes a space and git takes the
		// literal space as a pathspec (real-git check below proves the join).
		assert.equal(
			injectGitTrailer('git commit -q -m x \\\n--author="A <a@b.c>"', TRAILER),
			`git commit -q -m x --trailer "${TRAILER}" \\\n--author="A <a@b.c>"`,
		);
	});
});

// =============================================================================
// hasOnlyEmptyMessageLiteral — the check that keeps git's own failure loud
// =============================================================================

describe("hasOnlyEmptyMessageLiteral", () => {
	it("is true when the only message is a blank literal", () => {
		for (const cmd of [
			'git commit -m ""',
			"git commit -m ''",
			'git commit -m "   "',
			'git commit -m "\n\n"',
			'git commit --message ""',
			'git commit -q -m ""',
			'git commit -m "" -m ""',
			'git commit --amend -m ""',
			'git add -A && git commit -m ""',
		]) {
			assert.equal(hasOnlyEmptyMessageLiteral(cmd), true, cmd);
		}
	});

	it("is false when any message literal carries content", () => {
		for (const cmd of ['git commit -m "subject"', 'git commit -m "" -m "body"', 'git commit -m "a" -m "b"']) {
			assert.equal(hasOnlyEmptyMessageLiteral(cmd), false, cmd);
		}
	});

	it("is false when the message is not a literal it can read", () => {
		// "unknown" means do not refuse: patching proceeds and tool_result checks.
		for (const cmd of [
			'git commit -m "$MSG"',
			"git commit -m $'subject'",
			"git commit -F -",
			"git commit -F msg.txt",
			"git commit --amend --no-edit",
			"git commit",
			'git commit -m "x" && git push',
		]) {
			assert.equal(hasOnlyEmptyMessageLiteral(cmd), false, cmd);
		}
	});

	it("is false when another message source accompanies the blank literal", () => {
		for (const cmd of ['git commit -F - -m ""', 'git commit -c HEAD~1 -m ""', 'git commit --reuse-message=HEAD~1 -m ""']) {
			assert.equal(hasOnlyEmptyMessageLiteral(cmd), false, cmd);
		}
	});

	it("reads flags after `git commit`, not the config options before it", () => {
		// -c before commit is configuration; after it, "reedit this message".
		assert.equal(hasOnlyEmptyMessageLiteral('git commit -c HEAD~1 -m ""'), false);
		// And a -m belonging to another command in the chain is not this commit's.
		assert.equal(hasOnlyEmptyMessageLiteral('git commit -m "" && echo -m "unrelated"'), true);
	});

	it("sees the empty literal through global options before the subcommand", () => {
		// The gate reaches these commits now; the refusal must reach them too.
		assert.equal(hasOnlyEmptyMessageLiteral('git -c k=v commit -m ""'), true);
		assert.equal(hasOnlyEmptyMessageLiteral('git -C /repo --no-pager commit -m ""'), true);
		// A commit-tree never gets patched at all, empty literal or not.
		assert.equal(hasOnlyEmptyMessageLiteral('git commit-tree abc -m ""'), false);
	});

	it("does not mistake a -m inside a quoted argument for a message flag", () => {
		assert.equal(hasOnlyEmptyMessageLiteral('echo "git commit -m \\"\\""'), false);
	});
});

// =============================================================================
// messageIsOnlyTrailer — the shape that means the author's message was empty
// =============================================================================

describe("messageIsOnlyTrailer", () => {
	it("is true when nothing but the trailer remains", () => {
		assert.equal(messageIsOnlyTrailer(`${TRAILER}\n`), true);
		assert.equal(messageIsOnlyTrailer(`\n\n${TRAILER}\n\n`), true);
		assert.equal(messageIsOnlyTrailer("Co-authored-by: AI (Pi) <noreply@pi.dev>\n"), true);
		assert.equal(messageIsOnlyTrailer(""), true, "an empty message is not a message");
	});

	it("is true when nothing but somebody else's attribution remains", () => {
		// Since a lookalike no longer stops the patching, the empty message that
		// --trailer rescues can be recorded under another tool's name too. The
		// check is about there being no subject, not about whose trailer it is.
		assert.equal(messageIsOnlyTrailer("Co-authored-by: Human <h@example.com>\n"), true);
		assert.equal(messageIsOnlyTrailer("Co-authored-by: AI (GPT) <h@example.com>\n"), true);
		assert.equal(messageIsOnlyTrailer("Co-authored-by: AI\n"), true, "the lookalike on its own");
		assert.equal(messageIsOnlyTrailer(`Co-authored-by: AI\n${TRAILER}\n`), true, "theirs beside ours");
	});

	it("is false once any content is there", () => {
		assert.equal(messageIsOnlyTrailer(`fix: the bug\n\n${TRAILER}\n`), false);
		assert.equal(messageIsOnlyTrailer("subject only\n"), false);
		assert.equal(messageIsOnlyTrailer("subject\n\nCo-authored-by: Human <h@example.com>\n"), false);
		assert.equal(messageIsOnlyTrailer("Co-authored-by\n"), false, "not a trailer line at all");
	});
});

// =============================================================================
// Real git: the point of the extension, not just the string surgery
// =============================================================================

function gitAvailable(): boolean {
	try {
		execFileSync("git", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function makeRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "co-authored-by-ai-"));
	const run = (cmd: string) => execFileSync("bash", ["-c", cmd], { cwd: dir, env: gitEnv(), stdio: "ignore" });
	run("git init -q . && mkdir -p dir && echo hi > dir/file.txt && git add dir");
	return dir;
}

function gitEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		GIT_AUTHOR_NAME: "T",
		GIT_AUTHOR_EMAIL: "t@example.com",
		GIT_COMMITTER_NAME: "T",
		GIT_COMMITTER_EMAIL: "t@example.com",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		HOME: tmpdir(),
	};
}

function commitMessage(dir: string): string {
	return execFileSync("git", ["log", "-1", "--format=%B"], { cwd: dir, env: gitEnv(), encoding: "utf8" });
}

function runIn(dir: string, command: string): void {
	execFileSync("bash", ["-c", command], { cwd: dir, env: gitEnv(), stdio: "ignore" });
}

const git = gitAvailable();
const repoDirs: string[] = [];

// =============================================================================
// Here-documents
// =============================================================================

describe("here-documents", () => {
	const RE = /\bgit\s+commit\b/;
	const patched = (cmd: string) => injectGitTrailer(cmd, TRAILER);

	it("leaves a Python script fed through a here-document alone (the Nov 25 2026 incident)", () => {
		// The exact command that broke: a `\'` inside a single-quoted Python
		// string flipped the shell quote tracking, and a later `git commit` inside
		// a Python string got `--trailer` pasted into the script.
		const cmd = readFileSync(new URL("./fixtures/python-heredoc-2026-11-25.sh", import.meta.url), "utf-8").replace(/\n$/, "");
		assert.equal(containsUnquoted(cmd, RE), false);
		assert.equal(patched(cmd), cmd);
		assert.equal(splitShellCommand(cmd).join(""), cmd);
	});

	it("treats the body as data whatever the tag quoting", () => {
		for (const open of ["<<'EOF'", '<<"EOF"', "<<EOF", "<< EOF", "<<\\EOF", "<<E'O'F"]) {
			const cmd = `cat > notes.md ${open}\nthen git commit -qm done\nEOF`;
			assert.equal(containsUnquoted(cmd, RE), false, open);
			assert.equal(patched(cmd), cmd, open);
		}
	});

	it("keeps an unbalanced quote in the body from leaking into the commands after it", () => {
		const cmd = "cat > n.md <<'EOF'\nit's done\nEOF\ngit commit -m \"x\"";
		assert.equal(patched(cmd), `cat > n.md <<'EOF'\nit's done\nEOF\ngit commit -m "x" --trailer "${TRAILER}"`);
	});

	it("patches a real commit after the body", () => {
		const cmd = "cat > m.txt <<'EOF'\nsubject; with && operators\nEOF\ngit commit -F m.txt";
		assert.equal(patched(cmd), `${cmd} --trailer "${TRAILER}"`);
	});

	it("patches the commit that reads the here-document on its opening line", () => {
		const cmd = "git commit -F - <<'EOF'\nsubject: it's done; git commit later\nEOF";
		assert.equal(
			patched(cmd),
			`git commit -F - <<'EOF' --trailer "${TRAILER}"\nsubject: it's done; git commit later\nEOF`,
		);
	});

	it("puts the body inside the separator, never in a segment", () => {
		assert.deepEqual(splitShellCommand("cat <<EOF\na; b\nEOF\nls"), ["cat <<EOF", "\na; b\nEOF\n", "ls"]);
		assert.deepEqual(splitShellCommand("cat <<EOF; ls\nbody\nEOF\npwd"), ["cat <<EOF", "; ", "ls", "\nbody\nEOF\n", "pwd"]);
	});

	it("strips leading tabs from the terminator for <<-", () => {
		const cmd = "cat <<-EOF\n\tgit commit -m x\n\tEOF\ngit status";
		assert.equal(containsUnquoted(cmd, RE), false);
		assert.equal(patched(cmd), cmd);
		// Without the dash, a tab-indented tag is body, so the body runs to the end.
		const plain = "cat <<EOF\n\tEOF\ngit commit -m x";
		assert.equal(patched(plain), plain);
	});

	it("reads an unterminated body to the end, as bash does", () => {
		const cmd = "cat <<EOF\nx\ngit commit -m y";
		assert.equal(patched(cmd), cmd);
	});

	it("handles two here-documents opened on one line", () => {
		const cmd = "cat <<A <<B\nfoo\nA\ngit commit -m inside\nB\ngit commit -m real";
		assert.equal(
			patched(cmd),
			`cat <<A <<B\nfoo\nA\ngit commit -m inside\nB\ngit commit -m real --trailer "${TRAILER}"`,
		);
	});

	it("scans the body as commands when a shell runs it", () => {
		for (const open of ["bash <<'EOF'", "sh -s <<EOF", "/bin/bash -e <<EOF", "FOO=1 zsh <<EOF", "cat <<EOF | bash"]) {
			const cmd = `${open}\ngit commit -m x\nEOF`;
			assert.equal(patched(cmd), `${open}\ngit commit -m x --trailer "${TRAILER}"\nEOF`, open);
		}
	});

	it("treats a shell with -c or a script file as reading data on stdin", () => {
		for (const open of ["bash -c 'cat' <<EOF", "bash script.sh <<EOF"]) {
			const cmd = `${open}\ngit commit -m x\nEOF`;
			assert.equal(patched(cmd), cmd, open);
		}
	});

	it("does not mistake shifts or here-strings for here-documents", () => {
		for (const first of ["echo $((1<<2))", "((x<<=1))", "cat <<< 'x'", "cat <<<EOF"]) {
			const cmd = `${first}\ngit commit -m y`;
			assert.equal(patched(cmd), `${cmd} --trailer "${TRAILER}"`, first);
		}
	});

	it("does not start a here-document at a tag mentioned in a comment", () => {
		// The shape a comment must not create: prose holding `<<WORD` would open a
		// document whose body runs to the end of input, so the commit on the next
		// line stops being a command and silently loses its attribution.
		const cmd = '# rename it to <<HERE later\ngit commit -qm "x"';
		assert.equal(containsUnquoted(cmd, RE), true);
		assert.equal(patched(cmd), `${cmd} --trailer "${TRAILER}"`);
		assert.equal(splitShellCommand(cmd).join(""), cmd);
	});

	it("keeps a comment on its own line, so operators inside it are not separators", () => {
		assert.deepEqual(splitShellCommand('echo a # b && c\ngit commit -qm "x"'), [
			"echo a # b && c",
			"\n",
			'git commit -qm "x"',
		]);
		assert.equal(containsUnquoted("# just mention a git commit here\nls", RE), false);
	});

	it("reads # as a comment only where a word can begin", () => {
		// A `#` inside a word is part of the word; a `#` inside quotes is text.
		assert.equal(patched('curl -s https://x.example/a#frag && git commit -qm linked'), `curl -s https://x.example/a#frag && git commit -qm linked --trailer "${TRAILER}"`);
		assert.equal(patched('git commit -qm "fix #12 and <<KEEP later"'), `git commit -qm "fix #12 and <<KEEP later" --trailer "${TRAILER}"`);
		assert.equal(patched('FOO=#bar git commit -qm "hash in a value"'), `FOO=#bar git commit -qm "hash in a value" --trailer "${TRAILER}"`);
	});

	it("does not let a quoted (( cancel a real here-document", () => {
		// `((` inside quotes is data, not an open arithmetic context, so the body
		// below is still the body of the here-document and not a command.
		const cmd = 'git commit -q -m "((wip" <<\'MSG\'\ngit commit -qm inner\nMSG';
		assert.equal(
			patched(cmd),
				`git commit -q -m "((wip" <<'MSG' --trailer "${TRAILER}"\ngit commit -qm inner\nMSG`,
			);
		assert.equal(containsUnquoted("env A='((' tee note.txt <<'EOF'\nthen git commit -qm done\nEOF", RE), false);
	});

	it("counts a shift next to a process substitution as arithmetic still", () => {
		const cmd = "echo $((1<<2)) <(echo x) <<'EOF'\nthen git commit -qm done\nEOF";
		assert.equal(containsUnquoted(cmd, RE), false);
		assert.equal(patched(cmd), cmd);
	});

	it("still reconstructs every command exactly", () => {
		for (const cmd of [
			"cat <<EOF\na\nEOF",
			"cat <<EOF\na\nEOF\n",
			"cat <<EOF\n",
			"cat <<EOF",
			"cat <<-'X' | wc -l\n\t1\n\tX\n  ls  ;  pwd",
			"bash <<EOF\nls; pwd\nEOF\n",
			"# c <<A\nls\n",
		]) {
			assert.equal(splitShellCommand(cmd).join(""), cmd, JSON.stringify(cmd));
		}
	});
});

describe("real git runs the patched command", { skip: git ? false : "git is not installed" }, () => {
	const trailerCount = (message: string) => message.split(/\n/).filter((line) => /^co-authored-by:/i.test(line)).length;

	// Every case feeds the *patched* command through bash, so the assertion is
	// about what git recorded, not about what the string manipulation produced.
	const commit = (raw: string): { dir: string; message: string } => {
		const dir = makeRepo();
		repoDirs.push(dir);
		runIn(dir, injectGitTrailer(raw, TRAILER));
		return { dir, message: commitMessage(dir) };
	};

	it("records exactly one trailer", () => {
		const { message } = commit('git commit -q -m "fix: the bug"');
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("attributes a commit behind git global options", () => {
		// The patched `-c` command must not just look right: git parses
		// global options before the subcommand and `--trailer` after it, and
		// this is the only proof the produced command is a valid one.
		const { message } = commit('git -c user.name=n -c user.email=e commit -q -m "with options"');
		assert.ok(message.startsWith("with options\n"), message);
		assert.equal(trailerCount(message), 1, message);
	});

	it("attributes a commit whose continued line carries more flags", () => {
		// The trailer before the backslash: after it, `\ ` would hand git a
		// literal-space pathspec and the commit would fail. The author proves
		// bash joined the continued argument into the same git invocation.
		const { dir, message } = commit('git commit -q -m "continued across a newline" \\\n--author="A <a@b.c>"');
		assert.ok(message.startsWith("continued across a newline\n"), message);
		assert.equal(trailerCount(message), 1, message);
		const author = execFileSync("git", ["log", "-1", "--format=%ae"], { cwd: dir, env: gitEnv(), encoding: "utf8" }).trim();
		assert.equal(author, "a@b.c", "the continued flag reached git, not a pathspec error");
	});

	it("keeps a here-document message intact and attributes the commit that reads it", () => {
		const { message } = commit("cat > m.txt <<'EOF'\nsubject: it's done; run git commit -m later\nEOF\ngit commit -q -F m.txt");
		assert.ok(message.startsWith("subject: it's done; run git commit -m later\n"), message);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("attributes a commit that follows a comment naming a here-document tag", () => {
		// A scanner that read `<<HERE` in the comment as an opening would treat the
		// rest as a body, the commit would stop being a command, and nothing here
		// would complain: attribution would just be missing.
		const { message } = commit('# rewrite with <<HERE style later\ngit commit -q -m "comment first"');
		assert.ok(message.startsWith("comment first\n"), message);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("attributes a commit whose line ends in a comment", () => {
		const { message } = commit('git commit -q -m "noted" # remembered at the same time');
		assert.ok(message.startsWith("noted\n"), message);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("attributes a here-document commit that carries a comment", () => {
		const { message } = commit("git commit -q -F - <<'MSG' # message on stdin\nsubject line\nMSG");
		assert.ok(message.startsWith("subject line\n"), message);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("attributes a quoted (( commit whose here-document body mentions another commit", () => {
		const { dir, message } = commit('git commit -q -m "((wip" <<\'MSG\'\ngit commit -qm inner\nMSG');
		assert.ok(message.startsWith("((wip\n"), message);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
		// The body was stdin, not a script: nothing in it ran, so the repository
		// has exactly the one commit.
		const count = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: dir, env: gitEnv(), encoding: "utf8" }).trim();
		assert.equal(count, "1");
	});

	it("attributes a commit that bash runs from a here-document", () => {
		const { message } = commit("bash <<'EOF'\ngit commit -q -m \"from bash\"\nEOF");
		assert.ok(message.startsWith("from bash\n"), message);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("adds its trailer beside the lookalike an agent wrote, keeping both", () => {
		// The regression, through real git. Twelve commits of a real session
		// carried `--trailer "Co-authored-by: AI"` from the agent itself, and the
		// old guard obeyed it; this is the command shape that was typed, a
		// here-document message file and then the commit reading it.
		const raw =
			"cat > m.txt <<'MSGEOF'\nFix rollover: carried items died after one day\n\n" +
			"The rollover wrote unfinished work into a section.\nMSGEOF\n" +
			'git add -A && git commit -q -F m.txt --trailer "Co-authored-by: AI"';
		const { message } = commit(raw);
		assert.match(message, /^Fix rollover: carried items died after one day$/m, "subject intact");
		assert.match(message, /^The rollover wrote unfinished work into a section\.$/m, "body intact");
		assert.ok(message.includes(TRAILER), message);
		assert.match(message, /^Co-authored-by: AI$/m, "the agent's own line is kept, not rewritten");
		assert.equal(trailerCount(message), 2, "different values, so git records both attributions");
	});

	it("does not stack a second copy when the message already carries ours", () => {
		// Why `hasOurTrailer` standing down is a courtesy and not load-bearing:
		// git's addIfDifferent dedups the identical value, so a patched command
		// whose message file already had this exact trailer still yields one.
		const { message } = commit(`git commit -q -m $'subject\\n\\n${TRAILER}'`);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1, message);
	});

	it("keeps a message whose text contains shell operators byte for byte", () => {
		// The subject contains ; && || and a | — all of which the splitter must
		// treat as message text, and all of which must survive the shell.
		const { message } = commit('git commit -q -m "split a; keep b && c || d | e"');
		assert.match(message, /^split a; keep b && c \|\| d \| e$/m);
		assert.equal(trailerCount(message), 1);
	});

	it("records one trailer when an amend re-runs the injection", () => {
		// This is why the --amend --no-edit skip was dropped: git's trailer
		// handling is addIfDifferent, so amending an attributed commit keeps one
		// trailer instead of stacking a second copy.
		const dir = makeRepo();
		repoDirs.push(dir);
		runIn(dir, injectGitTrailer('git commit -q -m "subject"', TRAILER));
		runIn(dir, injectGitTrailer("git commit -q --amend --no-edit", TRAILER));
		runIn(dir, injectGitTrailer("git commit -q --amend --no-edit", TRAILER));
		const message = commitMessage(dir);
		assert.equal(trailerCount(message), 1, message);
		assert.ok(message.includes(TRAILER));
	});

	it("does not touch the cleanup command after a newline", () => {
		const dir = makeRepo();
		repoDirs.push(dir);
		// A trailing rm that would have failed loudly had --trailer landed on it.
		runIn(dir, injectGitTrailer('git commit -q -m "msg"\ntouch marker', TRAILER));
		assert.ok(existsSync(join(dir, "marker")), "the command after the newline still ran");
		assert.equal(trailerCount(commitMessage(dir)), 1);
	});

	it("appends to a human trailer rather than replacing it", () => {
		// $'…' so the message really spans lines (a literal \n would stay literal).
		const { message } = commit(`git commit -q -m $'subject\n\nSigned-off-by: Human <h@example.com>'`);
		assert.match(message, /^Signed-off-by: Human <h@example\.com>$/m);
		assert.ok(message.includes(TRAILER), message);
		assert.equal(trailerCount(message), 1);
	});

	it("rescues a commit that had no message at all, which is how a typo becomes a commit", () => {
		// Measured, not hypothetical: this extension shipped into a live session
		// where `git commit -F - <<'EOF'` was typed with no here-document body.
		// Unpatched, git aborts an empty message with exit 1 and the author sees
		// the mistake. Patched, the trailer *is* a message: git exits 0 and the
		// entire commit message is the trailer line. Stdin is not visible to a
		// tool_call hook, so nothing here can detect it at patch time — hence a
		// test that pins the asymmetry instead of a guard that cannot exist.
		const empty = `printf '' | `;
		const failing = makeRepo();
		repoDirs.push(failing);
		assert.throws(
			() => runIn(failing, `${empty}git commit -q -F -`),
			(err: unknown) => (err as { status?: number }).status === 1,
			"an empty message must fail loudly when the extension is not involved",
		);
		assert.throws(() => commitMessage(failing), "and it really did not commit");

		const rescued = makeRepo();
		repoDirs.push(rescued);
		runIn(rescued, empty + injectGitTrailer("git commit -q -F -", TRAILER));
		assert.equal(commitMessage(rescued).trim(), TRAILER, "the trailer became the whole message");
	});

	it("rescues the dynamic empty message, which no patch-time check can see", () => {
		// The shape agents really write: assemble a message, then commit it. When
		// the assembly yields nothing, git's empty-message check is the only thing
		// between a typo and a commit, and --trailer disables it. Prevention at
		// tool_call cannot help here (-m "$MSG" is not readable), so the
		// tool_result hook is what puts the failure back (see hooks.test.ts).
		const raw = 'git commit -q -m "$MSG"';
		const unpatched = makeRepo();
		repoDirs.push(unpatched);
		assert.throws(
			() => runIn(unpatched, `MSG=""; ${raw}`),
			(err: unknown) => (err as { status?: number }).status === 1,
			"git catches the empty variable on its own when the extension stays out of it",
		);

		const patched = makeRepo();
		repoDirs.push(patched);
		runIn(patched, `MSG=""; ${injectGitTrailer(raw, TRAILER)}`);
		assert.equal(commitMessage(patched).trim(), TRAILER);
	});
});

after(() => {
	for (const dir of repoDirs) rmSync(dir, { recursive: true, force: true });
});
