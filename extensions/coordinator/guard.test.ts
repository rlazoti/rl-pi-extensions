import assert from "node:assert/strict";
import test from "node:test";
import { classifyRemoteWrite } from "./guard.ts";

test("classifyRemoteWrite catches remote write commands across git push and gh pr/issue writes", () => {
	const cases: Array<[string, string]> = [
		["git push origin main", "git push"],
		["git -C ../other push --force-with-lease", "git push"],
		["FOO=1 env -u BAR git push", "git push"],
		["npm test && git push origin HEAD", "git push"],
		["gh pr create --draft", "gh pr create"],
		["gh pr edit 42 --body updated", "gh pr edit"],
		["gh pr review 99 --approve", "gh pr review"],
		["gh pr merge 123", "gh pr merge"],
		["gh -R owner/repo pr comment 123 --body hi", "gh pr comment"],
		["gh issue comment 10 --body note", "gh issue comment"],
		["gh issue create --title bug", "gh issue create"],
		["echo $(git push origin main)", "git push"],
		["bash <<EOF\ngit push origin main\nEOF", "git push"],
	];

	for (const [cmd, expectedLabel] of cases) {
		const hit = classifyRemoteWrite(cmd);
		assert.ok(hit, `expected remote write match for: ${cmd}`);
		assert.equal(hit.label, expectedLabel, `unexpected label for: ${cmd}`);
	}
});

test("classifyRemoteWrite allows local git, read-only gh calls, quotes, comments, and data heredocs", () => {
	const safe = [
		"git status",
		"git diff --stat",
		"git commit -m 'local commit'",
		"git log -n 5",
		"gh pr view 42",
		"gh pr list",
		"gh pr checks 42",
		"gh issue view 10",
		"gh issue list",
		"echo 'git push origin main'",
		'echo "gh pr merge 123"',
		"git status # git push origin main",
		"cat <<EOF\ngit push origin main\ngh pr create\nEOF",
		"cat <<'EOF'\ngh issue comment 10\nEOF",
	];

	for (const cmd of safe) {
		assert.equal(classifyRemoteWrite(cmd), null, `false positive on safe command: ${cmd}`);
	}
});

test("classifyRemoteWrite supports custom guardedCommands lists and disabling the guard with []", () => {
	const custom = ["mycli submit", "mycli pr create", "mycli pr comment", "tracker comment post"];

	assert.equal(classifyRemoteWrite("mycli submit --stack", custom)?.label, "mycli submit");
	assert.equal(classifyRemoteWrite("mycli --verbose pr create --title x", custom)?.label, "mycli pr create");
	assert.equal(classifyRemoteWrite("mycli -R owner/repo pr comment 123 --body hi", custom)?.label, "mycli pr comment");
	assert.equal(classifyRemoteWrite("mycli --host example.com -R owner/repo pr create", custom)?.label, "mycli pr create");
	assert.equal(classifyRemoteWrite("echo $(tracker comment post 42)", custom)?.label, "tracker comment post");

	// Removing git push from guardedCommands lets it pass without confirmation
	assert.equal(classifyRemoteWrite("git push origin main", custom), null);
	// Empty list disables guarding completely
	assert.equal(classifyRemoteWrite("git push origin main", []), null);
	assert.equal(classifyRemoteWrite("gh pr merge 123", []), null);

	// Safe / non-matching cases
	assert.equal(classifyRemoteWrite("mycli pr view 42", custom), null);
	assert.equal(classifyRemoteWrite("mycli -R owner/repo pr view 42", custom), null);
	assert.equal(classifyRemoteWrite("echo 'mycli submit'", custom), null);
	assert.equal(classifyRemoteWrite("git status # mycli submit", custom), null);
	assert.equal(classifyRemoteWrite("cat <<EOF\nmycli submit\nEOF", custom), null);
});
