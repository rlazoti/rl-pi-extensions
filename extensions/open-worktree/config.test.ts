import assert from "node:assert/strict";
import test from "node:test";
import { configPath, DEFAULT_CONFIG, loadConfig, parseConfig } from "./config.ts";

const missing = () => {
	throw Object.assign(new Error("nope"), { code: "ENOENT" });
};

test("missing file: defaults, no warning", () => {
	assert.deepEqual(loadConfig("/x/open-worktree.json", missing), { config: DEFAULT_CONFIG });
	assert.equal(configPath("/agent"), "/agent/open-worktree.json");
	assert.deepEqual(DEFAULT_CONFIG, {
		command: "et .", changesCommand: "et --eval '(magit-status)'", mode: "takeover", interactive: true, tmux: { split: "right" },
	});
});

test("a full valid file is taken as written", () => {
	const written = {
		command: "emacsclient -n {dir}", changesCommand: "tig status", mode: "tmux-split", shell: "/bin/bash", interactive: false,
		tmux: { split: "below", size: "40%" },
	};
	assert.deepEqual(loadConfig("/p", () => JSON.stringify(written)), { config: written });
	assert.equal(parseConfig({ tmux: { size: 80 } }).config.tmux.size, "80", "a number of cells is accepted");
});

test("bad fields: each falls back alone, one warning names them all", () => {
	const loaded = parseConfig({ command: "  ", changesCommand: 7, mode: "split", shell: "zsh", interactive: "yes", tmux: { split: "left", size: "half" }, extra: true });
	assert.deepEqual(loaded.config, DEFAULT_CONFIG);
	assert.match(loaded.warning ?? "", /`command`/);
	assert.match(loaded.warning ?? "", /`changesCommand` must be a non-empty string/);
	assert.match(loaded.warning ?? "", /`mode` must be one of takeover, tmux-split, tmux-window, background/);
	assert.match(loaded.warning ?? "", /`shell` must be an absolute path/);
	assert.match(loaded.warning ?? "", /`interactive`/);
	assert.match(loaded.warning ?? "", /`tmux.split`/);
	assert.match(loaded.warning ?? "", /`tmux.size`/);

	const partial = parseConfig({ command: "code .", mode: "nope" });
	assert.equal(partial.config.command, "code .", "a good field survives a bad sibling");
	assert.equal(partial.config.mode, "takeover");
	assert.equal(partial.config.changesCommand, DEFAULT_CONFIG.changesCommand, "setting command leaves changesCommand at its default");
});

test("unreadable or broken files: defaults and a warning with the path", () => {
	const broken = loadConfig("/p/open-worktree.json", () => "{ not json");
	assert.deepEqual(broken.config, DEFAULT_CONFIG);
	assert.match(broken.warning ?? "", /\/p\/open-worktree.json is not valid JSON/);

	assert.match(loadConfig("/p", () => "[1,2]").warning ?? "", /not a JSON object/);
	assert.match(loadConfig("/p", () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); }).warning ?? "", /could not read/);
});
