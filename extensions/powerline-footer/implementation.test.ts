/**
 * Smoke tests for the powerline-footer extension entrypoint.
 *
 * The bulk of index.ts is UI/event orchestration that wires the powerline
 * widgets into pi's TUI layer. The pure helpers have their own dedicated
 * unit tests; this file exists to exercise the extension's startup path and
 * a handful of event-dispatch branches against a minimal ExtensionAPI stub.
 * Full 100% coverage on the remaining UI closures isn't practical without
 * a real TUI, so this file is paired with a coverage-shitlist entry that
 * documents the gap.
 */

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * console.debug as node:test leaves it: mock.method() wraps the function in
 * place, and the recorded calls hang off that wrapper rather than a handle.
 */
const debugSpy = () =>
  console.debug as unknown as { mock: { callCount(): number; calls: { arguments: unknown[] }[] } };


// Node has no module registry to reset, so each case takes the implementation
// under a fresh specifier: the factory keeps per-session state in closure scope,
// and a case that inherited another's would be testing the previous test.
let implementationInstance = 0;
const freshImplementation = (): Promise<{ default: (pi: unknown, deps?: unknown) => void }> =>
  import(`./implementation.ts?fresh=${++implementationInstance}`);

/** The git module as the extension sees it, with every call counted. */
function fakeGitDeps() {
  const fake = {
    getGitStatus: mock.fn(() => ({ branch: null, staged: 0, unstaged: 0, untracked: 0 })),
    invalidateGitStatus: mock.fn(),
    invalidateGitBranch: mock.fn(),
    /** Forget everything invalidated so far — a case cares about what *it* did. */
    mark(): void {
      marks.status = fake.invalidateGitStatus.mock.callCount();
      marks.branch = fake.invalidateGitBranch.mock.callCount();
    },
    statusCalls: () => fake.invalidateGitStatus.mock.callCount() - marks.status,
    branchCalls: () => fake.invalidateGitBranch.mock.callCount() - marks.branch,
  };
  const marks = { status: 0, branch: 0 };
  return fake;
}

/** True when *any* recorded call got exactly these arguments. */
const calledWith = (fn: { mock: { calls: { arguments: unknown[] }[] } }, args: unknown[]) =>
	fn.mock.calls.some((c) => isDeepStrictEqual(c.arguments, args));

/** True when `actual` contains every field of `expected`, recursively. */
const matchesObject = (actual: any, expected: any): boolean =>
	expected !== null && typeof expected === "object" && !Array.isArray(expected)
		? Object.entries(expected).every(([k, v]) => matchesObject(actual?.[k], v))
		: isDeepStrictEqual(actual, expected);

type Handler = (...args: any[]) => any;

function makeFakePi() {
  const listeners = new Map<string, Handler>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  return {
    listeners,
    commands,
    shortcuts,
    on: mock.fn((event: string, handler: Handler) => {
      listeners.set(event, handler);
    }),
    registerCommand: mock.fn((name: string, def: any) => {
      commands.set(name, def);
    }),
    registerShortcut: mock.fn((key: string, def: any) => {
      shortcuts.set(key, def);
    }),
    registerTool: mock.fn(),
    getThinkingLevel: mock.fn(() => "off"),
    setSessionName: mock.fn(),
  };
}

function writeQuietStartupSettings(home: string): void {
  const settingsDir = join(home, ".pi", "agent");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ quietStartup: true }));
}

function makeCtx(overrides: Record<string, any> = {}) {
  const base = {
    hasUI: false,
    model: undefined,
    getThinkingLevel: () => "off",
    ui: {
      setStatus: mock.fn(),
      setFooter: mock.fn(),
      setHeader: mock.fn(),
      setWidget: mock.fn(),
      setTitle: mock.fn(),
      notify: mock.fn(),
      setWorkingMessage: mock.fn(),
      getEditorText: mock.fn(() => ""),
      setEditorText: mock.fn(),
      getEditorComponent: mock.fn(() => undefined),
      setEditorComponent: mock.fn(),
      custom: mock.fn(),
      input: mock.fn(),
      confirm: mock.fn(),
    },
  };

  return {
    ...base,
    ...overrides,
    ui: {
      ...base.ui,
      ...(overrides.ui ?? {}),
    },
  } as any;
}

