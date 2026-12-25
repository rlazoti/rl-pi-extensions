import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DEFAULT_CONFIRM_CHILD_STARTS,
	DEFAULT_CORRECTION_ROUNDS,
	DEFAULT_GUARDED_COMMANDS,
	DEFAULT_LAUNCH_MODE,
	DEFAULT_MAX_AUTOMATIC_MESSAGES,
	DEFAULT_MAX_RUNNING_CHILDREN,
	DEFAULT_REX_BINARY,
	DEFAULT_STALL_AFTER_MS,
	DEFAULT_TERMINAL,
	MAX_ALLOWED_STALL_AFTER_MS,
	loadConfig,
	parseConfig,
	resolveProjectDir,
	resolveTerminal,
	saveConfig,
	validateChildName,
	validateProjectName,
} from "./config.ts";

test("parseConfig returns defaults when raw input is missing", () => {
	const loaded = parseConfig(undefined, { home: "/Users/alice" });
	assert.deepEqual(loaded.warnings, []);
	assert.deepEqual(loaded.config, {
		maxRunningChildren: DEFAULT_MAX_RUNNING_CHILDREN,
		correctionRounds: DEFAULT_CORRECTION_ROUNDS,
		maxAutomaticMessages: DEFAULT_MAX_AUTOMATIC_MESSAGES,
		stallAfterMs: DEFAULT_STALL_AFTER_MS,
		launchMode: DEFAULT_LAUNCH_MODE,
		terminal: DEFAULT_TERMINAL,
		rexBinary: DEFAULT_REX_BINARY,
		confirmChildStarts: DEFAULT_CONFIRM_CHILD_STARTS,
		baseDir: "/Users/alice/.pi/coordinator",
		guardedCommands: [...DEFAULT_GUARDED_COMMANDS],
	});
});

test("parseConfig accepts valid overrides, supports empty guardedCommands, and migrates legacy extraRemoteWriteCommands", () => {
	const loaded = parseConfig(
		{
			maxRunningChildren: 5,
			correctionRounds: 2,
			maxAutomaticMessages: 12,
			stallAfterMs: 900000,
			launchMode: "window",
			terminal: "rex",
			rexBinary: "  /opt/rex/bin/rex  ",
			baseDir: "~/custom-coord",
			guardedCommands: ["mycli deploy", "mycli pr merge"],
		},
		{ home: "/Users/alice" },
	);
	assert.deepEqual(loaded.warnings, []);
	assert.deepEqual(loaded.config, {
		maxRunningChildren: 5,
		correctionRounds: 2,
		maxAutomaticMessages: 12,
		stallAfterMs: 900000,
		launchMode: "window",
		terminal: "rex",
		rexBinary: "/opt/rex/bin/rex",
		confirmChildStarts: true,
		baseDir: "/Users/alice/custom-coord",
		guardedCommands: ["mycli deploy", "mycli pr merge"],
	});

	const disabled = parseConfig({ guardedCommands: [] }, { home: "/Users/alice" });
	assert.deepEqual(disabled.warnings, []);
	assert.deepEqual(disabled.config.guardedCommands, []);

	const legacy = parseConfig(
		{ extraRemoteWriteCommands: ["mycli deploy", "git push"] },
		{ home: "/Users/alice" },
	);
	assert.deepEqual(legacy.warnings, []);
	assert.deepEqual(legacy.config.guardedCommands, [...DEFAULT_GUARDED_COMMANDS, "mycli deploy"]);
});

test("parseConfig falls back to defaults with warnings on invalid fields", () => {
	const loaded = parseConfig(
		{
			maxRunningChildren: 0,
			correctionRounds: "three",
			maxAutomaticMessages: 999,
			launchMode: "tab",
			terminal: "screen",
			rexBinary: 42,
			baseDir: "relative/path",
		},
		{ home: "/Users/alice" },
	);
	assert.equal(loaded.warnings.length, 7);
	assert.equal(loaded.config.maxRunningChildren, DEFAULT_MAX_RUNNING_CHILDREN);
	assert.equal(loaded.config.correctionRounds, DEFAULT_CORRECTION_ROUNDS);
	assert.equal(loaded.config.maxAutomaticMessages, DEFAULT_MAX_AUTOMATIC_MESSAGES);
	assert.equal(loaded.config.launchMode, "split");
	assert.equal(loaded.config.terminal, DEFAULT_TERMINAL);
	assert.equal(loaded.config.rexBinary, DEFAULT_REX_BINARY);
	assert.equal(loaded.config.baseDir, "/Users/alice/.pi/coordinator");
});

test("parseConfig rejects an invalid terminal backend and a non-string rexBinary with named warnings", () => {
	const loaded = parseConfig({ terminal: "screen", rexBinary: 42 }, { home: "/Users/alice" });
	assert.deepEqual(loaded.warnings, [
		`terminal must be "auto", "tmux" or "rex"; using default "auto"`,
		`rexBinary must be a string; using default ""`,
	]);
	assert.equal(loaded.config.terminal, DEFAULT_TERMINAL);
	assert.equal(loaded.config.rexBinary, DEFAULT_REX_BINARY);

	const emptyObject = parseConfig({}, { home: "/Users/alice" });
	assert.deepEqual(emptyObject.warnings, []);
	assert.equal(emptyObject.config.terminal, DEFAULT_TERMINAL);
	assert.equal(emptyObject.config.rexBinary, DEFAULT_REX_BINARY);
});

