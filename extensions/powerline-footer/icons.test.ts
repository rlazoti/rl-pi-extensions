import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Node keeps no module registry to reset, so a case that needs a fresh module
// instance imports it under its own query string: a distinct specifier is a
// distinct instance, which is exactly what icons.ts's module-level caches need.
let iconsInstance = 0;
const freshIcons = (): Promise<typeof import("./icons.ts")> =>
  import(`./icons.ts?fresh=${iconsInstance++}`);


// icons.ts uses CommonJS require() inside noIcons() to read settings.json, so we
// sidestep ESM mocking and give each test its own throw-away HOME dir instead.
function makeFakeHome(settingsValue: unknown): string {
  const home = mkdtempSync(join(tmpdir(), "powerline-icons-"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  if (settingsValue !== undefined) {
    writeFileSync(
      join(home, ".pi", "agent", "settings.json"),
      typeof settingsValue === "string" ? settingsValue : JSON.stringify(settingsValue),
    );
  }
  return home;
}

describe("icons", () => {
  const originalEnv = { ...process.env };
  const tmpHomes: string[] = [];

  beforeEach(() => {
    delete process.env.POWERLINE_NO_ICONS;
    delete process.env.POWERLINE_NERD_FONTS;
    delete process.env.GHOSTTY_RESOURCES_DIR;
    delete process.env.TERM_PROGRAM;
    delete process.env.HOME;
    delete process.env.USERPROFILE;
  });

  afterEach(() => {
    for (const dir of tmpHomes.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    process.env = { ...originalEnv };
    mock.restoreAll();
  });

  describe("noIcons", () => {
    it("returns true when POWERLINE_NO_ICONS=1", async () => {
      process.env.POWERLINE_NO_ICONS = "1";
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), true);
    });

    it("returns false when POWERLINE_NO_ICONS=0 regardless of settings", async () => {
      process.env.POWERLINE_NO_ICONS = "0";
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), false);
    });

    it("honours powerlineIcons=false in settings.json", async () => {
      const home = makeFakeHome({ powerlineIcons: false });
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), true);
    });

    it("honours powerlineIcons='off' in settings.json", async () => {
      const home = makeFakeHome({ powerlineIcons: "off" });
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), true);
    });

    it("honours powerlineIcons=true in settings.json", async () => {
      const home = makeFakeHome({ powerlineIcons: true });
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), false);
    });

    it("honours powerlineIcons='on' in settings.json", async () => {
      const home = makeFakeHome({ powerlineIcons: "on" });
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), false);
    });

    it("returns false when settings file is missing", async () => {
      const home = mkdtempSync(join(tmpdir(), "powerline-icons-empty-"));
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), false);
    });

    it("returns false with an unrelated powerlineIcons value", async () => {
      const home = makeFakeHome({ powerlineIcons: "auto" });
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), false);
    });

    it("falls back to USERPROFILE when HOME is missing", async () => {
      const home = makeFakeHome({ powerlineIcons: false });
      tmpHomes.push(home);
      process.env.USERPROFILE = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), true);
    });

    it("falls back to homedir() when HOME and USERPROFILE are missing", async () => {
      // With neither HOME nor USERPROFILE set, we exercise the homedir() branch.
      // We don't assert a specific return value - just that the path resolves
      // without throwing and that the function returns a boolean.
      const mod = await freshIcons();
      assert.equal(typeof mod.noIcons(), "boolean");
    });

    it("returns false when settings.json throws on read", async () => {
      const home = mkdtempSync(join(tmpdir(), "powerline-icons-bad-"));
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      // Write malformed JSON so JSON.parse throws.
      writeFileSync(join(home, ".pi", "agent", "settings.json"), "{not-json");
      tmpHomes.push(home);
      process.env.HOME = home;
      const mod = await freshIcons();
      assert.equal(mod.noIcons(), false);
    });
  });

  describe("hasNerdFonts", () => {
    it("returns true when POWERLINE_NERD_FONTS=1", async () => {
      process.env.POWERLINE_NERD_FONTS = "1";
      const mod = await freshIcons();
      assert.equal(mod.hasNerdFonts(), true);
    });

    it("returns false when POWERLINE_NERD_FONTS=0", async () => {
      process.env.POWERLINE_NERD_FONTS = "0";
      process.env.TERM_PROGRAM = "iTerm.app";
      const mod = await freshIcons();
      assert.equal(mod.hasNerdFonts(), false);
    });

    it("returns true when GHOSTTY_RESOURCES_DIR is set", async () => {
      process.env.GHOSTTY_RESOURCES_DIR = "/opt/ghostty";
      const mod = await freshIcons();
      assert.equal(mod.hasNerdFonts(), true);
    });

    it("matches nerd-capable terminals via TERM_PROGRAM", async () => {
      process.env.TERM_PROGRAM = "WezTerm";
      const mod = await freshIcons();
      assert.equal(mod.hasNerdFonts(), true);
    });

    it("returns false for unknown terminals", async () => {
      process.env.TERM_PROGRAM = "Apple_Terminal";
      const mod = await freshIcons();
      assert.equal(mod.hasNerdFonts(), false);
    });

    it("returns false with no terminal hints", async () => {
      const mod = await freshIcons();
      assert.equal(mod.hasNerdFonts(), false);
    });
  });

  describe("getIcons", () => {
    it("returns NO_ICONS when icons are disabled", async () => {
      process.env.POWERLINE_NO_ICONS = "1";
      const mod = await freshIcons();
      assert.equal(mod.getIcons(), mod.NO_ICONS);
    });

    it("returns NERD_ICONS when Nerd Fonts are detected", async () => {
      process.env.POWERLINE_NERD_FONTS = "1";
      const mod = await freshIcons();
      assert.equal(mod.getIcons(), mod.NERD_ICONS);
    });

    it("falls back to ASCII_ICONS otherwise", async () => {
      const mod = await freshIcons();
      assert.equal(mod.getIcons(), mod.ASCII_ICONS);
    });
  });

  describe("getSeparatorChars", () => {
    it("returns NERD_SEPARATORS when Nerd Fonts are detected", async () => {
      process.env.POWERLINE_NERD_FONTS = "1";
      const mod = await freshIcons();
      assert.equal(mod.getSeparatorChars(), mod.NERD_SEPARATORS);
    });

    it("returns ASCII_SEPARATORS otherwise", async () => {
      const mod = await freshIcons();
      assert.equal(mod.getSeparatorChars(), mod.ASCII_SEPARATORS);
    });
  });

  describe("getThinkingText", () => {
    it("returns plain labels when icons are disabled", async () => {
      process.env.POWERLINE_NO_ICONS = "1";
      const mod = await freshIcons();
      assert.equal(mod.getThinkingText("medium"), mod.THINKING_TEXT_PLAIN.medium);
      assert.equal(mod.getThinkingText("max"), "max");
      assert.equal(mod.getThinkingText("unknown"), undefined);
    });

    it("returns nerd labels when Nerd Fonts are detected", async () => {
      process.env.POWERLINE_NERD_FONTS = "1";
      const mod = await freshIcons();
      assert.equal(mod.getThinkingText("high"), mod.THINKING_TEXT_NERD.high);
      assert.equal(mod.getThinkingText("max"), mod.THINKING_TEXT_NERD.max);
    });

    it("returns unicode labels by default", async () => {
      const mod = await freshIcons();
      assert.equal(mod.getThinkingText("low"), mod.THINKING_TEXT_UNICODE.low);
      assert.equal(mod.getThinkingText("max"), mod.THINKING_TEXT_UNICODE.max);
    });
  });
});
