import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import { renderSegment, SEGMENTS } from "./segments.ts";
import type { DevRootSettings, SegmentContext } from "./types.ts";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

const theme = {
  fg: (_name: string, text: string) => text,
} as unknown as import("@earendil-works/pi-coding-agent").Theme;

function makeCtx(overrides: Partial<SegmentContext> = {}): SegmentContext {
  return {
    model: undefined,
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
    ...overrides,
  };
}

describe("renderSegment", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // Force deterministic icon/sep behaviour in every test.
    process.env.POWERLINE_NO_ICONS = "1";
    delete process.env.POWERLINE_NERD_FONTS;
    delete process.env.GHOSTTY_RESOURCES_DIR;
    delete process.env.TERM_PROGRAM;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    mock.restoreAll();
  });

  it("returns an invisible rendered segment for unknown ids", () => {
    const out = renderSegment("not-a-segment" as any, makeCtx());
    assert.deepEqual(out, { content: "", visible: false });
  });

  describe("pi segment", () => {
    it("is invisible when icons are disabled", () => {
      const out = renderSegment("pi", makeCtx());
      assert.equal(out.visible, false);
    });

    it("renders when nerd fonts are available", () => {
      process.env.POWERLINE_NO_ICONS = "0";
      process.env.POWERLINE_NERD_FONTS = "1";
      const out = renderSegment("pi", makeCtx());
      assert.equal(out.visible, true);
      assert.ok((out.content.length) > 0);
    });
  });

  describe("model segment", () => {
    it("falls back to no-model when model is missing", () => {
      const out = renderSegment("model", makeCtx());
      assert.ok((stripAnsi(out.content)).includes("no-model"));
    });

    it("strips the 'Claude ' prefix", () => {
      const out = renderSegment(
        "model",
        makeCtx({ model: { id: "claude-3", name: "Claude Sonnet 3.7" } as any }),
      );
      assert.ok((stripAnsi(out.content)).includes("Sonnet 3.7"));
      assert.ok(!(stripAnsi(out.content)).includes("Claude Sonnet"));
    });

    it("defaults thinking level to 'off' when thinkingLevel is empty", () => {
      // Model has reasoning=true but thinkingLevel is "", triggers || "off".
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "x", name: "Sonnet", reasoning: true } as any,
          thinkingLevel: "",
          options: { model: { showThinkingLevel: true } },
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("off"));
    });

    it("renders max thinking as max rather than off", () => {
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "gpt-5.6-sol", name: "GPT-5.6 SOL", reasoning: true } as any,
          thinkingLevel: "max",
          options: { model: { showThinkingLevel: true } },
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("max"));
      assert.ok(!(stripAnsi(out.content)).includes("off"));
    });

    it("shows thinking level and profile number when reasoning is on", () => {
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "claude-3", name: "Sonnet", reasoning: true } as any,
          thinkingLevel: "high",
          activeProfileIndex: 1,
          options: { model: { showThinkingLevel: true } },
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("Sonnet"));
      assert.ok((stripAnsi(out.content)).includes("(P2)"));
    });

    it("appends profile suffix without thinking when reasoning is off", () => {
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "claude-3", name: "Sonnet" } as any,
          activeProfileIndex: 2,
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("(P3)"));
    });

    it("uses profile label when active", () => {
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "x" } as any,
          activeProfileIndex: 0,
          activeProfileLabel: "my-profile",
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("my-profile"));
    });

    it("omits thinking level when the option is false", () => {
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "x", name: "Sonnet", reasoning: true } as any,
          thinkingLevel: "high",
          options: { model: { showThinkingLevel: false } },
        }),
      );
      assert.doesNotMatch(stripAnsi(out.content), /think|high/);
    });

    it("falls back to id when name is missing", () => {
      const out = renderSegment(
        "model",
        makeCtx({ model: { id: "gpt-5" } as any }),
      );
      assert.ok((stripAnsi(out.content)).includes("gpt-5"));
    });

    it("skips thinking level with no options when reasoning is off", () => {
      // Hits the opts.showThinkingLevel !== false check with no model.reasoning.
      const out = renderSegment(
        "model",
        makeCtx({ model: { id: "gpt-5", name: "GPT-5" } as any }),
      );
      assert.equal(stripAnsi(out.content), "GPT-5");
    });

    it("handles unknown thinking levels", () => {
      const out = renderSegment(
        "model",
        makeCtx({
          model: { id: "x", name: "Sonnet", reasoning: true } as any,
          thinkingLevel: "weird",
          options: { model: { showThinkingLevel: true } },
        }),
      );
      // thinkingText falls back to "off" when level is unknown.
      assert.ok((stripAnsi(out.content)).includes("off"));
    });
  });

  describe("dev tree segment", () => {
    // The layout is configured, not assumed: without `powerlineDevRoot` the
    // segment has nothing to look for, and no folder shape is hard-coded.
    const trees: DevRootSettings = { components: ["trees"], name: "tree" };

    it("stays hidden when no dev root is configured", () => {
      mock.method(process, "cwd", () => "/home/dev/trees/root/src/app");
      const out = renderSegment("dev_tree", makeCtx());
      assert.deepEqual(out, { content: "", visible: false });
    });

    it("names the tree the configured root contains", () => {
      mock.method(process, "cwd", () => "/home/dev/trees/root/src/app");
      const out = renderSegment("dev_tree", makeCtx({ devRootSettings: trees }));
      assert.equal(out.visible, true);
      assert.equal(stripAnsi(out.content), "root");
    });

    it("keeps naming the tree deeper inside the checkout", () => {
      mock.method(process, "cwd", () => "/home/dev/trees/root/src/app/features/x");
      const out = renderSegment("dev_tree", makeCtx({ devRootSettings: trees }));
      assert.equal(stripAnsi(out.content), "root");
    });

    it("is invisible when cwd is outside the configured root", () => {
      mock.method(process, "cwd", () => "/tmp/project");
      const out = renderSegment("dev_tree", makeCtx({ devRootSettings: trees }));
      assert.deepEqual(out, { content: "", visible: false });
    });

    it("renders a tree icon when icons are enabled", () => {
      process.env.POWERLINE_NO_ICONS = "0";
      mock.method(process, "cwd", () => "/home/dev/trees/root/src/app");
      const out = renderSegment("dev_tree", makeCtx({ devRootSettings: trees }));
      assert.equal(stripAnsi(out.content), "\u{1F333} root");
    });
  });

  describe("path segment", () => {
    it("renders the basename by default", () => {
      mock.method(process, "cwd", () => "/tmp/work/project");
      const out = renderSegment("path", makeCtx());
      assert.equal(stripAnsi(out.content), "project");
    });

    it("expands home prefix in abbreviated mode", () => {
      mock.method(process, "cwd", () => "/home/user/src");
      const home = process.env.HOME;
      process.env.HOME = "/home/user";
      const out = renderSegment(
        "path",
        makeCtx({ options: { path: { mode: "abbreviated", maxLength: 100 } } }),
      );
      assert.ok((stripAnsi(out.content)).includes("~/src"));
      if (home) process.env.HOME = home;
      else delete process.env.HOME;
    });

    it("strips /work/ prefix", () => {
      mock.method(process, "cwd", () => "/work/repo");
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const out = renderSegment(
        "path",
        makeCtx({ options: { path: { mode: "abbreviated", maxLength: 100 } } }),
      );
      assert.equal(stripAnsi(out.content), "repo");
    });

    it("truncates long paths in abbreviated mode", () => {
      mock.method(process, "cwd", () => "/very/long/path/to/project");
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const out = renderSegment(
        "path",
        makeCtx({ options: { path: { mode: "abbreviated", maxLength: 10 } } }),
      );
      const plain = stripAnsi(out.content);
      assert.equal(plain.startsWith("…"), true);
      assert.ok((plain.length) <= 10);
    });

    it("uses default maxLength when none provided in abbreviated mode", () => {
      // Hits the `opts.maxLength ?? 40` fallback with a >40-char path.
      const long = "/a/really/really/really/long/path/that/is/way/beyond/forty/characters/deep";
      mock.method(process, "cwd", () => long);
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const out = renderSegment(
        "path",
        makeCtx({ options: { path: { mode: "abbreviated" } } }),
      );
      const plain = stripAnsi(out.content);
      assert.equal(plain.startsWith("…"), true);
      assert.ok((plain.length) <= 40);
    });

    it("uses full mode without truncation", () => {
      mock.method(process, "cwd", () => "/a/b/c/d");
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const out = renderSegment(
        "path",
        makeCtx({ options: { path: { mode: "full" } } }),
      );
      assert.equal(stripAnsi(out.content), "/a/b/c/d");
    });

    it("returns root when basename would be empty", () => {
      mock.method(process, "cwd", () => "/");
      const out = renderSegment("path", makeCtx());
      assert.equal(stripAnsi(out.content), "/");
    });
  });

  describe("git segment", () => {
    it("is invisible when no branch and no changes", () => {
      const out = renderSegment("git", makeCtx());
      assert.equal(out.visible, false);
    });

    it("renders branch when provided", () => {
      const out = renderSegment(
        "git",
        makeCtx({ git: { branch: "main", staged: 0, unstaged: 0, untracked: 0 } }),
      );
      assert.ok((stripAnsi(out.content)).includes("main"));
    });

    it("defaults showBranch to true when options omit it", () => {
      // Hits opts.showBranch !== false with an absent flag.
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: "feature", staged: 0, unstaged: 0, untracked: 0 },
          options: { git: {} },
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("feature"));
    });

    it("marks dirty when only untracked files are present", () => {
      // Short-circuit OR means the untracked arm only runs when staged and
      // unstaged are both zero.
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: "main", staged: 0, unstaged: 0, untracked: 2 },
        }),
      );
      assert.equal(out.visible, true);
      assert.ok((stripAnsi(out.content)).includes("?2"));
    });

    it("renders indicators when branch is null but showBranch remains true", () => {
      // Covers the `content += indicatorText` path where content is empty
      // string but showBranch is still truthy.
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: null, staged: 0, unstaged: 2, untracked: 0 },
        }),
      );
      assert.equal(out.visible, true);
      assert.ok((stripAnsi(out.content)).includes("*2"));
    });

    it("renders indicators with branch", () => {
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: "main", staged: 1, unstaged: 2, untracked: 3 },
        }),
      );
      const plain = stripAnsi(out.content);
      assert.ok((plain).includes("main"));
      assert.ok((plain).includes("*2"));
      assert.ok((plain).includes("+1"));
      assert.ok((plain).includes("?3"));
    });

    it("respects per-indicator visibility options", () => {
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: "main", staged: 1, unstaged: 2, untracked: 3 },
          options: {
            git: {
              showBranch: true,
              showStaged: false,
              showUnstaged: false,
              showUntracked: false,
            },
          },
        }),
      );
      const plain = stripAnsi(out.content);
      assert.doesNotMatch(plain, /\*|\+|\?\d/);
    });

    it("shows indicators without branch when showBranch=false", () => {
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: null, staged: 1, unstaged: 0, untracked: 0 },
          options: { git: { showBranch: false, showStaged: true } },
        }),
      );
      assert.equal(out.visible, true);
      assert.ok((stripAnsi(out.content)).includes("+1"));
    });

    it("shows git icon with indicators when nerd fonts are active and showBranch=false", () => {
      process.env.POWERLINE_NO_ICONS = "0";
      process.env.POWERLINE_NERD_FONTS = "1";
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: null, staged: 1, unstaged: 0, untracked: 0 },
          options: { git: { showBranch: false, showStaged: true } },
        }),
      );
      assert.equal(out.visible, true);
      // Nerd font glyph adds extra bytes beyond the plain "+1".
      assert.ok((out.content.length) > 3);
    });

    it("is invisible when branch hidden and no indicators", () => {
      const out = renderSegment(
        "git",
        makeCtx({
          git: { branch: "main", staged: 0, unstaged: 0, untracked: 0 },
          options: { git: { showBranch: false } },
        }),
      );
      assert.equal(out.visible, false);
    });
  });

  describe("thinking segment", () => {
    it("renders low level with thinking color", () => {
      const out = renderSegment("thinking", makeCtx({ thinkingLevel: "low" }));
      assert.equal(stripAnsi(out.content), "think:low");
    });

    it("renders high level with rainbow", () => {
      const out = renderSegment("thinking", makeCtx({ thinkingLevel: "high" }));
      assert.equal(stripAnsi(out.content), "think:high");
      // Rainbow emits multiple ANSI escapes.
      assert.ok((out.content.split("\x1b[").length) > 3);
    });

    it("renders max level with rainbow", () => {
      const out = renderSegment("thinking", makeCtx({ thinkingLevel: "max" }));
      assert.equal(stripAnsi(out.content), "think:max");
      assert.ok((out.content.split("\x1b[").length) > 3);
    });

    it("passes unknown levels through", () => {
      const out = renderSegment("thinking", makeCtx({ thinkingLevel: "weird" }));
      assert.equal(stripAnsi(out.content), "think:weird");
    });

    it("defaults to off when thinking level is empty", () => {
      const out = renderSegment("thinking", makeCtx({ thinkingLevel: "" }));
      assert.equal(stripAnsi(out.content), "think:off");
    });
  });

  it("subagents segment is always invisible", () => {
    assert.equal(renderSegment("subagents", makeCtx()).visible, false);
  });

  describe("token segments", () => {
    it("token_in invisible when zero", () => {
      assert.equal(renderSegment("token_in", makeCtx()).visible, false);
    });

    it("token_in formats counts", () => {
      const out = renderSegment(
        "token_in",
        makeCtx({ usageStats: { input: 12345, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }),
      );
      assert.ok((stripAnsi(out.content)).includes("12k"));
    });

    it("token_out handles output", () => {
      const out = renderSegment(
        "token_out",
        makeCtx({ usageStats: { input: 0, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0 } }),
      );
      assert.ok((stripAnsi(out.content)).includes("500"));
    });

    it("token_out invisible when zero", () => {
      assert.equal(renderSegment("token_out", makeCtx()).visible, false);
    });

    it("token_total sums all usage fields", () => {
      const out = renderSegment(
        "token_total",
        makeCtx({
          usageStats: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0, cost: 0 },
        }),
      );
      // formatTokens renders 3000 as 3.0k
      assert.match(stripAnsi(out.content), /3\.0k/);
    });

    it("token_total formats >=1M", () => {
      const out = renderSegment(
        "token_total",
        makeCtx({
          usageStats: { input: 1_500_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        }),
      );
      assert.match(stripAnsi(out.content), /1\.5M/);
    });

    it("token_total formats >=10M", () => {
      const out = renderSegment(
        "token_total",
        makeCtx({
          usageStats: { input: 25_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        }),
      );
      assert.match(stripAnsi(out.content), /25M/);
    });

    it("token_total formats >=10k as Nk", () => {
      const out = renderSegment(
        "token_total",
        makeCtx({
          usageStats: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        }),
      );
      assert.match(stripAnsi(out.content), /50k/);
    });

    it("token_total formats <1000 as raw number", () => {
      const out = renderSegment(
        "token_total",
        makeCtx({
          usageStats: { input: 42, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        }),
      );
      assert.ok((stripAnsi(out.content)).includes("42"));
    });

    it("token_total invisible when zero", () => {
      assert.equal(renderSegment("token_total", makeCtx()).visible, false);
    });
  });

  describe("cost segment", () => {
    it("is invisible when free and no subscription", () => {
      assert.equal(renderSegment("cost", makeCtx()).visible, false);
    });

    it("renders dollar amount", () => {
      const out = renderSegment(
        "cost",
        makeCtx({
          usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1.234 },
        }),
      );
      assert.equal(stripAnsi(out.content), "$1.23");
    });

    it("renders (sub) when using subscription", () => {
      const out = renderSegment(
        "cost",
        makeCtx({ usingSubscription: true }),
      );
      assert.equal(stripAnsi(out.content), "(sub)");
    });
  });

  describe("context segments", () => {
    it("context_pct renders percent and window", () => {
      const out = renderSegment(
        "context_pct",
        makeCtx({ contextPercent: 42.5, contextWindow: 200_000 }),
      );
      assert.match(stripAnsi(out.content), /42\.5%.*200k/);
    });

    it("context_pct includes auto indicator when enabled and nerd fonts on", () => {
      process.env.POWERLINE_NO_ICONS = "0";
      process.env.POWERLINE_NERD_FONTS = "1";
      const out = renderSegment(
        "context_pct",
        makeCtx({ contextPercent: 50, contextWindow: 100_000, autoCompactEnabled: true }),
      );
      // The auto icon is a nerd-font glyph, so presence is reflected by length.
      assert.ok((out.content.length) > 10);
    });

    it("context_total invisible with no window", () => {
      assert.equal(renderSegment("context_total", makeCtx()).visible, false);
    });

    it("context_total shows window size", () => {
      const out = renderSegment(
        "context_total",
        makeCtx({ contextWindow: 128_000 }),
      );
      assert.match(stripAnsi(out.content), /128k/);
    });
  });

  describe("time_spent segment", () => {
    it("invisible when < 1s elapsed", () => {
      const out = renderSegment(
        "time_spent",
        makeCtx({ sessionStartTime: Date.now() - 500 }),
      );
      assert.equal(out.visible, false);
    });

    it("formats seconds", () => {
      const out = renderSegment(
        "time_spent",
        makeCtx({ sessionStartTime: Date.now() - 5_000 }),
      );
      assert.match(stripAnsi(out.content), /\ds/);
    });

    it("formats minutes", () => {
      const out = renderSegment(
        "time_spent",
        makeCtx({ sessionStartTime: Date.now() - 125_000 }),
      );
      assert.match(stripAnsi(out.content), /\dm\ds/);
    });

    it("formats hours", () => {
      const out = renderSegment(
        "time_spent",
        makeCtx({ sessionStartTime: Date.now() - 3_700_000 }),
      );
      assert.match(stripAnsi(out.content), /\dh\dm/);
    });
  });

  describe("time segment", () => {
    it("renders 24h time by default", () => {
      mock.timers.enable({ apis: ["Date"], now: new Date(2025, 0, 1, 14, 30, 45) });
      const out = renderSegment("time", makeCtx());
      assert.equal(stripAnsi(out.content), "14:30");
      mock.timers.reset();
    });

    it("renders 12h time with am/pm", () => {
      mock.timers.enable({ apis: ["Date"], now: new Date(2025, 0, 1, 14, 5, 0) });
      const out = renderSegment(
        "time",
        makeCtx({ options: { time: { format: "12h" } } }),
      );
      assert.equal(stripAnsi(out.content), "2:05pm");
      mock.timers.reset();
    });

    it("renders am prefix correctly at midnight", () => {
      mock.timers.enable({ apis: ["Date"], now: new Date(2025, 0, 1, 0, 30, 0) });
      const out = renderSegment(
        "time",
        makeCtx({ options: { time: { format: "12h" } } }),
      );
      assert.equal(stripAnsi(out.content), "12:30am");
      mock.timers.reset();
    });

    it("includes seconds when requested", () => {
      mock.timers.enable({ apis: ["Date"], now: new Date(2025, 0, 1, 10, 9, 8) });
      const out = renderSegment(
        "time",
        makeCtx({ options: { time: { showSeconds: true } } }),
      );
      assert.equal(stripAnsi(out.content), "10:09:08");
      mock.timers.reset();
    });
  });

  describe("session segment", () => {
    it("renders short session id", () => {
      const out = renderSegment(
        "session",
        makeCtx({ sessionId: "abcdef1234567890" }),
      );
      assert.equal(stripAnsi(out.content), "abcdef12");
    });

    it("renders 'new' without a session id", () => {
      const out = renderSegment("session", makeCtx());
      assert.equal(stripAnsi(out.content), "new");
    });
  });

  describe("hostname segment", () => {
    it("returns the hostname's short form", () => {
      const out = renderSegment("hostname", makeCtx());
      assert.equal(out.visible, true);
      assert.ok((out.content.length) > 0);
    });
  });

  describe("cache segments", () => {
    it("cache_read invisible when zero", () => {
      assert.equal(renderSegment("cache_read", makeCtx()).visible, false);
    });

    it("cache_read shows read count", () => {
      const out = renderSegment(
        "cache_read",
        makeCtx({
          usageStats: { input: 0, output: 0, cacheRead: 12_345, cacheWrite: 0, cost: 0 },
        }),
      );
      assert.match(stripAnsi(out.content), /12k/);
    });

    it("cache_write invisible when zero", () => {
      assert.equal(renderSegment("cache_write", makeCtx()).visible, false);
    });

    it("cache_write shows write count", () => {
      const out = renderSegment(
        "cache_write",
        makeCtx({
          usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 2_000, cost: 0 },
        }),
      );
      assert.match(stripAnsi(out.content), /2\.0k/);
    });
  });

  describe("extension_statuses segment", () => {
    it("invisible when map is empty", () => {
      assert.equal(renderSegment("extension_statuses", makeCtx()).visible, false);
    });

    it("joins multiple compact statuses", () => {
      const statuses = new Map([
        ["ext1", "MCP: 6 servers"],
        ["ext2", "Glimpse G · "],
      ]);
      const out = renderSegment("extension_statuses", makeCtx({ extensionStatuses: statuses }));
      assert.ok((stripAnsi(out.content)).includes("MCP: 6 servers"));
      // Trailing separator should be stripped from the second value.
      assert.ok((stripAnsi(out.content)).includes("Glimpse G"));
      // The joiner should appear between parts.
      assert.ok((stripAnsi(out.content)).includes("·"));
    });

    it("skips notification-style entries and ANSI-only values", () => {
      const statuses = new Map([
        ["notify", "[pi-annotate] Received: CANCEL"],
        ["ansiOnly", "\x1b[31m\x1b[0m"],
        ["blank", ""],
      ]);
      const out = renderSegment("extension_statuses", makeCtx({ extensionStatuses: statuses }));
      assert.equal(out.visible, false);
    });

    it("drops entries that become empty after stripping", () => {
      const statuses = new Map([
        ["onlySep", " · "],
      ]);
      const out = renderSegment("extension_statuses", makeCtx({ extensionStatuses: statuses }));
      assert.equal(out.visible, false);
    });

    it("handles missing map", () => {
      const out = renderSegment("extension_statuses", makeCtx({ extensionStatuses: undefined as any }));
      assert.equal(out.visible, false);
    });
  });

  it("exposes a SEGMENTS registry keyed by id", () => {
    for (const [id, seg] of Object.entries(SEGMENTS)) {
      assert.equal(seg.id, id);
    }
  });
});
