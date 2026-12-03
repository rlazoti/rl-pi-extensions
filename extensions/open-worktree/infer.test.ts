import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { inferWorkspace, signalsFromCommand, tokenize } from "./infer.ts";

const CWD = "/work/test";
const HOME = "/home/u";

type Call = { name: string; args: Record<string, unknown>; isError?: boolean; nested?: Array<{ name: string; arguments?: Record<string, unknown>; status: "ok" | "error" | "unfinished" }> };

function session(...calls: Call[]): SessionEntry[] {
	const entries: SessionEntry[] = [];
	const push = (message: Record<string, unknown>) => {
		entries.push({
			id: String(entries.length + 1),
			parentId: entries.at(-1)?.id ?? null,
			timestamp: new Date(0).toISOString(),
			type: "message",
			message: { timestamp: 0, ...message },
		} as unknown as SessionEntry);
	};
	calls.forEach((call, index) => {
		const id = `call-${index}`;
		push({ role: "assistant", content: [{ type: "toolCall", id, name: call.name, arguments: call.args }] });
		push({
			role: "toolResult",
			toolCallId: id,
			toolName: call.name,
			isError: call.isError ?? false,
			content: [],
			...(call.nested ? { nestedCalls: { calls: call.nested.map((n, i) => ({ id: `n-${i}`, ...n })), complete: true } } : {}),
		});
	});
	return entries;
}

const bash = (command: string, isError = false): Call => ({ name: "bash", args: { command }, isError });
const edit = (path: string, isError = false): Call => ({ name: "edit", args: { path }, isError });
const write = (path: string): Call => ({ name: "write", args: { path } });

test("tokenize: quotes, escapes, comments, ~ and $HOME", () => {
	const words = (s: string) => tokenize(s, HOME).map((w) => (w.literal ? w.value : `!${w.value}`));
	assert.deepEqual(words(`cd 'a b' "c d" e\\ f`), ["cd", "a b", "c d", "e f"]);
	assert.deepEqual(words("cd ~/x ~ ~user"), ["cd", `${HOME}/x`, HOME, "~user"]);
	assert.deepEqual(words('cd $HOME/x "${HOME}/y" $HOMEDIR'), ["cd", `${HOME}/x`, `${HOME}/y`, "!$HOMEDIR"]);
	assert.deepEqual(words("cd x # a comment"), ["cd", "x"]);
	assert.deepEqual(words("cd a#b"), ["cd", "a#b"], "# inside a word is not a comment");
	assert.deepEqual(words("cd $DIR `pwd` *.ts '$LIT'"), ["cd", "!$DIR", "!`pwd`", "!*.ts", "$LIT"]);
	assert.deepEqual(words('cd "a\\"b"'), ["cd", 'a"b']);
});

test("empty session: nothing to guess", () => {
	assert.deepEqual(inferWorkspace([], CWD, HOME), { dirs: [], branch: undefined });
});

test("edit/write: the file's directory, relative to Pi's cwd, newest first, no duplicates", () => {
	const result = inferWorkspace(session(
		edit("src/a.ts"),
		write("/work/test-fix/lib/b.ts"),
		edit("src/c.ts"),
		edit("~/notes/x.md"),
		edit("@/work/other/y.ts"),
	), CWD, HOME);
	assert.deepEqual(result.dirs, ["/work/other", `${HOME}/notes`, "/work/test/src", "/work/test-fix/lib"]);
});

test("a failed edit changed nothing and is ignored; a failed bash still counts", () => {
	const result = inferWorkspace(session(
		bash("cd /work/wt && npm test", true),
		edit("/elsewhere/x.ts", true),
	), CWD, HOME);
	assert.deepEqual(result.dirs, ["/work/wt"]);
});

test("read and other tools are not evidence of work", () => {
	const result = inferWorkspace(session({ name: "read", args: { path: "/other/repo/file.ts" } }), CWD, HOME);
	assert.deepEqual(result.dirs, []);
});

test("cd moves the rest of the same command only", () => {
	assert.deepEqual(signalsFromCommand("cd ../test-fix && git -C sub status", CWD, HOME), [
		{ type: "dir", dir: "/work/test-fix" },
		{ type: "dir", dir: "/work/test-fix/sub" },
	]);
	const result = inferWorkspace(session(bash("cd ../a"), bash("git -C b status")), CWD, HOME);
	assert.deepEqual(result.dirs, ["/work/test/b", "/work/a"], "the second call starts again in Pi's cwd");
});