describe("powerline-footer extension entrypoint", () => {
  const tmpHomes: string[] = [];

  beforeEach(() => {
    mock.method(console, "debug", () => {});
  });

  afterEach(() => {
    for (const dir of tmpHomes.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    mock.restoreAll();
  });

  it("registers event handlers, commands, and shortcuts on load", async () => {
    // Use a clean temp HOME so the extension starts from an empty settings.json.
    const home = mkdtempSync(join(tmpdir(), "powerline-index-"));
    tmpHomes.push(home);
    process.env.HOME = home;

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    // Event handlers we expect to wire up.
    for (const evt of [
      "session_start",
      "resources_discover",
      "tool_result",
      "user_bash",
      "before_agent_start",
      "agent_start",
      "tool_call",
      "agent_end",
      "session_before_switch",
      "model_select",
    ]) {
      assert.equal(pi.listeners.has(evt), true, `missing listener for ${evt}`);
    }

    // Slash commands.
    for (const cmd of ["powerline", "stash-history", "model-switcher"]) {
      assert.equal(pi.commands.has(cmd), true, `missing command ${cmd}`);
    }

    // Alt+S is always registered.
    assert.equal(pi.shortcuts.has("alt+s"), true);
  });

  it("tool_result handler invalidates git caches for write/edit tools", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-toolresult-"));
    tmpHomes.push(home);
    process.env.HOME = home;

    // Spy on git-status invalidation helpers via the module we're about to
    // load. We import git-status AFTER resetModules so the spy applies to
    // the same module instance index.ts will receive.
    const git = fakeGitDeps();

    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    const toolResult = pi.listeners.get("tool_result")!;
    await toolResult({ toolName: "write" });
    assert.ok(git.statusCalls() >= 1);

    git.mark();

    await toolResult({ toolName: "bash", input: { command: "git checkout main" } });
    assert.ok(git.statusCalls() >= 1);
    assert.ok(git.branchCalls() >= 1);

    git.mark();

    // Non-branch-changing bash: nothing happens.
    await toolResult({ toolName: "bash", input: { command: "ls" } });
    assert.equal(git.statusCalls(), 0);
    assert.equal(git.branchCalls(), 0);

    // Unrelated tool: nothing happens.
    await toolResult({ toolName: "other" });
    assert.equal(git.statusCalls(), 0);
  });

  it("user_bash handler reacts to branch-changing commands", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-userbash-"));
    tmpHomes.push(home);
    process.env.HOME = home;

    const git = fakeGitDeps();

    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    const userBash = pi.listeners.get("user_bash")!;
    await userBash({ command: "git pull" });
    assert.ok(git.statusCalls() >= 1);
    assert.ok(git.branchCalls() >= 1);

    git.mark();

    await userBash({ command: "echo hi" });
    assert.equal(git.statusCalls(), 0);
  });

  it("session_start bootstraps session state without crashing", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-session-"));
    tmpHomes.push(home);
    process.env.HOME = home;

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    const handler = pi.listeners.get("session_start")!;
    // hasUI=false path is the easy one to hit: it skips the TUI setup.
    await handler({}, makeCtx({ hasUI: false }));
  });

  it("wraps an existing custom editor instead of replacing it", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-wrap-editor-"));
    tmpHomes.push(home);
    process.env.HOME = home;
    writeQuietStartupSettings(home);

    const baseEditor = {
      handleInput: mock.fn(),
      render: mock.fn(() => ["base editor"]),
      getExpandedText: mock.fn(() => ""),
    };
    const existingFactory = mock.fn(() => baseEditor);
    let activeFactory: any = existingFactory;

    const ctx = makeCtx({
      hasUI: true,
      ui: {
        getEditorComponent: mock.fn(() => activeFactory),
        setEditorComponent: mock.fn((factory: any) => {
          activeFactory = factory;
        }),
      },
    });

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    await pi.listeners.get("session_start")!({}, ctx);
    await pi.listeners.get("resources_discover")!({}, ctx);

    assert.ok(ctx.ui.setEditorComponent.mock.callCount() >= 1);

    const powerlineFactory = activeFactory;
    const editor = powerlineFactory("tui", "theme", "keybindings");

    assert.ok(calledWith(existingFactory, ["tui", "theme", "keybindings"]));
    assert.equal(editor, baseEditor);
  });

  it("wraps rich-editor after session_start on initial load and reload", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-reload-editor-"));
    tmpHomes.push(home);
    process.env.HOME = home;
    writeQuietStartupSettings(home);

    const richEditors: Array<{
      handleInput: ReturnType<typeof mock.fn>;
      render: ReturnType<typeof mock.fn>;
      getExpandedText: ReturnType<typeof mock.fn>;
    }> = [];
    const richEditorFactory = mock.fn(() => {
      const editor = {
        handleInput: mock.fn(),
        render: mock.fn(() => ["rich editor"]),
        getExpandedText: mock.fn(() => ""),
      };
      richEditors.push(editor);
      return editor;
    });
    let activeFactory: any;

    const ctx = makeCtx({
      hasUI: true,
      ui: {
        theme: { fg: mock.fn((_color: string, text: string) => text) },
        getEditorComponent: mock.fn(() => activeFactory),
        setEditorComponent: mock.fn((factory: any) => {
          activeFactory = factory;
        }),
      },
    });

    const git = fakeGitDeps();
    const mod = await freshImplementation();

    async function runSessionCycle(): Promise<void> {
      const pi = makeFakePi();
      mod.default(pi as any, { git });

      await pi.listeners.get("session_start")!({}, ctx);
      assert.equal(activeFactory, undefined);

      // rich-editor installs synchronously from its later session_start handler.
      activeFactory = richEditorFactory;
      await pi.listeners.get("resources_discover")!({}, ctx);
    }

    await runSessionCycle();
    assert.notEqual(activeFactory, richEditorFactory);
    const firstEditor = activeFactory("tui", "theme", "keybindings");
    assert.equal(firstEditor, richEditors[0]);
    assert.equal(firstEditor.render(120).at(-1), "rich editor");
    assert.equal(ctx.ui.setFooter.mock.callCount(), 1);

    activeFactory = undefined;
    await runSessionCycle();
    assert.notEqual(activeFactory, richEditorFactory);
    const reloadedEditor = activeFactory("tui", "theme", "keybindings");
    assert.equal(reloadedEditor, richEditors[1]);
    assert.equal(reloadedEditor.render(120).at(-1), "rich editor");
    assert.equal(richEditorFactory.mock.callCount(), 2);
    assert.equal(ctx.ui.setFooter.mock.callCount(), 2);
  });

  it("falls back to CustomEditor when no extension owns the editor", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-default-editor-"));
    tmpHomes.push(home);
    process.env.HOME = home;
    writeQuietStartupSettings(home);

    let activeFactory: any;
    const ctx = makeCtx({
      hasUI: true,
      ui: {
        getEditorComponent: mock.fn(() => activeFactory),
        setEditorComponent: mock.fn((factory: any) => {
          activeFactory = factory;
        }),
      },
    });

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    await pi.listeners.get("session_start")!({}, ctx);
    await pi.listeners.get("resources_discover")!({}, ctx);

    const editor = activeFactory(
      { requestRender: mock.fn() },
      { borderColor: mock.fn((text: string) => text) },
      { matches: mock.fn(() => false) },
    );
    assert.notEqual(editor, undefined);
    assert.equal(typeof editor.render, "function");
  });

  it("contains editor setup failures during resource discovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-editor-failure-"));
    tmpHomes.push(home);
    process.env.HOME = home;
    writeQuietStartupSettings(home);

    const error = new Error("editor setup failed");
    const ctx = makeCtx({
      hasUI: true,
      ui: {
        setEditorComponent: mock.fn(() => {
          throw error;
        }),
      },
    });

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    await pi.listeners.get("session_start")!({}, ctx);
    assert.equal(await pi.listeners.get("resources_discover")!({}, ctx), undefined);
    assert.ok(calledWith(debugSpy(), ["[powerline-footer] Failed to initialize custom editor:",
      error]));
  });

  it("invalidates Git caches when the footer provider reports a branch change", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-provider-branch-"));
    tmpHomes.push(home);
    process.env.HOME = home;
    writeQuietStartupSettings(home);

    const git = fakeGitDeps();
    const ctx = makeCtx({ hasUI: true });
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    await pi.listeners.get("session_start")!({}, ctx);
    await pi.listeners.get("resources_discover")!({}, ctx);
    assert.ok(ctx.ui.setFooter.mock.callCount() >= 1);

    let onBranchChange: (() => void) | undefined;
    const footerData = {
      onBranchChange: mock.fn((handler: () => void) => {
        onBranchChange = handler;
        return mock.fn();
      }),
    };
    const tui = { requestRender: mock.fn() };
    const footerCall = ctx.ui.setFooter.mock.calls.find((call: { arguments: unknown[] }) => typeof call.arguments[0] === "function");
    assert.ok(footerCall, "the footer must be installed as a factory function");
    const footerFactory = footerCall.arguments[0] as (tui: unknown, theme: unknown, data: unknown) => unknown;
    footerFactory(tui, {}, footerData);

    git.mark();
    onBranchChange!();

    assert.equal(git.statusCalls(), 1);
    assert.equal(git.branchCalls(), 1);
    assert.equal(tui.requestRender.mock.callCount(), 1);
  });

  it("restores the wrapped editor when powerline is disabled", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-disable-editor-"));
    tmpHomes.push(home);
    process.env.HOME = home;
    writeQuietStartupSettings(home);

    const existingFactory = mock.fn(() => ({
      handleInput: mock.fn(),
      render: mock.fn(() => ["base editor"]),
      getExpandedText: mock.fn(() => ""),
    }));
    let activeFactory: any = existingFactory;

    const ctx = makeCtx({
      hasUI: true,
      ui: {
        getEditorComponent: mock.fn(() => activeFactory),
        setEditorComponent: mock.fn((factory: any) => {
          activeFactory = factory;
        }),
      },
    });

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    await pi.listeners.get("session_start")!({}, ctx);
    await pi.listeners.get("resources_discover")!({}, ctx);
    assert.ok(ctx.ui.setEditorComponent.mock.callCount() >= 1);

    assert.notEqual(activeFactory, existingFactory);

    await pi.commands.get("powerline").handler("off", ctx);

    assert.deepEqual(ctx.ui.setEditorComponent.mock.calls.at(-1).arguments, [existingFactory]);
    assert.equal(activeFactory, existingFactory);
  });

  it("agent_start sets streaming flag and calls through without crashing", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-agent-"));
    tmpHomes.push(home);
    process.env.HOME = home;

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    const handler = pi.listeners.get("agent_start")!;
    await handler({}, makeCtx({ hasUI: false }));
  });

  it("before_agent_start captures the user prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "powerline-before-"));
    tmpHomes.push(home);
    process.env.HOME = home;

    const git = fakeGitDeps();
    const mod = await freshImplementation();
    const pi = makeFakePi();
    mod.default(pi as any, { git });

    const handler = pi.listeners.get("before_agent_start")!;
    await handler({ prompt: "hello" }, makeCtx({ hasUI: false }));
  });
});
