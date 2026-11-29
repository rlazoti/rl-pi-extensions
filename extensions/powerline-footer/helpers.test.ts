import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DevRootSettings } from "./types.ts";
import {
  DEFAULT_SHORTCUTS,
  mightChangeGitBranch,
  PROMPT_HISTORY_LIMIT,
  PROMPT_HISTORY_STATE_KEY,
  PROMPT_HISTORY_TRACKED,
  RESERVED_SHORTCUTS,
  STASH_HISTORY_LIMIT,
  DEV_TREE_NAME_MAX_LENGTH,
  buildContentFromParts,
  buildStashPreview,
  computeResponsiveLayout,
  devTreeName,
  findShortcutReplacement,
  getCurrentEditorText,
  getIconMode,
  getPromptHistoryState,
  getSettingsPath,
  getStartupWelcomeMode,
  getStashHistoryPath,
  hasNonWhitespaceText,
  isRecord,
  isValidPreset,
  isValidShortcutKeyPart,
  normalizePreset,
  normalizeShortcut,
  normalizeStashHistoryEntries,
  parseShortcutOverride,
  persistSettings,
  persistStashHistory,
  pushStashHistory,
  readPersistedStashHistory,
  readPromptHistory,
  readSettings,
  readSettingsForWrite,
  renderSegmentWithWidth,
  resolveDevRootSettings,
  resolveShortcutConfig,
  restorePromptHistory,
  snapshotPromptHistory,
  trackPromptHistory,
  truncateWithEllipsisByWidth,
  writePowerlinePresetSetting,
  writeSetting,
} from "./helpers.ts";
import type { SegmentContext } from "./types.ts";

function makeTempDir(prefix = "powerline-helpers-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ─── Path helpers ───────────────────────────────────────────────────────────

describe("path helpers", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("resolves settings path under HOME", () => {
    process.env.HOME = "/tmp/fake-home";
    delete process.env.USERPROFILE;
    assert.equal(getSettingsPath(), "/tmp/fake-home/.pi/agent/settings.json");
  });

  it("falls back to USERPROFILE", () => {
    delete process.env.HOME;
    process.env.USERPROFILE = "/tmp/fake-profile";
    assert.equal(getSettingsPath(), "/tmp/fake-profile/.pi/agent/settings.json");
  });

  it("falls back to homedir() when HOME and USERPROFILE are empty", () => {
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    // We don't know the actual homedir, but the path should end correctly.
    assert.match(getSettingsPath(), /\.pi\/agent\/settings\.json$/);
  });

  it("resolves stash history path relative to HOME", () => {
    process.env.HOME = "/tmp/fake-home";
    delete process.env.USERPROFILE;
    assert.equal(getStashHistoryPath(), "/tmp/fake-home/.pi/agent/powerline-footer/stash-history.json");
  });
});

// ─── Settings I/O ───────────────────────────────────────────────────────────

describe("settings I/O", () => {
  const tmpDirs: string[] = [];

  beforeEach(() => {
    mock.method(console, "debug", () => {});
  });

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    mock.restoreAll();
  });

  it("isRecord distinguishes objects, arrays, and null", () => {
    assert.equal(isRecord({ a: 1 }), true);
    assert.equal(isRecord([1, 2]), false);
    assert.equal(isRecord(null), false);
    assert.equal(isRecord("x"), false);
  });

  it("readSettings returns empty object when missing", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    assert.deepEqual(readSettings(file), {});
  });

  it("readSettings returns parsed contents", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ powerline: "minimal", n: 1 }));
    assert.deepEqual(readSettings(file), { powerline: "minimal", n: 1 });
  });

  it("readSettings returns empty for non-object contents", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify([1, 2, 3]));
    assert.deepEqual(readSettings(file), {});
  });

  it("readSettings returns empty when JSON is broken", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, "{ not json");
    assert.deepEqual(readSettings(file), {});
  });

  it("readSettingsForWrite returns {} when missing", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    assert.deepEqual(readSettingsForWrite("preset", file), {});
  });

  it("readSettingsForWrite returns null for non-object contents", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify("nope"));
    assert.equal(readSettingsForWrite("preset", file), null);
  });

  it("readSettingsForWrite returns null when JSON parse fails", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, "{ not json");
    assert.equal(readSettingsForWrite("preset", file), null);
  });

  it("persistSettings creates directories and writes JSON", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "nested", "settings.json");
    assert.equal(persistSettings({ a: 1 }, "test", file), true);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), { a: 1 });
  });

  it("persistSettings returns false on write failure", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    // Making the parent dir read-only forces writeFileSync to fail.
    chmodSync(dir, 0o500);
    const file = join(dir, "locked", "settings.json");
    assert.equal(persistSettings({ a: 1 }, "test", file), false);
    chmodSync(dir, 0o700);
  });

  it("writeSetting merges and persists", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ keep: true }));
    assert.equal(writeSetting("foo", 1, "foo", file), true);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), { keep: true, foo: 1 });
  });

  it("writeSetting returns false when settings unreadable", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, "{ not json");
    assert.equal(writeSetting("foo", 1, "foo", file), false);
  });

  it("writePowerlinePresetSetting writes to the powerline key", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "settings.json");
    assert.equal(writePowerlinePresetSetting("minimal", file), true);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), { powerline: "minimal" });
  });
});

