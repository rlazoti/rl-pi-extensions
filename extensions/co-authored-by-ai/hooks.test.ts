/**
 * The Pi adapter: what the two hooks patch, refuse, and report.
 *
 * `implementation.test.ts` holds the string machinery and the real-git runs;
 * this file drives the extension through its own registration surface with a
 * fake Pi, because the interesting behaviour is a *sequence*: tool_call decides
 * to patch, tool_result decides what to say about the commit that resulted.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import factory, { buildTrailer, hasOnlyEmptyMessageLiteral, messageIsOnlyTrailer } from "./implementation.ts";

const TEST_MODEL = { name: "Claude Sonnet 4", provider: "anthropic" };
const TRAILER = buildTrailer(TEST_MODEL);
const FALLBACK_TRAILER = buildTrailer();

// --- fake Pi ---------------------------------------------------------------

interface FakeGit {
	/** What `git rev-parse --verify --quiet HEAD` answers (undefined/null = unborn HEAD). */
	headBefore?: string | null;
	/** The sha `git log -1` reports afterwards. */
	headAfter?: string | null;
	/** The body that comes back with it. */
	message?: string;
	/** exec throws (git missing, aborted, sandboxed). */
	failExec?: boolean;
	/** `git log` exits non-zero (not a repository). */
	failLog?: boolean;
}

interface FakeCtx {
	model: unknown;
	cwd: string;
	ui: { notify(message: string, type?: string): void };
}

type Handler = (event: Record<string, unknown>, ctx: FakeCtx) => Promise<unknown> | unknown;