test("resolveTerminal: explicit tmux/rex win over every env shape", () => {
	const shapes: Array<{ name: string; env: { TMUX?: string; REX_BLOCK?: string } }> = [
		{ name: "TMUX only", env: { TMUX: "/tmp/tmux-501/default,123,0" } },
		{ name: "REX_BLOCK only", env: { REX_BLOCK: "blk-7" } },
		{ name: "both set (tmux nested in rex)", env: { TMUX: "/tmp/tmux-501/default,123,0", REX_BLOCK: "blk-7" } },
		{ name: "neither set", env: {} },
	];
	for (const shape of shapes) {
		assert.equal(resolveTerminal("tmux", shape.env), "tmux", shape.name);
		assert.equal(resolveTerminal("rex", shape.env), "rex", shape.name);
	}
});

test("resolveTerminal: auto prefers TMUX over REX_BLOCK and falls back to tmux", () => {
	assert.equal(resolveTerminal("auto", { TMUX: "sock,1,0" }), "tmux");
	assert.equal(resolveTerminal("auto", { REX_BLOCK: "blk-7" }), "rex");
	assert.equal(resolveTerminal("auto", { TMUX: "sock,1,0", REX_BLOCK: "blk-7" }), "tmux");
	assert.equal(resolveTerminal("auto", {}), "tmux");
	// Empty strings count as unset.
	assert.equal(resolveTerminal("auto", { TMUX: "", REX_BLOCK: "blk-7" }), "rex");
	assert.equal(resolveTerminal("auto", { TMUX: "sock,1,0", REX_BLOCK: "" }), "tmux");
	assert.equal(resolveTerminal("auto", { TMUX: "", REX_BLOCK: "" }), "tmux");
});

test("parseConfig confirmChildStarts: missing or explicit booleans are honoured", () => {
	const missing = parseConfig({}, { home: "/Users/alice" });
	assert.deepEqual(missing.warnings, []);
	assert.equal(missing.config.confirmChildStarts, true);

	const on = parseConfig({ confirmChildStarts: true }, { home: "/Users/alice" });
	assert.deepEqual(on.warnings, []);
	assert.equal(on.config.confirmChildStarts, true);

	const off = parseConfig({ confirmChildStarts: false }, { home: "/Users/alice" });
	assert.deepEqual(off.warnings, []);
	assert.equal(off.config.confirmChildStarts, false);
});

test("parseConfig confirmChildStarts rejects non-booleans with a named warning and keeps true", () => {
	for (const bad of ["false", 0, null]) {
		const loaded = parseConfig({ confirmChildStarts: bad }, { home: "/Users/alice" });
		assert.equal(loaded.config.confirmChildStarts, true, JSON.stringify(bad));
		assert.deepEqual(loaded.warnings, ["confirmChildStarts must be a boolean; using default true"]);
	}
});

