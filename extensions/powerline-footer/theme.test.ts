import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Node keeps no module registry to reset, so a case that needs a fresh module
// instance imports it under its own query string: a distinct specifier is a
// distinct instance, which is exactly what theme.ts's module-level caches need.
let themeInstance = 0;
const freshTheme = (): Promise<typeof import("./theme.ts")> =>
  import(`./theme.ts?fresh=${themeInstance++}`);


// theme.ts resolves theme.json relative to its own location, so we write into
// the real extensions directory and clean up afterwards. We also bust module
// cache so the internal user-theme cache resets between tests.
const THEME_DIR = dirname(fileURLToPath(new URL("./theme.ts", import.meta.url)));
const THEME_FILE = join(THEME_DIR, "theme.json");

function writeThemeFile(contents: string | object): void {
  writeFileSync(
    THEME_FILE,
    typeof contents === "string" ? contents : JSON.stringify(contents),
  );
}

function removeThemeFile(): void {
  try {
    rmSync(THEME_FILE);
  } catch {
    // Already gone; ignore.
  }
}

// Minimal Theme stub matching the Theme interface we use.
function makeTheme(overrides: { throwFor?: string; fg?: (name: string, text: string) => string } = {}) {
  return {
    fg: overrides.fg ?? ((name: string, text: string) => {
      if (name === overrides.throwFor) {
        throw new Error(`invalid color ${name}`);
      }
      return `<${name}>${text}</${name}>`;
    }),
  } as unknown as import("@earendil-works/pi-coding-agent").Theme;
}

/** How many times the debug line was logged — the spy lives on console.debug. */
const debugCalls = () =>
  (console.debug as unknown as { mock: { callCount(): number } }).mock.callCount();

describe("theme", () => {
  beforeEach(() => {
    removeThemeFile();
    mock.method(console, "debug", () => {});
  });

  afterEach(() => {
    removeThemeFile();
    mock.restoreAll();
  });

  describe("resolveColor", () => {
    it("returns the default when nothing overrides it", async () => {
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi"), "accent");
    });

    it("returns preset color when provided without user override", async () => {
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi", { pi: "warning" }), "warning");
    });

    it("prefers user theme over preset colors", async () => {
      writeThemeFile({ colors: { pi: "#112233" } });
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi", { pi: "warning" }), "#112233");
    });

    it("falls back to defaults for invalid theme.json payload", async () => {
      writeThemeFile("not json");
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi"), "accent");
      assert.ok(debugCalls() >= 1);
    });

    it("ignores non-object user theme content", async () => {
      writeThemeFile(JSON.stringify("just a string"));
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi"), "accent");
    });

    it("ignores non-object colors block", async () => {
      writeThemeFile({ colors: "nope" });
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi"), "accent");
    });

    it("skips unknown keys and non-string values in user theme", async () => {
      writeThemeFile({
        colors: {
          pi: "muted",
          bogus: "accent",
          path: 42,
          gitClean: "   ",
        },
      });
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi"), "muted");
      // bogus key isn't a SemanticColor, so it can't be read back, but it should
      // not blow up. Also, numeric and blank entries must not override defaults.
      assert.equal(resolveColor("path"), "#00afaf");
      assert.equal(resolveColor("gitClean"), "success");
    });

    it("caches user theme for the TTL window", async () => {
      writeThemeFile({ colors: { pi: "muted" } });
      const { resolveColor } = await freshTheme();
      assert.equal(resolveColor("pi"), "muted");

      writeThemeFile({ colors: { pi: "warning" } });
      // Still returns the cached value because CACHE_TTL hasn't passed.
      assert.equal(resolveColor("pi"), "muted");
    });

    it("refreshes cache after TTL expires", async () => {
      writeThemeFile({ colors: { pi: "muted" } });
      // One clock for the whole case, moved forward instead of re-spied: the
      // cache decision is about elapsed time, and this keeps both reads on it.
      let now = 1_000_000;
      mock.method(Date, "now", () => now);
      const mod = await freshTheme();
      assert.equal(mod.resolveColor("pi"), "muted");

      writeThemeFile({ colors: { pi: "warning" } });
      now += 6_000; // CACHE_TTL in theme.ts is 5000ms.
      assert.equal(mod.resolveColor("pi"), "warning");
    });
  });

  describe("applyColor", () => {
    it("uses ANSI for hex colors", async () => {
      const { applyColor } = await freshTheme();
      const theme = makeTheme();
      assert.equal(applyColor(theme, "#ff8800", "hi"), "\x1b[38;2;255;136;0mhi\x1b[0m");
    });

    it("delegates to Theme.fg for named colors", async () => {
      const { applyColor } = await freshTheme();
      const theme = makeTheme();
      assert.equal(applyColor(theme, "accent", "hi"), "<accent>hi</accent>");
    });

    it("falls back to text when Theme.fg throws", async () => {
      const { applyColor } = await freshTheme();
      const theme = makeTheme({ throwFor: "weird" });
      assert.equal(applyColor(theme, "weird" as any, "hi"), "<text>hi</text>");
      assert.ok(debugCalls() >= 1);
    });

    it("only logs once per invalid color", async () => {
      const { applyColor } = await freshTheme();
      const theme = makeTheme({ throwFor: "weird" });
      applyColor(theme, "weird" as any, "a");
      applyColor(theme, "weird" as any, "b");
      assert.equal(debugCalls(), 1);
    });

    it("clears the warning cache when it grows past the cap", async () => {
      const { applyColor } = await freshTheme();
      // Only the original (bad) color throws; the fallback to "text" must
      // still succeed so the function can return.
      const theme = makeTheme({
        fg: (name, text) => {
          if (name === "text") return `<text>${text}</text>`;
          throw new Error(`bad ${name} for ${text}`);
        },
      });
      for (let i = 0; i < 205; i++) {
        applyColor(theme, `bad-${i}` as any, "hi");
      }
      assert.ok(debugCalls() >= 1);
    });
  });

  describe("fg", () => {
    it("combines resolveColor and applyColor", async () => {
      const { fg } = await freshTheme();
      const theme = makeTheme();
      assert.equal(fg(theme, "pi", "hi", { pi: "accent" }), "<accent>hi</accent>");
    });
  });

  describe("rainbow", () => {
    it("preserves spaces and colons and colors the remaining characters", async () => {
      const { rainbow } = await freshTheme();
      const out = rainbow("ab:c d");
      assert.equal(out.endsWith("\x1b[0m"), true);
      // Separator chars (space, colon) are emitted without a preceding
      // color escape - strip ANSI sequences and confirm plaintext survives.
      const plain = out.replace(/\x1b\[[0-9;]*m/g, "");
      assert.equal(plain, "ab:c d");
    });

    it("returns just a reset for all-separator input", async () => {
      const { rainbow } = await freshTheme();
      assert.equal(rainbow("   "), "   \x1b[0m");
    });
  });

  describe("getDefaultColors", () => {
    it("returns a fresh copy of the defaults", async () => {
      const { getDefaultColors } = await freshTheme();
      const a = getDefaultColors();
      const b = getDefaultColors();
      assert.deepEqual(a, b);
      assert.notEqual(a, b);
      a.pi = "warning"; // mutating the copy must not reach the defaults
      assert.equal(getDefaultColors().pi, "accent");
    });
  });
});