function makePi(git: FakeGit = {}, model: unknown = TEST_MODEL) {
	const handlers = new Map<string, Handler>();
	const execs: string[][] = [];
	const notes: { message: string; type?: string }[] = [];
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
		async exec(command: string, args: string[]) {
			execs.push([command, ...args]);
			if (git.failExec) throw new Error("spawn git ENOENT");
			if (args[0] === "rev-parse") {
				return {
					code: git.headBefore ? 0 : 1,
					stdout: git.headBefore ? `${git.headBefore}\n` : "",
					stderr: "",
					killed: false,
				};
			}
			if (args[0] === "log") {
				if (git.failLog || !git.headAfter) {
					return { code: 128, stdout: "", stderr: "fatal: bad default revision 'HEAD'", killed: false };
				}
				return { code: 0, stdout: `${git.headAfter}\n${git.message ?? ""}`, stderr: "", killed: false };
			}
			return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}`, killed: false };
		},
	};
	factory(pi as never);

	const ctx: FakeCtx = {
		model,
		cwd: "/repo",
		ui: { notify: (message: string, type?: string) => notes.push({ message, type }) },
	};

	const call = async (command: string | undefined, overrides: { toolCallId?: string; toolName?: string } = {}) => {
		const event: Record<string, unknown> = {
			type: "tool_call",
			toolCallId: overrides.toolCallId ?? "call-1",
			toolName: overrides.toolName ?? "bash",
			input: { command },
		};
		await handlers.get("tool_call")!(event, ctx as never);
		return (event.input as { command?: string }).command;
	};

	const finish = async (
		overrides: { toolCallId?: string; isError?: boolean; content?: Record<string, unknown>[] } = {},
	) => {
		const event: Record<string, unknown> = {
			type: "tool_result",
			toolCallId: overrides.toolCallId ?? "call-1",
			toolName: "bash",
			isError: overrides.isError ?? false,
			content: overrides.content ?? [{ type: "text", text: "[main 1a2b3c4] 1 file changed" }],
			structuredContent: undefined,
		};
		return (await handlers.get("tool_result")!(event, ctx as never)) as
			| { content?: { type: string; text: string }[] }
			| undefined;
	};

	return { handlers, execs, notes, call, finish };
}

// =============================================================================
// tool_call: what gets patched
// =============================================================================

describe("tool_call patches commits", () => {
	it("registers both hooks", async () => {
		const pi = makePi();
		assert.ok(pi.handlers.has("tool_call"), "patches the command before it runs");
		assert.ok(pi.handlers.has("tool_result"), "checks what the commit recorded");
	});

	it("leaves commands it is not about", async () => {
		for (const command of [
			"",
			undefined,
			"git push origin main",
			"git status",
			"git add -A && git push",
			'echo "commit this" && git log',
		]) {
			const pi = makePi();
			assert.equal(await pi.call(command), command);
			assert.deepEqual(pi.notes, [], "nothing to report about a command it ignored");
		}
	});

	it("ignores non-bash tool calls that mention a command", async () => {
		const pi = makePi();
		const command = 'git commit -m "x"';
		assert.equal(await pi.call(command, { toolName: "read" }), command);
	});

	it("leaves a commit that already names Pi", async () => {
		for (const command of [
			`git commit -m "x" --trailer "${TRAILER}"`,
			`git commit -m "x" --trailer "${FALLBACK_TRAILER}"`,
			// Named by a different model — an amend from another session, or a
			// previous version of this extension. Still attributed; still not ours
			// to add a second copy to.
			'git commit --amend --no-edit --trailer "Co-authored-by: AI (Pi/GPT-9) <noreply@pi.dev>"',
			// Already in the message it is carrying, as a line.
			`git commit -m "subject\n\n${TRAILER}"`,
			`cat > m.txt <<'MSGEOF'\nsubject\n\n${TRAILER}\nMSGEOF\ngit commit -F m.txt`,
		]) {
			const pi = makePi();
			assert.equal(await pi.call(command), command, command);
			assert.deepEqual(pi.notes, []);
			assert.deepEqual(pi.execs, [], "and it does not go near git for a commit it did not touch");
		}
	});

	it("adds its trailer beside a lookalike's or a human's, rather than obeying it", async () => {
		// Every one of these used to be left alone, which is the bug: `/co-authored-by:/i`
		// read any mention of the words as "already attributed". A lookalike names
		// neither a person nor a model, so it is not attribution, and a human
		// trailer is somebody else's true contribution beside ours.
		for (const command of [
			'git commit -m "x" --trailer "Co-authored-by: AI"',
			'git commit -m "x" --trailer "Co-authored-by: Human <h@example.com>"',
			'git commit -m "fix\\n\\nCO-AUTHORED-BY: someone"',
			'git commit -m "fix\\n\\nCo-Authored-By: someone <noreply@test.com>"',
			'git commit -m "Adds the extension: it writes Co-authored-by: AI (Pi/m) <noreply@pi.dev> for you"',
		]) {
			const pi = makePi();
			const patched = await pi.call(command);
			assert.ok(patched?.endsWith(`--trailer "${TRAILER}"`), `${command}\n  became: ${patched}`);
		}
	});

	it("patches the command that really lost the trailer, verbatim shape", async () => {
		// Twelve commits of a real session, typed this way: the message assembled
		// into a file by a here-document, then committed with the agent's own
		// `--trailer "Co-authored-by: AI"` already on it. The old guard saw those
		// words and stood down; every one of those commits named no model.
		const recorded =
			"cd /repo && cat > /tmp/m.txt <<'MSGEOF'\nFix rollover: carried items died after one day\n\n" +
			"The rollover wrote unfinished work into a section.\nMSGEOF\n" +
			'git add -A && git commit -F /tmp/m.txt --trailer "Co-authored-by: AI" --quiet; rm -f /tmp/m.txt';
		const pi = makePi();
		assert.equal(
			await pi.call(recorded),
			recorded.replace(
				'"Co-authored-by: AI" --quiet',
				`"Co-authored-by: AI" --quiet --trailer "${TRAILER}"`,
			),
			"the trailer joins the commit segment, after the flags, and nothing else moves",
		);
	});

	it("names the model that made the commit, or just Pi", async () => {
		const named = makePi({}, TEST_MODEL);
		assert.equal(
			await named.call('git commit -m "hello"'),
			`git commit -m "hello" --trailer "${TRAILER}"`,
		);
		const unnamed = makePi({}, null); // null = no model selected; undefined would take the default
		assert.equal(
			await unnamed.call('git commit -m "hello"'),
			`git commit -m "hello" --trailer "${FALLBACK_TRAILER}"`,
		);
	});

	it("injects into an amend of any shape, including --amend --no-edit", async () => {
		for (const command of [
			'git commit --amend -m "fix"',
			"git commit --amend --no-edit",
			"git commit -q --amend --no-edit",
		]) {
			const pi = makePi();
			assert.match((await pi.call(command)) ?? "", /--trailer "/);
		}
	});

	it("keeps quoted punctuation and newline cleanup intact while injecting", async () => {
		const pi = makePi();
		assert.equal(
			await pi.call('git commit -m "fix bug; clean up comment"'),
			`git commit -m "fix bug; clean up comment" --trailer "${TRAILER}"`,
		);
		assert.equal(
			await pi.call("git commit -F /tmp/msg.txt\nrm /tmp/msg.txt"),
			`git commit -F /tmp/msg.txt --trailer "${TRAILER}"\nrm /tmp/msg.txt`,
		);
	});

	it("patches a commit behind git global options — the silent miss that shipped as ba58f82", async () => {
		// The real command (`git -c user.name=n -c user.email=e commit …`)
		// matched nothing, patched nothing, and said nothing. A miss that is
		// possible must be patched; one that is not must be at least loud.
		for (const command of [
			'git -c user.name=n -c user.email=e commit -m "x"',
			"git -c commit.gpgsign=false commit -m x",
			"git -C /repo commit -m x",
			"git --no-pager commit -m x",
			"git --git-dir=/r/.git --work-tree=/r commit -m x",
		]) {
			const pi = makePi();
			const patched = await pi.call(command);
			assert.ok(patched?.endsWith(`--trailer "${TRAILER}"`), `${command}\n  became: ${patched}`);
			assert.deepEqual(pi.notes, [], "patching a known commit needs no announcement");
		}
		// The chain patched only its commit segment: the trailer sits on the
		// second segment, so the add segment is byte-identical.
		const pi = makePi();
		assert.equal(
			await pi.call("git add a; git -c k=v commit -m x"),
			`git add a; git -c k=v commit -m x --trailer "${TRAILER}"`,
		);
	});

	it("leaves git commit-tree unpatched and silent", async () => {
		// commit-tree takes no --trailer (git answers `unknown option 'trailer'`,
		// exit 129), and it is not a subcommand this extension owes anything to.
		const pi = makePi();
		const command = "git commit-tree abc -m x";
		assert.equal(await pi.call(command), command);
		assert.deepEqual(pi.notes, [], "a non-commit is not worth a warning");
		assert.deepEqual(pi.execs, [], "and it does not go near git for one");
	});

	it("warns exactly once when a real commit has nothing injectable", async () => {
		// A line continuation makes `git \`+newline+`commit` one bash command —
		// the gate sees it — but the split pieces take no appended flag, so the
		// only honest answer left is the warning. The commit must not be
		// recorded for the after-the-fact check either: nothing was patched.
		const pi = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: `subject\n\n${TRAILER}\n` });
		const command = "git \\\ncommit -m x";
		assert.equal(await pi.call(command), command, "the command reaches bash unchanged");
		assert.equal(pi.notes.length, 1, "the miss is loud, once");
		assert.equal(pi.notes[0]!.type, "warning");
		assert.match(pi.notes[0]!.message, /could not add --trailer/);
		assert.match(pi.notes[0]!.message, /co-authored-by-ai/);
		assert.deepEqual(pi.execs, [], "no HEAD baseline for a commit it did not touch");
		assert.equal(await pi.finish(), undefined, "and the result hook has nothing to check");
	});
});

// =============================================================================
// tool_call: the empty message it refuses to rescue
// =============================================================================

describe("tool_call leaves here-document bodies alone", () => {
	it("does not patch a git commit that only appears inside a script fed on stdin", async () => {
		const command = "python3 - <<'PYEOF'\n# afterwards: git add x && git commit -qm done\nPYEOF";
		const pi = makePi();
		assert.equal(await pi.call(command), command);
		assert.deepEqual(pi.notes, []);
	});
});

describe("tool_call refuses to rescue an empty message", () => {
	it("leaves a blank -m alone, so git's own failure still happens", async () => {
		for (const command of [
			'git commit -m ""',
			"git commit -m ''",
			'git commit -m "   "',
			'git commit --message ""',
			'git add -A && git commit -m ""',
			'git commit --amend -m ""',
			'git commit -m "" -m ""',
			'git commit -q -m ""',
		]) {
			const pi = makePi();
			assert.equal(await pi.call(command), command, `${command} must reach git unpatched`);
			assert.equal(pi.notes.length, 1, "the human is told why nothing was added");
			assert.match(pi.notes[0]!.message, /message is empty|--trailer/);
			assert.equal(pi.notes[0]!.type, "warning");
		}
	});

	it("still patches a message that is only partly blank", async () => {
		for (const command of [
			'git commit -m "" -m "the real body"',
			'git commit -m "subject" -m ""',
			'git commit -m "subject" -m "body"',
		]) {
			const pi = makePi();
			assert.match((await pi.call(command)) ?? "", /--trailer "/, command);
			assert.deepEqual(pi.notes, []);
		}
	});

	it("refuses an empty message behind global options too", async () => {
		// The gate reaches `git -c k=v commit` now; the refusal must reach it
		// with the same warning, or the hardening would turn git's loud empty-
		// message failure into the quiet trailer-only commit it exists to stop.
		for (const command of ['git -c k=v commit -m ""', 'git -C /repo --no-pager commit -m ""']) {
			const pi = makePi();
			assert.equal(await pi.call(command), command, `${command} must reach git unpatched`);
			assert.equal(pi.notes.length, 1);
			assert.match(pi.notes[0]!.message, /message is empty|--trailer/);
			assert.equal(pi.notes[0]!.type, "warning");
		}
	});

	it("does not guess at messages it cannot read", async () => {
		// These may yet be empty — a variable, stdin, a file, a reused message —
		// so patching proceeds and tool_result is the one that checks.
		for (const command of [
			'git commit -m "$MSG"',
			"git commit -m $'subject\\n\\nbody'",
			"git commit -F -",
			"git commit -F msg.txt",
			"git commit --amend --no-edit",
			"git commit",
			"git commit -c HEAD~1 -m \"\"",
		]) {
			const pi = makePi();
			assert.match((await pi.call(command)) ?? "", /--trailer "/, command);
		}
	});

	it("records the commit it patched only after deciding to patch it", async () => {
		const refused = makePi();
		await refused.call('git commit -m ""');
		assert.deepEqual(refused.execs, [], "no baseline read for a commit it did not touch");

		const patched = makePi();
		await patched.call('git commit -m "real"');
		assert.deepEqual(patched.execs, [["git", "rev-parse", "--verify", "--quiet", "HEAD"]]);
	});
});

// =============================================================================
// tool_result: the empty message git was made to accept
// =============================================================================

describe("tool_result checks the commit it caused", () => {
	const trailerOnly = `${TRAILER}\n`;

	it("warns in the result and to the human when the message is only the trailer", async () => {
		const pi = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: trailerOnly });
		await pi.call('git commit -m "$MSG"');
		const result = await pi.finish({ content: [{ type: "text", text: "[main bbbbbbb] 1 file changed" }] });

		const text = (result?.content ?? []).map((part) => part.text).join("");
		assert.match(text, /^\[main bbbbbbb\] 1 file changed/, "the original output is preserved");
		assert.match(text, /nothing but the Co-authored-by trailer/);
		assert.match(text, /git commit --amend -m/);
		assert.equal(pi.notes.length, 1);
		assert.equal(pi.notes[0]!.type, "error");
		assert.match(pi.notes[0]!.message, /empty message/);
	});

	it("warns when the message is only attribution, whoever's lines they are", async () => {
		// A lookalike trailer no longer stops the patching, so a commit whose whole
		// message is `Co-authored-by:` lines is now a commit this hook caused — and
		// `--trailer` is what let git accept it. Naming someone else's tool is no
		// reason to leave an empty message unremarked.
		const pi = makePi({
			headBefore: "aaaaaaaa",
			headAfter: "bbbbbbbb",
			message: `Co-authored-by: AI\n${TRAILER}\n`,
		});
		await pi.call('git commit -F /tmp/m.txt --trailer "Co-authored-by: AI"');
		const result = await pi.finish();
		assert.match((result?.content ?? []).map((part) => part.text).join(""), /nothing but the Co-authored-by trailer/);
		assert.equal(pi.notes[0]!.type, "error");
	});

	it("says nothing when the commit has a message", async () => {
		const pi = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: `fix: the bug\n\n${TRAILER}\n` });
		await pi.call('git commit -m "fix: the bug"');
		assert.equal(await pi.finish(), undefined);
		assert.deepEqual(pi.notes, []);
	});

	it("says nothing when no commit happened", async () => {
		const unchanged = makePi({ headBefore: "aaaaaaaa", headAfter: "aaaaaaaa", message: trailerOnly });
		await unchanged.call('git commit -m "$MSG"');
		assert.equal(await unchanged.finish({ isError: true }), undefined, "git refused the command");
		assert.deepEqual(unchanged.execs.length, 1, "a refused command is not investigated");

		const noNewCommit = makePi({ headBefore: "aaaaaaaa", headAfter: "aaaaaaaa", message: trailerOnly });
		await noNewCommit.call('git commit -m "$MSG"');
		assert.equal(await noNewCommit.finish(), undefined, "same HEAD, so the trailer-only commit is not ours");
	});

	it("says nothing about calls it never patched", async () => {
		const pi = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: trailerOnly });
		await pi.call("git status");
		assert.equal(await pi.finish(), undefined);

		const neverCalled = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: trailerOnly });
		assert.equal(await neverCalled.finish({ toolCallId: "someone-else" }), undefined);
		assert.deepEqual(neverCalled.execs, [], "and it does not go looking in git for them");
	});

	it("stays silent when git cannot answer", async () => {
		const noGit = makePi({ failExec: true });
		await noGit.call('git commit -m "x"');
		assert.equal(await noGit.finish(), undefined, "exec throwing must not break the tool call");
		assert.deepEqual(noGit.notes, []);

		const notARepo = makePi({ headBefore: "aaaaaaaa", failLog: true });
		await notARepo.call('git commit -m "x"');
		assert.equal(await notARepo.finish(), undefined);
	});

	it("reports each patched call once", async () => {
		const pi = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: trailerOnly });
		await pi.call('git commit -m "$MSG"');
		const first = await pi.finish();
		const before = pi.execs.length;
		const second = await pi.finish();
		assert.ok(first !== undefined, "the first result carries the warning");
		assert.equal(second, undefined, "the second is a different call, or a repeat: either way, silent");
		assert.equal(pi.execs.length, before, "and it did not ask git again");
	});

	it("keeps its bookkeeping bounded when calls are abandoned", async () => {
		// 40 patched calls whose tool_result never arrives (aborted, crashed) must
		// not grow without limit; the map evicts its oldest entry past 32.
		const pi = makePi({ headBefore: "aaaaaaaa", headAfter: "bbbbbbbb", message: `subject\n\n${TRAILER}\n` });
		for (let i = 0; i < 40; i += 1) {
			await pi.call('git commit -m "x"', { toolCallId: `call-${i}` });
		}
		// The very first call has been evicted, so its result is someone else's now.
		assert.equal(await pi.finish({ toolCallId: "call-0" }), undefined);
		const kept = await pi.finish({ toolCallId: "call-39" });
		assert.equal(kept, undefined, "a normal commit message is never reported");
	});
});
