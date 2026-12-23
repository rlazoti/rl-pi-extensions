import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DEFAULT_CORRECTION_ROUNDS,
	DEFAULT_GUARDED_COMMANDS,
	DEFAULT_LAUNCH_MODE,
	DEFAULT_MAX_AUTOMATIC_MESSAGES,
	DEFAULT_MAX_RUNNING_CHILDREN,
	loadConfig,
	parseConfig,
	resolveProjectDir,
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
		launchMode: DEFAULT_LAUNCH_MODE,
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
			launchMode: "window",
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
		launchMode: "window",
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
			baseDir: "relative/path",
		},
		{ home: "/Users/alice" },
	);
	assert.equal(loaded.warnings.length, 5);
	assert.equal(loaded.config.maxRunningChildren, DEFAULT_MAX_RUNNING_CHILDREN);
	assert.equal(loaded.config.correctionRounds, DEFAULT_CORRECTION_ROUNDS);
	assert.equal(loaded.config.maxAutomaticMessages, DEFAULT_MAX_AUTOMATIC_MESSAGES);
	assert.equal(loaded.config.launchMode, "split");
	assert.equal(loaded.config.baseDir, "/Users/alice/.pi/coordinator");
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
			launchMode: "window" as const,
			baseDir: join(root, "projects"),
			guardedCommands: [],
		};
		saveConfig(file, cfg);
		const reloaded = loadConfig(file, { home: root });
		assert.deepEqual(reloaded.warnings, []);
		assert.deepEqual(reloaded.config, cfg);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