test("cd shapes that say nothing: bare cd, cd -, dynamic targets", () => {
	for (const command of ["cd", "cd -", "cd $DIR", "cd `git rev-parse --show-toplevel`", "cd *"]) {
		assert.deepEqual(signalsFromCommand(command, CWD, HOME), [], command);
	}
	assert.deepEqual(signalsFromCommand("cd -P -- /x", CWD, HOME), [{ type: "dir", dir: "/x" }]);
	assert.deepEqual(signalsFromCommand("pushd /x >/dev/null", CWD, HOME), [{ type: "dir", dir: "/x" }]);
});

test("prefixes and subshells do not hide the command", () => {
	assert.deepEqual(signalsFromCommand("(cd /x && make)", CWD, HOME), [{ type: "dir", dir: "/x" }]);
	assert.deepEqual(signalsFromCommand("FOO=1 git -C /y log", CWD, HOME), [{ type: "dir", dir: "/y" }]);
	assert.deepEqual(signalsFromCommand("if true; then cd /z; fi", CWD, HOME), [{ type: "dir", dir: "/z" }]);
});

test("quoted text is not a command", () => {
	assert.deepEqual(signalsFromCommand(`echo "cd /x && git -C /y status"`, CWD, HOME), []);
	assert.deepEqual(signalsFromCommand(`git commit -m "cd /x"`, CWD, HOME), []);
});

test("git -C is cumulative and survives global options", () => {
	assert.deepEqual(signalsFromCommand("git -c core.pager=cat -C /a -C b --no-pager diff", CWD, HOME), [
		{ type: "dir", dir: "/a/b" },
	]);
	assert.deepEqual(signalsFromCommand("git --work-tree=/w status", CWD, HOME), [{ type: "dir", dir: "/w" }]);
	assert.deepEqual(signalsFromCommand("git status", CWD, HOME), [], "plain git in the cwd is not a signal");
});

test("git worktree add: its path, and its new branch when -b/-B names one", () => {
	assert.deepEqual(signalsFromCommand("git worktree add -b fix-abc ../test-fix-abc main", CWD, HOME), [
		{ type: "dir", dir: "/work/test-fix-abc" },
		{ type: "branch", branch: "fix-abc", dir: "/work/test-fix-abc" },
	]);
	assert.deepEqual(signalsFromCommand("git -C /repo worktree add --lock --reason 'x y' ../wt", CWD, HOME), [
		{ type: "dir", dir: "/repo" },
		{ type: "dir", dir: "/wt" },
	], "--reason's value is not the path, and a commit-ish is not taken as a branch intent");
});

test("branch intents: checkout -b/-B, switch -c/-C/--create, switch <branch>", () => {
	const branchOf = (command: string) =>
		signalsFromCommand(command, CWD, HOME).filter((s) => s.type === "branch").map((s) => (s.type === "branch" ? s.branch : ""));
	assert.deepEqual(branchOf("git checkout -b fix-abc"), ["fix-abc"]);
	assert.deepEqual(branchOf("git checkout -B fix-abc origin/main"), ["fix-abc"]);
	assert.deepEqual(branchOf("git switch -c fix-abc"), ["fix-abc"]);
	assert.deepEqual(branchOf("git switch --create=fix-abc"), ["fix-abc"]);
	assert.deepEqual(branchOf("git switch main"), ["main"]);
	assert.deepEqual(branchOf("git switch --detach HEAD~1"), [], "a detached switch names no branch");
	assert.deepEqual(branchOf("git checkout src/file.ts"), [], "checkout <x> may be a file: no intent");
	assert.deepEqual(branchOf("git checkout -b $NAME"), [], "a dynamic name is unknown");
});

test("the latest branch intent wins", () => {
	const result = inferWorkspace(session(
		bash("git switch -c fix-abc"),
		edit("src/a.ts"),
		bash("git switch main"),
	), CWD, HOME);
	assert.deepEqual(result.branch, { branch: "main", dir: CWD });
});

test("nested calls (codemode) count, with their own status", () => {
	const result = inferWorkspace(session({
		name: "codemode",
		args: { code: "…" },
		nested: [
			{ name: "edit", arguments: { path: "/a/x.ts" }, status: "ok" },
			{ name: "edit", arguments: { path: "/b/y.ts" }, status: "error" },
			{ name: "bash", arguments: { command: "cd /c" }, status: "error" },
			{ name: "edit", status: "ok" },
		],
	}), CWD, HOME);
	assert.deepEqual(result.dirs, ["/c", "/a"]);
});

test("a tool result with no matching call, or a mismatched name, is ignored", () => {
	const entries = session(edit("/a/x.ts"));
	const result = entries[1] as unknown as { message: { toolName: string } };
	result.message.toolName = "write";
	assert.deepEqual(inferWorkspace(entries, CWD, HOME).dirs, []);
});