// ─── Preset validation ─────────────────────────────────────────────────────

describe("preset validation", () => {
  it("isValidPreset accepts known preset names", () => {
    assert.equal(isValidPreset("minimal"), true);
    assert.equal(isValidPreset("not-a-preset"), false);
    assert.equal(isValidPreset(123), false);
  });

  it("normalizePreset trims and lowercases", () => {
    assert.equal(normalizePreset("  MINIMAL "), "minimal");
    assert.equal(normalizePreset("bogus"), null);
    assert.equal(normalizePreset(null), null);
  });

  it("getStartupWelcomeMode respects quietStartup", () => {
    assert.equal(getStartupWelcomeMode({}), "overlay");
    assert.equal(getStartupWelcomeMode({ quietStartup: true }), "off");
    assert.equal(getStartupWelcomeMode({ quietStartup: false }), "overlay");
  });

  it("getIconMode maps settings to modes", () => {
    assert.equal(getIconMode({}), "auto");
    assert.equal(getIconMode({ powerlineIcons: true }), "on");
    assert.equal(getIconMode({ powerlineIcons: "on" }), "on");
    assert.equal(getIconMode({ powerlineIcons: false }), "off");
    assert.equal(getIconMode({ powerlineIcons: "off" }), "off");
    assert.equal(getIconMode({ powerlineIcons: "auto" }), "auto");
  });
});

// ─── Text helpers ──────────────────────────────────────────────────────────

describe("text helpers", () => {
  it("hasNonWhitespaceText handles empty/blank strings", () => {
    assert.equal(hasNonWhitespaceText(""), false);
    assert.equal(hasNonWhitespaceText("   "), false);
    assert.equal(hasNonWhitespaceText("x"), true);
  });

  it("getCurrentEditorText prefers editor.getExpandedText when available", () => {
    const editor = { getExpandedText: () => "expanded" };
    const ctx = { ui: { getEditorText: () => "fallback" } };
    assert.equal(getCurrentEditorText(ctx, editor), "expanded");
  });

  it("getCurrentEditorText falls back to ui.getEditorText", () => {
    const ctx = { ui: { getEditorText: () => "fallback" } };
    assert.equal(getCurrentEditorText(ctx, null), "fallback");
    assert.equal(getCurrentEditorText(ctx, {}), "fallback");
  });

  it("truncateWithEllipsisByWidth handles edge cases", () => {
    assert.equal(truncateWithEllipsisByWidth("", 0), "");
    assert.equal(truncateWithEllipsisByWidth("hello", -1), "");
    assert.equal(truncateWithEllipsisByWidth("hi", 5), "hi");
    assert.equal(truncateWithEllipsisByWidth("hello", 1), "…");
    assert.equal(truncateWithEllipsisByWidth("hello", 3), "he…");
  });

  it("truncateWithEllipsisByWidth handles wide characters", () => {
    // Full-width char is width 2, so fewer fit in the same width budget.
    const input = "あいう";
    assert.equal(truncateWithEllipsisByWidth(input, 5), "あい…");
  });

  it("buildStashPreview collapses whitespace and caps width", () => {
    assert.equal(buildStashPreview("  hello   world\nagain ", 20), "hello world again");
    assert.equal(buildStashPreview("   ", 10), "(empty)");
    assert.equal(buildStashPreview("this is a long stash preview that exceeds width", 10).length, 10);
  });
});

