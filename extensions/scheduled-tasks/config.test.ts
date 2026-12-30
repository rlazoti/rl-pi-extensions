/**
 * The config file and the store-path matrix, as pure functions.
 *
 * Every case here answers one of the two questions a session asks at startup
 * — "which settings" and "which file" — with the whole environment injectable
 * (home, env map, reader). The hand-edited-file failures are the point: a
 * typo at 3am must cost a warning line, never a broken session.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	DEFAULT_TICK_INTERVAL_MS,
	DEFAULT_USER_QUIET_MS,
	ENV_VAR,
	MIN_TICK_INTERVAL_MS,
	configFilePath,
	defaultStorePath,
	loadScheduledConfig,
	loadSessionSettings,
	resolveStorePath,
} from "./config.ts";

const HOME = "/home/tester";
const CWD = "/work/project";

/** A reader that answers only the config path, ENOENT for anything else. */
function reader(file: string | Error): (path: string) => string {
	return (path: string) => {
		if (file instanceof Error) throw file;
		if (path !== configFilePath(HOME)) {
			throw Object.assign(new Error("missing"), { code: "ENOENT" });
		}
		return file;
	};
}

function missing(): Error & { code: string } {
	return Object.assign(new Error("no such file"), { code: "ENOENT" });
}

// A reader for error cases (the happy-path reader takes the JSON text).
function readerErr(err: Error): (path: string) => string {
	return () => {
		throw err;
	};
}

describe("paths", () => {
	it("hangs the config under .pi/agent and the store under .pi/scheduled-tasks", () => {
		assert.equal(configFilePath(HOME), join(HOME, ".pi", "agent", "scheduled-tasks.json"));
		assert.equal(defaultStorePath(HOME), join(HOME, ".pi", "scheduled-tasks", "tasks.json"));
	});
});

describe("loadScheduledConfig", () => {
	it("a missing file is defaults in silence — the common case", () => {
		const loaded = loadScheduledConfig(HOME, readerErr(missing()));
		assert.deepEqual(loaded.warnings, []);
		assert.deepEqual(loaded.config, {
			enabled: true,
			intervalMs: DEFAULT_TICK_INTERVAL_MS,
			notify: "failures",
			userQuietMs: DEFAULT_USER_QUIET_MS,
		});
	});

	it("unparseable bytes are defaults plus one warning naming the file", () => {
		const loaded = loadScheduledConfig(HOME, readerErr(Object.assign(new Error("bad json"), { name: "SyntaxError" })));
		assert.equal(loaded.warnings.length, 1);
		assert.match(loaded.warnings[0]!, /could not read.*scheduled-tasks\.json/);
		assert.equal(loaded.config.intervalMs, DEFAULT_TICK_INTERVAL_MS);
	});

	it("a top-level array is not a config; one warning, defaults stand", () => {
		const loaded = loadScheduledConfig(HOME, reader("[]"));
		assert.equal(loaded.warnings.length, 1);
		assert.match(loaded.warnings[0]!, /not a JSON object/);
	});

	it("valid fields are taken verbatim", () => {
		const loaded = loadScheduledConfig(
			HOME,
			reader(JSON.stringify({ enabled: false, intervalMs: 45_000, notify: "all", userQuietMs: 0 })),
		);
		assert.deepEqual(loaded.warnings, []);
		assert.deepEqual(loaded.config, { enabled: false, intervalMs: 45_000, notify: "all", userQuietMs: 0 });
	});

	it("intervalMs below the floor clamps to it and says so", () => {
		const loaded = loadScheduledConfig(HOME, reader(JSON.stringify({ intervalMs: 100 })));
		assert.equal(loaded.config.intervalMs, MIN_TICK_INTERVAL_MS);
		assert.equal(loaded.warnings.length, 1);
		assert.match(loaded.warnings[0]!, /below the 5000 ms floor/);
	});

	it("each bad field costs its own warning and keeps its own default", () => {
		const loaded = loadScheduledConfig(
			HOME,
			reader(
				JSON.stringify({ enabled: "yes", intervalMs: "30s", notify: "loud", userQuietMs: -5, defaultProjectDir: 42 }),
			),
		);
		assert.equal(loaded.config.enabled, true);
		assert.equal(loaded.config.intervalMs, DEFAULT_TICK_INTERVAL_MS);
		assert.equal(loaded.config.notify, "failures");
		// userQuietMs is a number: the clamp keeps 0 (a deliberate "fire while
		// typing" choice) rather than treating the negative as bad input.
		assert.equal(loaded.config.userQuietMs, 0);
		assert.equal(loaded.config.defaultProjectDir, undefined);
		assert.deepEqual(
			loaded.warnings.map((w) => w.match(/"(enabled|intervalMs|notify|defaultProjectDir)"/)?.[0]),
			['"enabled"', '"intervalMs"', '"notify"', '"defaultProjectDir"'],
		);
	});

	it("a valid storePath is reported for the caller; anything else warns and drops", () => {
		const good = loadScheduledConfig(HOME, reader(JSON.stringify({ storePath: "~/tasks.json" })));
		assert.equal(good.storePath, "~/tasks.json");
		assert.deepEqual(good.warnings, []);

		const bad = loadScheduledConfig(HOME, reader(JSON.stringify({ storePath: "   " })));
		assert.equal(bad.storePath, undefined);
		assert.equal(bad.warnings.length, 1);
		assert.match(bad.warnings[0]!, /storePath/);
	});

	it("defaultProjectDir expands ~ and relatives against home and cwd", () => {
		const tilde = loadScheduledConfig(HOME, reader(JSON.stringify({ defaultProjectDir: "~/code/app" })));
		assert.equal(tilde.config.defaultProjectDir, join(HOME, "code/app"));
		const bare = loadScheduledConfig(HOME, reader(JSON.stringify({ defaultProjectDir: "~" })));
		assert.equal(bare.config.defaultProjectDir, HOME);
	});
});

