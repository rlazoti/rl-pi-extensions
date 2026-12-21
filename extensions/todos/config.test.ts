/**
 * Where the todo list lives, as a pure function of cwd, session id, environment
 * and config file. The whole matrix is testable without a running Pi, which is
 * the point of keeping it out of the extension: a wrong path here either loses
 * a session's work or writes it where another project will read it.
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
	ENV_VAR,
	loadTodoConfig,
	projectNamespace,
	projectTodosDir,
	resolveStorePath,
	safeListName,
	saveTodoConfig,
	todoConfigPath,
} from "./config.ts";

let cwd = "";
let home = "";
const dirs: string[] = [];
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "todos-config-"));
	home = mkdtempSync(join(tmpdir(), "todos-config-home-"));
	dirs.push(cwd, home);
});
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const projectDir = (dir = cwd) => projectTodosDir(dir, home);
const configPath = (dir = cwd) => todoConfigPath(dir, home);

describe("resolveStorePath", () => {
	it("keeps a memory list in the process", () => {
		assert.equal(resolveStorePath({ cwd, sessionId: "abc", config: { taskScope: "memory" }, homeDir: home }), undefined);
	});

	it("gives each session its own global file by default", () => {
		const first = resolveStorePath({ cwd, sessionId: "abc", homeDir: home });
		const second = resolveStorePath({ cwd, sessionId: "def", homeDir: home });
		assert.equal(first, join(projectDir(), "todos-abc.json"));
		assert.ok(first?.startsWith(join(home, ".pi", "todos", "rl-pi")));
		assert.notEqual(first, second, "two sessions must not share one list by accident");
	});

	it("has no file before a session exists, so nothing is written to an unknown id", () => {
		assert.equal(resolveStorePath({ cwd, homeDir: home }), undefined);
	});

	it("shares one global file across sessions in project scope", () => {
		const path = resolveStorePath({ cwd, sessionId: "abc", config: { taskScope: "project" }, homeDir: home });
		assert.equal(path, join(projectDir(), "todos.json"));
	});

	it("keeps a session named config away from the settings file", () => {
		const path = resolveStorePath({ cwd, sessionId: "config", homeDir: home });
		assert.equal(path, join(projectDir(), "sessions", "todos-config.json"));
		assert.notEqual(path, configPath());
	});

	it("drops a nonsense scope instead of guessing", () => {
		assert.equal(
			resolveStorePath({ cwd, sessionId: "abc", config: { taskScope: "everything" as never }, homeDir: home }),
			join(projectDir(), "todos-abc.json"),
		);
	});

	it("turns a bare PI_TODOS value into a named list under the global shared directory", () => {
		assert.equal(
			resolveStorePath({ cwd, sessionId: "abc", env: { [ENV_VAR]: "sprint-1" }, homeDir: home }),
			join(home, ".pi", "todos", "rl-pi", "shared", "sprint-1.json"),
			"a shared name is how two machines' sessions meet",
		);
	});

	it("reads off PI_TODOS=off, so CI never writes a todo file", () => {
		assert.equal(resolveStorePath({ cwd, sessionId: "abc", config: { taskScope: "project" }, env: { [ENV_VAR]: "off" }, homeDir: home }), undefined);
	});

	it("takes PI_TODOS as a file when it looks like one", () => {
		assert.equal(
			resolveStorePath({ cwd, env: { [ENV_VAR]: "/tmp/board.json" }, homeDir: home }),
			"/tmp/board.json",
		);
		assert.equal(
			resolveStorePath({ cwd, env: { [ENV_VAR]: "./board.json" }, homeDir: home }),
			join(cwd, "board.json"),
		);
		assert.equal(
			resolveStorePath({ cwd, env: { [ENV_VAR]: "~/board.json" }, homeDir: home }),
			join(home, "board.json"),
			"a tilde means the home directory, not the filesystem root",
		);
		assert.equal(
			resolveStorePath({ cwd, env: { [ENV_VAR]: "~" }, homeDir: home }),
			join(home, ".pi", "todos", "rl-pi", "shared", "default.json"),
			"a bare tilde still has to name a file",
		);
	});

	it("wins over the config file, because the shell is the more specific instruction", () => {
		assert.equal(
			resolveStorePath({ cwd, sessionId: "abc", config: { taskScope: "memory" }, env: { [ENV_VAR]: "sprint-1" }, homeDir: home }),
			join(home, ".pi", "todos", "rl-pi", "shared", "sprint-1.json"),
		);
	});
});

describe("projectNamespace", () => {
	it("keeps projects with the same basename in separate namespaces", () => {
		const first = projectNamespace(join(cwd, "one", "project"));
		const second = projectNamespace(join(cwd, "two", "project"));
		assert.notEqual(first, second);
		assert.match(first, /^project-[a-f0-9]{16}$/);
		assert.match(second, /^project-[a-f0-9]{16}$/);
	});

	it("uses a bounded, path-safe directory name", () => {
		const namespace = projectNamespace(join(cwd, "a project/with spaces"));
		assert.ok(!namespace.includes("/") && !namespace.includes("\\"));
		assert.ok(namespace.length <= 81);
	});
});

describe("safeListName", () => {
	it("keeps a derived filename inside the directory it belongs to", () => {
		for (const hostile of ["../../etc/passwd", "/absolute/name", "..", ".", "  ", "a/b/c"]) {
			const name = safeListName(hostile);
			assert.ok(!name.includes("/") && !name.includes("\\"), `${hostile} produced a path`);
			assert.ok(!name.startsWith("."), `${hostile} produced a hidden file`);
			assert.ok(name.length <= 64);
		}
		assert.equal(safeListName("../../etc/passwd"), "passwd");
		assert.equal(safeListName(".."), "default");
	});

	it("keeps the readable characters a list name has", () => {
		assert.equal(safeListName("sprint-1.final_v2"), "sprint-1.final_v2");
		assert.equal(safeListName("Sprint 1").includes(" "), false);
		assert.equal(safeListName("board.json"), "board", "the extension is what adds the suffix");
	});
});

describe("the config file", () => {
	it("round-trips through loadTodoConfig", () => {
		saveTodoConfig(cwd, { taskScope: "project", autoClearCompleted: "never" }, home);
		assert.deepEqual(loadTodoConfig(cwd, home), { taskScope: "project", autoClearCompleted: "never" });
		assert.ok(readFileSync(configPath(), "utf-8").includes("project"));
	});

	it("drops values it does not know instead of trusting the file", () => {
		saveTodoConfig(cwd, { taskScope: "galactic" as never, autoClearCompleted: "always" as never }, home);
		assert.deepEqual(loadTodoConfig(cwd, home), {});
	});

	it("returns nothing when there is no file, and when the file is not an object", () => {
		assert.deepEqual(loadTodoConfig(cwd, home), {});
		mkdirSync(projectDir(), { recursive: true });
		writeFileSync(configPath(), "[1,2,3]", "utf-8");
		assert.deepEqual(loadTodoConfig(cwd, home), {});
		writeFileSync(configPath(), "{ broken", "utf-8");
		assert.deepEqual(loadTodoConfig(cwd, home), {}, "a hand-edited typo must not break the session");
	});

	it("keeps planNudge as a boolean and drops anything else", () => {
		saveTodoConfig(cwd, { planNudge: false }, home);
		assert.deepEqual(loadTodoConfig(cwd, home), { planNudge: false });

		saveTodoConfig(cwd, { planNudge: "no" as never }, home);
		assert.deepEqual(loadTodoConfig(cwd, home), {}, "an absent flag means on, so a typo must not read as off");
	});

	it("keeps a real widgetDensity and drops one the widget cannot render", () => {
		for (const density of ["full", "attention", "minimal"] as const) {
			saveTodoConfig(cwd, { widgetDensity: density }, home);
			assert.deepEqual(loadTodoConfig(cwd, home), { widgetDensity: density });
		}

		// `compact` and `off` are the names a reader would guess first; both have to be
		// dropped rather than reach the widget as an unknown density.
		for (const bogus of ["compact", "off", true, 12, null]) {
			saveTodoConfig(cwd, { widgetDensity: bogus as never }, home);
			assert.deepEqual(loadTodoConfig(cwd, home), {}, "an absent density means the default, not a broken row");
		}
	});

	it("does not read or migrate the old project-local config", () => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const legacy = join(cwd, ".pi", "tasks-config.json");
		writeFileSync(legacy, JSON.stringify({ taskScope: "memory" }), "utf-8");

		assert.deepEqual(loadTodoConfig(cwd, home), {});
		saveTodoConfig(cwd, { taskScope: "project" }, home);
		assert.equal(loadTodoConfig(cwd, home).taskScope, "project");
		assert.equal(readFileSync(legacy, "utf-8"), JSON.stringify({ taskScope: "memory" }));
	});
});