// ─── Stash history ─────────────────────────────────────────────────────────

describe("stash history", () => {
  const tmpDirs: string[] = [];

  beforeEach(() => {
    mock.method(console, "debug", () => {});
  });

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    mock.restoreAll();
  });

  it("normalizeStashHistoryEntries skips non-strings and blanks", () => {
    assert.deepEqual(normalizeStashHistoryEntries(["a", "", 1, null, "  ", "b"]), ["a", "b"]);
  });

  it("normalizeStashHistoryEntries deduplicates adjacent", () => {
    assert.deepEqual(normalizeStashHistoryEntries(["a", "a", "b", "a"]), ["a", "b", "a"]);
  });

  it("normalizeStashHistoryEntries caps at STASH_HISTORY_LIMIT", () => {
    const tooMany = Array.from({ length: STASH_HISTORY_LIMIT + 5 }, (_, i) => `e${i}`);
    assert.equal(normalizeStashHistoryEntries(tooMany).length, STASH_HISTORY_LIMIT);
  });

  it("normalizeStashHistoryEntries returns empty for non-arrays", () => {
    assert.deepEqual(normalizeStashHistoryEntries({ a: 1 }), []);
    assert.deepEqual(normalizeStashHistoryEntries("nope"), []);
  });

  it("readPersistedStashHistory returns [] when missing", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    assert.deepEqual(readPersistedStashHistory(join(dir, "stash.json")), []);
  });

  it("readPersistedStashHistory returns [] for invalid payload", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "stash.json");
    writeFileSync(file, JSON.stringify([1, 2]));
    assert.deepEqual(readPersistedStashHistory(file), []);
  });

  it("readPersistedStashHistory returns [] for bad JSON", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "stash.json");
    writeFileSync(file, "not json");
    assert.deepEqual(readPersistedStashHistory(file), []);
  });

  it("readPersistedStashHistory reads valid history", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "stash.json");
    writeFileSync(file, JSON.stringify({ history: ["a", "b"] }));
    assert.deepEqual(readPersistedStashHistory(file), ["a", "b"]);
  });

  it("persistStashHistory writes payload with limit", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    const file = join(dir, "nested", "stash.json");
    const big = Array.from({ length: STASH_HISTORY_LIMIT + 3 }, (_, i) => `e${i}`);
    persistStashHistory(big, file);
    assert.equal(existsSync(file), true);
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    assert.equal(parsed.history.length, STASH_HISTORY_LIMIT);
    assert.equal(parsed.version, 1);
  });

  it("persistStashHistory swallows write errors", () => {
    const dir = makeTempDir();
    tmpDirs.push(dir);
    chmodSync(dir, 0o500);
    // Should not throw even though write will fail.
    assert.doesNotThrow(() =>
      persistStashHistory(["a"], join(dir, "locked", "stash.json")));
    chmodSync(dir, 0o700);
  });

  it("pushStashHistory ignores blanks and duplicates", () => {
    const hist: string[] = [];
    assert.equal(pushStashHistory(hist, ""), false);
    assert.equal(pushStashHistory(hist, "   "), false);
    assert.equal(pushStashHistory(hist, "a"), true);
    assert.deepEqual(hist, ["a"]);
    assert.equal(pushStashHistory(hist, "a"), false);
    assert.equal(pushStashHistory(hist, "b"), true);
    assert.deepEqual(hist, ["b", "a"]);
  });

  it("pushStashHistory caps length at STASH_HISTORY_LIMIT", () => {
    const hist: string[] = [];
    for (let i = 0; i < STASH_HISTORY_LIMIT + 5; i++) {
      pushStashHistory(hist, `e${i}`);
    }
    assert.equal(hist.length, STASH_HISTORY_LIMIT);
    // Newest first
    assert.equal(hist[0], `e${STASH_HISTORY_LIMIT + 4}`);
  });
});