describe("resolveStorePath", () => {
	it("the environment beats the config file beats the default", () => {
		assert.equal(
			resolveStorePath({
				cwd: CWD,
				env: { [ENV_VAR]: "/tmp/from-env.json" },
				configStorePath: "/tmp/from-config.json",
				homeDir: HOME,
			}),
			"/tmp/from-env.json",
		);
		assert.equal(
			resolveStorePath({ cwd: CWD, env: {}, configStorePath: "/tmp/from-config.json", homeDir: HOME }),
			"/tmp/from-config.json",
		);
		assert.equal(resolveStorePath({ cwd: CWD, env: {}, homeDir: HOME }), defaultStorePath(HOME));
	});

	it("the empty string disables the store — that is the documented switch", () => {
		assert.equal(resolveStorePath({ cwd: CWD, env: { [ENV_VAR]: "" }, homeDir: HOME }), null);
		assert.equal(resolveStorePath({ cwd: CWD, env: { [ENV_VAR]: "   " }, homeDir: HOME }), null);
	});

	it("~ and relatives expand against the given home and cwd", () => {
		assert.equal(resolveStorePath({ cwd: CWD, env: { [ENV_VAR]: "~/tasks.json" }, homeDir: HOME }), join(HOME, "tasks.json"));
		assert.equal(resolveStorePath({ cwd: CWD, env: { [ENV_VAR]: "tasks.json" }, homeDir: HOME }), join(CWD, "tasks.json"));
		// A lone "~" for the store names the default store FILE, not the home
		// directory: a directory can never hold the array.
		assert.equal(resolveStorePath({ cwd: CWD, env: { [ENV_VAR]: "~" }, homeDir: HOME }), defaultStorePath(HOME));
	});

	it("env.HOME is the home when none is passed", () => {
		assert.equal(resolveStorePath({ cwd: CWD, env: { HOME: "/alt" } }), defaultStorePath("/alt"));
	});
});

describe("loadSessionSettings", () => {
	it("answers config, store and warnings in one call", () => {
		const settings = loadSessionSettings({
			cwd: CWD,
			homeDir: HOME,
			env: {},
			read: reader(JSON.stringify({ notify: "none", storePath: "/tmp/from-settings.json" })),
		});
		assert.equal(settings.config.notify, "none");
		assert.equal(settings.storePath, "/tmp/from-settings.json");
		assert.deepEqual(settings.warnings, []);
	});

	it("a disabled store survives a healthy config", () => {
		const settings = loadSessionSettings({
			cwd: CWD,
			homeDir: HOME,
			env: { [ENV_VAR]: "" },
			read: reader(JSON.stringify({ intervalMs: 7_000 })),
		});
		assert.equal(settings.storePath, null);
		assert.equal(settings.config.intervalMs, 7_000);
	});

	it("a bad storePath warns and falls back to the default store", () => {
		const settings = loadSessionSettings({
			cwd: CWD,
			homeDir: HOME,
			env: {},
			read: reader(JSON.stringify({ storePath: 123 })),
		});
		assert.equal(settings.storePath, defaultStorePath(HOME));
		assert.equal(settings.warnings.length, 1);
	});
});