test("saveConfig->loadConfig round-trips confirmChildStarts=false", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-cfg-ccs-"));
	try {
		const file = join(root, "coordinator.json");
		const cfg = {
			...parseConfig({ confirmChildStarts: false }, { home: root }).config,
			baseDir: join(root, "projects"),
		};
		saveConfig(file, cfg);
		const reloaded = loadConfig(file, { home: root });
		assert.deepEqual(reloaded.warnings, []);
		assert.equal(reloaded.config.confirmChildStarts, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("stallAfterMs defaults to the cadence-derived number from docs/cadence-measurement.md", () => {
	// docs/cadence-measurement.md (lane cadence-measure, T4): largest healthy
	// transcript gap 419,744 ms × 2 = 839,488 ms → rounded up to a whole
	// minute → 840000. If the doc's derived default ever changes, this test
	// and DEFAULT_STALL_AFTER_MS change together.
	assert.equal(DEFAULT_STALL_AFTER_MS, 840000);
	const loaded = parseConfig({}, { home: "/Users/alice" });
	assert.deepEqual(loaded.warnings, []);
	assert.equal(loaded.config.stallAfterMs, 840000);
});

test("parseConfig stallAfterMs: 0 is accepted and disables the check; custom values load clean", () => {
	const off = parseConfig({ stallAfterMs: 0 }, { home: "/Users/alice" });
	assert.deepEqual(off.warnings, []);
	assert.equal(off.config.stallAfterMs, 0);

	const custom = parseConfig({ stallAfterMs: 1200000 }, { home: "/Users/alice" });
	assert.deepEqual(custom.warnings, []);
	assert.equal(custom.config.stallAfterMs, 1200000);

	const atMax = parseConfig({ stallAfterMs: MAX_ALLOWED_STALL_AFTER_MS }, { home: "/Users/alice" });
	assert.deepEqual(atMax.warnings, []);
	assert.equal(atMax.config.stallAfterMs, MAX_ALLOWED_STALL_AFTER_MS);
});

test("parseConfig stallAfterMs rejects negative, fractional, oversize, and non-number values with a named warning", () => {
	for (const bad of [-1, -840000, 1.5, "840000", MAX_ALLOWED_STALL_AFTER_MS + 1, null, true]) {
		const loaded = parseConfig({ stallAfterMs: bad }, { home: "/Users/alice" });
		assert.equal(loaded.config.stallAfterMs, DEFAULT_STALL_AFTER_MS, JSON.stringify(bad));
		assert.equal(loaded.warnings.length, 1, JSON.stringify(bad));
		assert.match(loaded.warnings[0]!, /^stallAfterMs must be an integer between 0 and /);
		assert.match(loaded.warnings[0]!, /0 disables the stall tag/);
	}
});

test("saveConfig->loadConfig round-trips a custom stallAfterMs and 0", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-cfg-stall-"));
	try {
		for (const value of [900000, 0]) {
			const file = join(root, `coordinator-${value}.json`);
			const cfg = {
				...parseConfig({ stallAfterMs: value }, { home: root }).config,
				baseDir: join(root, "projects"),
			};
			saveConfig(file, cfg);
			assert.match(readFileSync(file, "utf8"), new RegExp(`"stallAfterMs": ${value}`));
			const reloaded = loadConfig(file, { home: root });
			assert.deepEqual(reloaded.warnings, []);
			assert.equal(reloaded.config.stallAfterMs, value);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PI_COORDINATOR_DIR overrides baseDir when absolute and warns when relative", () => {
	const ok = parseConfig({ baseDir: "/Users/alice/a" }, { home: "/Users/alice", envBaseDir: "~/env-coord" });
	assert.equal(ok.config.baseDir, "/Users/alice/env-coord");
	assert.deepEqual(ok.warnings, []);

	const bad = parseConfig({ baseDir: "/Users/alice/a" }, { home: "/Users/alice", envBaseDir: "not-abs" });
	assert.equal(bad.config.baseDir, "/Users/alice/a");
	assert.equal(bad.warnings.length, 1);
});

test("loadConfig tolerates ENOENT silently and warns on malformed JSON", () => {
	const missing = loadConfig("/no/such/file.json", {
		home: "/Users/alice",
		read: () => {
			const err = new Error("missing") as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		},
	});
	assert.deepEqual(missing.warnings, []);
	assert.equal(missing.config.maxRunningChildren, 3);

	const corrupt = loadConfig("/bad/file.json", {
		home: "/Users/alice",
		read: () => "{not json",
	});
	assert.equal(corrupt.warnings.length, 1);
	assert.match(corrupt.warnings[0]!, /Invalid JSON/);
	assert.equal(corrupt.config.maxRunningChildren, 3);
});

test("validateProjectName and validateChildName reject traversal and reserved names", () => {
	assert.deepEqual(validateProjectName("UK-v2"), { ok: true, name: "uk-v2" });
	assert.equal(validateProjectName("../escape").ok, false);
	assert.equal(validateProjectName("a/b").ok, false);
	assert.equal(validateProjectName("").ok, false);

	assert.deepEqual(validateChildName("worker-1"), { ok: true, name: "worker-1" });
	assert.equal(validateChildName("coordinator").ok, false);
	assert.equal(validateChildName("COORDINATOR").ok, false);
	assert.equal(validateChildName("../bad").ok, false);
});

test("resolveProjectDir stays strictly inside baseDir", () => {
	const ok = resolveProjectDir("demo-r1", "/Users/alice/.pi/coordinator");
	assert.deepEqual(ok, {
		ok: true,
		name: "demo-r1",
		projectDir: "/Users/alice/.pi/coordinator/demo-r1",
	});
	const bad = resolveProjectDir("../../etc", "/Users/alice/.pi/coordinator");
	assert.equal(bad.ok, false);
});

test("saveConfig writes valid JSON atomically and round-trips empty guardedCommands through loadConfig", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-cfg-"));
	try {
		const file = join(root, "nested", "coordinator.json");
		const cfg = {
			maxRunningChildren: 4,
			correctionRounds: 5,
			maxAutomaticMessages: 15,
			stallAfterMs: 840000,
			launchMode: "window" as const,
			terminal: "rex" as const,
			rexBinary: "/opt/rex/bin/rex",
			confirmChildStarts: false,
			baseDir: join(root, "projects"),
			guardedCommands: [],
		};
		saveConfig(file, cfg);
		const bytes = readFileSync(file, "utf8");
		const reloaded = loadConfig(file, { home: root });
		assert.deepEqual(reloaded.warnings, []);
		assert.deepEqual(reloaded.config, cfg);

		// Saving what loadConfig read back produces byte-identical terminal/rexBinary fields.
		const again = join(root, "again", "coordinator.json");
		saveConfig(again, reloaded.config);
		assert.equal(readFileSync(again, "utf8"), bytes);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