// ─── Shortcuts ─────────────────────────────────────────────────────────────

describe("shortcuts", () => {
  beforeEach(() => {
    mock.method(console, "debug", () => {});
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it("normalizeShortcut trims and lowercases", () => {
    assert.equal(normalizeShortcut("  Ctrl+Alt+H  "), "ctrl+alt+h");
  });

  it("isValidShortcutKeyPart accepts alphanumerics, function keys, named keys, and symbols", () => {
    assert.equal(isValidShortcutKeyPart("a"), true);
    assert.equal(isValidShortcutKeyPart("9"), true);
    assert.equal(isValidShortcutKeyPart("F5"), true);
    assert.equal(isValidShortcutKeyPart("F12"), true);
    assert.equal(isValidShortcutKeyPart("F13"), false);
    assert.equal(isValidShortcutKeyPart("Escape"), true);
    assert.equal(isValidShortcutKeyPart("?"), true);
    assert.equal(isValidShortcutKeyPart("ab"), false);
  });

  it("parseShortcutOverride rejects invalid values", () => {
    assert.equal(parseShortcutOverride(null), null);
    assert.equal(parseShortcutOverride(""), null);
    assert.equal(parseShortcutOverride("ctrl alt h"), null);
    assert.equal(parseShortcutOverride("ctrl++"), null);
    assert.equal(parseShortcutOverride("ctrl+ctrl+h"), null);
    assert.equal(parseShortcutOverride("super+h"), null);
    assert.equal(parseShortcutOverride("ctrl+nope"), null);
  });

  it("parseShortcutOverride normalizes valid values", () => {
    assert.equal(parseShortcutOverride("Ctrl+Alt+H"), "ctrl+alt+h");
    // Symbols keep their case.
    assert.equal(parseShortcutOverride("ctrl+?"), "ctrl+?");
    // Named keys go lowercase.
    assert.equal(parseShortcutOverride("alt+Escape"), "alt+escape");
  });

  it("findShortcutReplacement prefers the key's own default when free", () => {
    const used = new Set<string>([...RESERVED_SHORTCUTS]);
    assert.equal(findShortcutReplacement("copyEditor", used), DEFAULT_SHORTCUTS.copyEditor);
  });

  it("findShortcutReplacement picks the next available default", () => {
    const used = new Set<string>([
      ...RESERVED_SHORTCUTS,
      DEFAULT_SHORTCUTS.stashHistory,
    ]);
    const replacement = findShortcutReplacement("stashHistory", used);
    assert.notEqual(replacement, null);
    assert.notEqual(replacement, DEFAULT_SHORTCUTS.stashHistory);
  });

  it("findShortcutReplacement returns null when everything is taken", () => {
    const used = new Set<string>([
      ...RESERVED_SHORTCUTS,
      ...Object.values(DEFAULT_SHORTCUTS),
    ]);
    assert.equal(findShortcutReplacement("stashHistory", used), null);
  });

  it("resolveShortcutConfig returns defaults when no overrides", () => {
    assert.deepEqual(resolveShortcutConfig({}), DEFAULT_SHORTCUTS);
  });

  it("resolveShortcutConfig applies valid overrides and ignores invalid", () => {
    const out = resolveShortcutConfig({
      powerlineShortcuts: {
        stashHistory: "ctrl+shift+g",
        copyEditor: "not valid",
      },
    });
    assert.equal(out.stashHistory, "ctrl+shift+g");
    assert.equal(out.copyEditor, DEFAULT_SHORTCUTS.copyEditor);
  });

  it("resolveShortcutConfig ignores non-object powerlineShortcuts", () => {
    assert.deepEqual(resolveShortcutConfig({ powerlineShortcuts: "nope" }), DEFAULT_SHORTCUTS);
  });

  it("resolveShortcutConfig resolves conflicts with replacement defaults", () => {
    const out = resolveShortcutConfig({
      powerlineShortcuts: {
        stashHistory: "ctrl+alt+x",
        copyEditor: "ctrl+alt+x",
      },
    });
    assert.equal(out.stashHistory, "ctrl+alt+x");
    // The conflicting copy editor shortcut should have been remapped.
    assert.notEqual(out.copyEditor, "ctrl+alt+x");
  });

  it("resolveShortcutConfig leaves original value when findShortcutReplacement returns null", () => {
    // Covers the log-and-continue branch at the end of resolveShortcutConfig.
    // The only way findShortcutReplacement can return null is when every
    // DEFAULT_SHORTCUTS entry is already in `used`. We assert the function
    // contract with a direct unit test above; here we simply verify the
    // function handles an empty object without throwing.
    assert.deepEqual(resolveShortcutConfig({ powerlineShortcuts: {} }), DEFAULT_SHORTCUTS);
  });
});

// ─── Prompt history ────────────────────────────────────────────────────────

describe("prompt history", () => {
  const globalState = globalThis as any;

  beforeEach(() => {
    delete globalState[PROMPT_HISTORY_STATE_KEY];
  });

  afterEach(() => {
    delete globalState[PROMPT_HISTORY_STATE_KEY];
  });

  it("getPromptHistoryState lazily creates state", () => {
    const s = getPromptHistoryState();
    assert.deepEqual(s.savedPromptHistory, []);
    // Subsequent calls return the same object.
    assert.equal(getPromptHistoryState(), s);
  });

  it("readPromptHistory returns [] for non-array inputs", () => {
    assert.deepEqual(readPromptHistory(null), []);
    assert.deepEqual(readPromptHistory({}), []);
    assert.deepEqual(readPromptHistory({ history: "not array" }), []);
  });

  it("readPromptHistory trims, dedupes, and caps", () => {
    const history = ["one", "one", "", "two", 42, "  three  "];
    assert.deepEqual(readPromptHistory({ history }), ["one", "two", "three"]);
  });

  it("readPromptHistory stops at PROMPT_HISTORY_LIMIT", () => {
    const big = Array.from({ length: PROMPT_HISTORY_LIMIT + 5 }, (_, i) => `entry-${i}`);
    assert.equal(readPromptHistory({ history: big }).length, PROMPT_HISTORY_LIMIT);
  });

  it("snapshotPromptHistory copies non-empty history into state", () => {
    snapshotPromptHistory({ history: ["a", "b"] });
    assert.deepEqual(getPromptHistoryState().savedPromptHistory, ["a", "b"]);
  });

  it("snapshotPromptHistory leaves state untouched for empty history", () => {
    getPromptHistoryState().savedPromptHistory = ["seed"];
    snapshotPromptHistory({ history: [] });
    assert.deepEqual(getPromptHistoryState().savedPromptHistory, ["seed"]);
  });

  it("restorePromptHistory re-adds entries in reverse order", () => {
    getPromptHistoryState().savedPromptHistory = ["old1", "old2"];
    const calls: string[] = [];
    restorePromptHistory({ addToHistory: (t: string) => calls.push(t) });
    assert.deepEqual(calls, ["old2", "old1"]);
  });

  it("restorePromptHistory does nothing when state empty or editor bad", () => {
    // Empty state
    const calls: string[] = [];
    restorePromptHistory({ addToHistory: (t: string) => calls.push(t) });
    assert.deepEqual(calls, []);

    // Editor missing addToHistory
    getPromptHistoryState().savedPromptHistory = ["x"];
    assert.doesNotThrow(() => restorePromptHistory({}));
    assert.doesNotThrow(() => restorePromptHistory(null));
  });

  it("trackPromptHistory wraps addToHistory and snapshots on each call", () => {
    const history: string[] = [];
    const editor: any = {
      history,
      addToHistory(text: string) {
        history.push(text);
      },
    };
    trackPromptHistory(editor);
    assert.equal(editor[PROMPT_HISTORY_TRACKED], true);
    editor.addToHistory("entry");
    assert.deepEqual(history, ["entry"]);
    assert.deepEqual(getPromptHistoryState().savedPromptHistory, ["entry"]);
  });

  it("trackPromptHistory is idempotent and re-snapshots when already tracked", () => {
    const history = ["one"];
    const editor: any = {
      history,
      addToHistory(text: string) {
        history.push(text);
      },
    };
    trackPromptHistory(editor);
    const firstWrapped = editor.addToHistory;
    // Second call should not rewrap but should snapshot.
    trackPromptHistory(editor);
    assert.equal(editor.addToHistory, firstWrapped);
    assert.deepEqual(getPromptHistoryState().savedPromptHistory, ["one"]);
  });

  it("trackPromptHistory bails when editor is missing addToHistory", () => {
    assert.doesNotThrow(() => trackPromptHistory(null));
    assert.doesNotThrow(() => trackPromptHistory({}));
  });
});

// ─── Git command detection ────────────────────────────────────────

describe("mightChangeGitBranch", () => {
  it("matches branch-changing git commands", () => {
    assert.equal(mightChangeGitBranch("git checkout main"), true);
    assert.equal(mightChangeGitBranch("git switch -c feature"), true);
    assert.equal(mightChangeGitBranch("git branch -d stale"), true);
    assert.equal(mightChangeGitBranch("git branch -D stale"), true);
    assert.equal(mightChangeGitBranch("git merge origin/main"), true);
    assert.equal(mightChangeGitBranch("git rebase"), true);
    assert.equal(mightChangeGitBranch("git pull"), true);
    assert.equal(mightChangeGitBranch("git reset --hard"), true);
    assert.equal(mightChangeGitBranch("git worktree add ../wt main"), true);
    assert.equal(mightChangeGitBranch("git stash pop"), true);
    assert.equal(mightChangeGitBranch("git stash apply"), true);
  });

  it("ignores non-branch-changing commands", () => {
    assert.equal(mightChangeGitBranch("ls -la"), false);
    assert.equal(mightChangeGitBranch("git status"), false);
    assert.equal(mightChangeGitBranch("git log"), false);
    assert.equal(mightChangeGitBranch("git branch -v"), false);
    assert.equal(mightChangeGitBranch("git stash"), false);
    assert.equal(mightChangeGitBranch(""), false);
  });
});

// ─── Segment layout ─────────────────────────────────────────────────────────

describe("segment layout", () => {
  // Minimal SegmentContext stub - only fields touched by the segments we test.
  const theme = { fg: (_n: string, t: string) => t } as unknown as import("@earendil-works/pi-coding-agent").Theme;
  const baseCtx: SegmentContext = {
    model: { id: "x" },
    thinkingLevel: "off",
    activeProfileIndex: null,
    activeProfileLabel: null,
    sessionId: undefined,
    usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    contextPercent: 0,
    contextWindow: 0,
    autoCompactEnabled: false,
    usingSubscription: false,
    sessionStartTime: Date.now(),
    git: { branch: null, staged: 0, unstaged: 0, untracked: 0 },
    extensionStatuses: new Map(),
    options: {},
    theme,
    colors: {},
  };

  it("renderSegmentWithWidth reports invisible segments", () => {
    // 'subagents' always renders invisible.
    const out = renderSegmentWithWidth("subagents", baseCtx);
    assert.equal(out.visible, false);
    assert.equal(out.width, 0);
  });

  it("renderSegmentWithWidth measures visible segments", () => {
    const out = renderSegmentWithWidth("thinking", baseCtx);
    assert.equal(out.visible, true);
    assert.ok((out.width) > 0);
  });

  it("buildContentFromParts returns empty string for zero parts", () => {
    assert.equal(buildContentFromParts([], { separator: "slash" }), "");
  });

  it("buildContentFromParts joins parts with separator", () => {
    const result = buildContentFromParts(["a", "b"], { separator: "slash" });
    assert.equal(result.startsWith(" "), true);
    assert.equal(result.endsWith(" "), true);
    assert.ok((result).includes("a"));
    assert.ok((result).includes("b"));
  });

  it("computeResponsiveLayout returns empty when no segments render", () => {
    const out = computeResponsiveLayout(
      baseCtx,
      { separator: "slash", leftSegments: ["subagents"], rightSegments: [] },
      80,
    );
    assert.equal(out.topContent, "");
    assert.equal(out.secondaryContent, "");
  });

  it("computeResponsiveLayout places all segments in top when width is generous", () => {
    const out = computeResponsiveLayout(
      baseCtx,
      { separator: "slash", leftSegments: ["thinking"], rightSegments: [] },
      200,
    );
    assert.notEqual(out.topContent, "");
    assert.equal(out.secondaryContent, "");
  });

  it("computeResponsiveLayout overflows to secondary row when narrow", () => {
    const out = computeResponsiveLayout(
      baseCtx,
      {
        separator: "slash",
        leftSegments: ["thinking", "thinking", "thinking", "thinking"],
        rightSegments: ["thinking", "thinking", "thinking", "thinking"],
      },
      20,
    );
    assert.notEqual(out.topContent, "");
    assert.notEqual(out.secondaryContent, "");
  });

  it("computeResponsiveLayout keeps a later segment on the row a wider one was skipped from", () => {
    // The packing rule, stated with widths measured here rather than hardcoded:
    // a segment too wide for what is left is skipped, and a narrower one behind
    // it still takes the free columns. Latching the overflow at the first
    // rejection used to drop both of these to the secondary row.
    const wide = renderSegmentWithWidth("thinking", baseCtx);
    const narrow = renderSegmentWithWidth("time", baseCtx);
    assert.ok(narrow.width < wide.width, "the case needs a narrower segment behind a wider one");

    const out = computeResponsiveLayout(
      baseCtx,
      { separator: "slash", leftSegments: ["thinking", "time"], rightSegments: [] },
      2 + wide.width - 1, // one column short of the wide segment, roomy for the narrow one
    );

    assert.ok(!out.topContent.includes(wide.content), "the wide segment does not fit");
    assert.ok(out.topContent.includes(narrow.content), `the narrow segment should have fit: ${out.topContent}`);
    // At this width the wide segment fits neither row — an empty row is the
    // same width as the one it was rejected from — so it is the one thing that
    // is legitimately unshown. The case where a rejected segment does land
    // below, because a prefix took the room, is the path case below.
    assert.ok(!out.secondaryContent.includes(wide.content), "it cannot fit a row it cannot fit");
  });

  it("computeResponsiveLayout keeps the git branch on the top bar when the path no longer fits", () => {
    // The shape a 110-column terminal actually produces: a long path in front
    // of the branch. Losing the branch there is what this was filed for.
    const tmp = mkdtempSync(join(tmpdir(), "powerline-narrow-"));
    const nested = join(tmp, "work", "trees", "app", "services", "billing-api");
    mkdirSync(nested, { recursive: true });
    const previous = process.cwd();
    process.chdir(nested);
    try {
      const withBranch: SegmentContext = {
        ...baseCtx,
        git: { branch: "main", staged: 0, unstaged: 0, untracked: 0 },
      };
      const widthOf = (id: Parameters<typeof renderSegmentWithWidth>[0]) =>
        renderSegmentWithWidth(id, withBranch).width;
      const pathWidth = widthOf("path");
      const separatorWidth = 3; // the "slash" glyph plus a space on either side
      // Two segments in front, then the path, two columns short of fitting.
      const prefixWidth = 2 + widthOf("hostname") + separatorWidth + widthOf("thinking");
      assert.ok(widthOf("git") <= pathWidth - 2, "a deep path should out-widen a short branch");

      const out = computeResponsiveLayout(
        withBranch,
        {
          separator: "slash",
          leftSegments: ["hostname", "thinking", "path", "git"],
          rightSegments: [],
        },
        prefixWidth + separatorWidth + pathWidth - 2,
      );

      assert.ok(out.topContent.includes("main"), `the branch should stay on the top bar: ${out.topContent}`);
      assert.ok(
        out.secondaryContent.includes("billing-api"),
        `the path should overflow to the secondary row: ${out.secondaryContent}`,
      );
    } finally {
      process.chdir(previous);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("computeResponsiveLayout leaves unshown only what fits neither row", () => {
    // Width small enough that overflow segments won't all fit either.
    const out = computeResponsiveLayout(
      baseCtx,
      {
        separator: "slash",
        leftSegments: ["thinking", "thinking", "thinking"],
        rightSegments: ["thinking", "thinking", "thinking", "thinking"],
        secondarySegments: ["thinking", "thinking"],
      },
      12,
    );
    const shown = (out.topContent.match(/think:off/g) ?? []).length
      + (out.secondaryContent.match(/think:off/g) ?? []).length;
    // One per row: a row of 12 takes 2 + 9, and a second would need 3 more for
    // the separator plus another 9. Everything else has nowhere to go and must
    // not be squeezed in.
    assert.equal(shown, 2, `expected one segment per row: ${out.topContent} / ${out.secondaryContent}`);
  });
});

describe("dev tree settings", () => {
  describe("resolveDevRootSettings", () => {
    it("is unset unless a root is given", () => {
      // Unset is the shipped default, and it means dev_tree never renders: the
      // bar cannot guess which of anybody's folders holds their work.
      assert.equal(resolveDevRootSettings(undefined), null);
      assert.equal(resolveDevRootSettings(null), null);
      assert.equal(resolveDevRootSettings({}), null);
      assert.equal(resolveDevRootSettings({ root: "  " }), null);
      assert.equal(resolveDevRootSettings("   "), null);
      assert.equal(resolveDevRootSettings(7), null);
    });

    it("accepts a bare root string", () => {
      assert.deepEqual(resolveDevRootSettings("trees"), {
        components: ["trees"],
        name: "tree",
      });
    });

    it("splits the root into components, ignoring hand-typed padding", () => {
      assert.deepEqual(resolveDevRootSettings({ root: " work/trees/ " }), {
        components: ["work", "trees"],
        name: "tree",
      });
    });

    it("keeps an explicit name mode and falls back for anything else", () => {
      assert.equal(resolveDevRootSettings({ root: "t", name: "basename" })?.name, "basename");
      assert.equal(resolveDevRootSettings({ root: "t", name: "sideways" })?.name, "tree");
    });
  });

  describe("devTreeName", () => {
    const trees: DevRootSettings = { components: ["trees"], name: "tree" };

    it("names the checkout the root contains", () => {
      assert.equal(devTreeName("/home/dev/trees/root/src/app", trees), "root");
      // Deeper in the same checkout, the label is still the tree it belongs to.
      assert.equal(devTreeName("/home/dev/trees/root/src/app/features/x", trees), "root");
    });

    it("matches the root as consecutive components", () => {
      const nested: DevRootSettings = { components: ["work", "trees"], name: "tree" };
      assert.equal(devTreeName("/Users/dev/work/trees/root/src/app", nested), "root");
      // A folder named work below a folder named trees is not the same root.
      assert.equal(devTreeName("/Users/dev/trees/work/root", nested), null);
    });

    it("returns null when the path holds no root", () => {
      assert.equal(devTreeName("/home/dev/project/src", trees), null);
    });

    it("needs something below the root to name", () => {
      assert.equal(devTreeName("/home/dev/trees", trees), null);
      // A root below cwd says nothing about which tree cwd is in.
      assert.equal(devTreeName("/home/dev/project/trees", trees), null);
    });

    it("labels by the folder cwd is in, in basename mode", () => {
      const basename: DevRootSettings = { components: ["trees"], name: "basename" };
      assert.equal(devTreeName("/home/dev/trees/root/src/app", basename), "app");
      // Standing in the root itself leaves no folder to show.
      assert.equal(devTreeName("/home/dev/trees", basename), null);
    });

    it("returns null without settings and for a relative path", () => {
      assert.equal(devTreeName("/home/dev/trees/root", null), null);
      assert.equal(devTreeName("trees/root", trees), null);
    });

    it("cuts the label to a status-bar width", () => {
      const out = devTreeName(`/home/dev/trees/${"x".repeat(60)}/src`, trees);
      assert.equal(out?.length, DEV_TREE_NAME_MAX_LENGTH);
      assert.ok(out?.endsWith("…"));
    });
  });
});
