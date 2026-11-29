import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Node keeps no module registry to reset, so a case that needs a fresh module
// instance imports it under its own query string: a distinct specifier is a
// distinct instance, which is exactly what profiles.ts's module-level caches need.
let profilesInstance = 0;
const freshProfiles = (): Promise<typeof import("./profiles.ts")> =>
  import(`./profiles.ts?fresh=${profilesInstance++}`);


// profiles.ts keeps module-level state (activeProfileIndex, profilesCache),
// so each test gets a fresh module instance via dynamic import + resetModules.
async function loadProfiles() {
  return await freshProfiles();
}

function makeFakeHome(settings: unknown): string {
  const home = mkdtempSync(join(tmpdir(), "powerline-profiles-"));
  writeFileSync(
    join(home, "settings.json"),
    "", // placeholder; overwritten below
  );
  // The module reads ~/.pi/agent/settings.json. Build that structure.
  const piDir = join(home, ".pi", "agent");
  mkdirSync(piDir, { recursive: true });
  if (settings !== undefined) {
    writeFileSync(
      join(piDir, "settings.json"),
      typeof settings === "string" ? settings : JSON.stringify(settings),
    );
  }
  return home;
}

describe("profiles", () => {
  const originalEnv = { ...process.env };
  const tmpHomes: string[] = [];

  beforeEach(() => {
    mock.method(console, "debug", () => {});
  });

  afterEach(() => {
    for (const dir of tmpHomes.splice(0)) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Already gone / already writable.
      }
      rmSync(dir, { recursive: true, force: true });
    }
    process.env = { ...originalEnv };
    mock.restoreAll();
  });

  describe("isThinkingLevel", () => {
    it("accepts the seven Pi thinking levels and nothing else", async () => {
      const { isThinkingLevel } = await loadProfiles();
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        assert.equal(isThinkingLevel(level), true);
      }
      assert.equal(isThinkingLevel("ultra"), false);
      assert.equal(isThinkingLevel(42), false);
      assert.equal(isThinkingLevel(null), false);
    });
  });

  describe("parseModelSpec", () => {
    it("splits provider and modelId", async () => {
      const { parseModelSpec } = await loadProfiles();
      assert.deepEqual(parseModelSpec("openai/gpt-5"), { provider: "openai", modelId: "gpt-5" });
      assert.deepEqual(parseModelSpec("  vendor/id  "), { provider: "vendor", modelId: "id" });
    });

    it("returns null for malformed specs", async () => {
      const { parseModelSpec } = await loadProfiles();
      assert.equal(parseModelSpec("no-slash"), null);
      assert.equal(parseModelSpec("/trailing"), null);
      assert.equal(parseModelSpec("leading/"), null);
      assert.equal(parseModelSpec(" / "), null);
    });

    it("returns null when trim leaves either side empty", async () => {
      // Covers the `!provider || !modelId` guard after trimming.
      const { parseModelSpec } = await loadProfiles();
      assert.equal(parseModelSpec("   /model"), null);
      assert.equal(parseModelSpec("provider/   "), null);
    });
  });

  describe("getProfileDisplayName", () => {
    it("prefers label over fallbacks", async () => {
      const { getProfileDisplayName } = await loadProfiles();
      assert.equal(getProfileDisplayName({ model: "p/m", thinking: "off", label: "Dev" }, "fallback"), "Dev");
    });

    it("uses provided modelName when label is missing", async () => {
      const { getProfileDisplayName } = await loadProfiles();
      assert.equal(getProfileDisplayName({ model: "p/m", thinking: "off" }, "GPT-5"), "GPT-5");
    });

    it("derives from spec when label and name both missing", async () => {
      const { getProfileDisplayName } = await loadProfiles();
      assert.equal(getProfileDisplayName({ model: "p/m", thinking: "off" }), "m");
    });

    it("falls back to raw spec when parseable fails", async () => {
      const { getProfileDisplayName } = await loadProfiles();
      assert.equal(getProfileDisplayName({ model: "invalid", thinking: "off" }), "invalid");
    });
  });

  describe("findMatchingProfileIndex", () => {
    it("returns index when provider+model+thinking match", async () => {
      const { findMatchingProfileIndex } = await loadProfiles();
      const profiles = [
        { model: "p/a", thinking: "off" as const },
        { model: "p/b", thinking: "high" as const },
      ];
      assert.equal(findMatchingProfileIndex(profiles, "p", "b", "high"), 1);
    });

    it("returns null when nothing matches", async () => {
      const { findMatchingProfileIndex } = await loadProfiles();
      const profiles = [{ model: "p/a", thinking: "off" as const }];
      assert.equal(findMatchingProfileIndex(profiles, "other", "a", "off"), null);
    });

    it("skips unparseable entries", async () => {
      const { findMatchingProfileIndex } = await loadProfiles();
      const profiles = [
        { model: "invalid", thinking: "off" as const },
        { model: "p/b", thinking: "high" as const },
      ];
      assert.equal(findMatchingProfileIndex(profiles, "p", "b", "high"), 1);
    });
  });

  describe("reloadProfiles", () => {
    it("returns [] when settings file is missing", async () => {
      const home = mkdtempSync(join(tmpdir(), "powerline-profiles-empty-"));
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles } = await loadProfiles();
      assert.deepEqual(reloadProfiles(), []);
    });

    it("returns [] when modelProfiles is missing", async () => {
      const home = makeFakeHome({ other: "x" });
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles } = await loadProfiles();
      assert.deepEqual(reloadProfiles(), []);
    });

    it("returns [] when settings JSON is invalid", async () => {
      const home = makeFakeHome("{ invalid");
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles } = await loadProfiles();
      assert.deepEqual(reloadProfiles(), []);
    });

    it("returns [] when settings is not an object", async () => {
      const home = makeFakeHome("[1,2,3]");
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles } = await loadProfiles();
      assert.deepEqual(reloadProfiles(), []);
    });

    it("returns [] when modelProfiles is not an array", async () => {
      const home = makeFakeHome({ modelProfiles: { a: 1 } });
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles } = await loadProfiles();
      assert.deepEqual(reloadProfiles(), []);
    });

    it("loads valid profiles and trims labels", async () => {
      const home = makeFakeHome({
        modelProfiles: [
          { model: "openai/gpt-5", thinking: "high", label: "  Fast  " },
          { model: "anthropic/claude", thinking: "off" },
          { model: "bad", thinking: "high" },
          { model: "openai/gpt-5", thinking: "nope" },
          "junk",
          null,
          { model: 42, thinking: "off" },
          { model: "   ", thinking: "high" },
          { model: "openai/gpt-5", thinking: "high", label: "   " },
        ],
      });
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles } = await loadProfiles();
      const profiles = reloadProfiles();
      assert.equal(profiles.length, 3);
      assert.equal(profiles[0].label, "Fast");
      assert.equal(profiles[1].label, undefined);
      // Entry with blank label also parses, label dropped.
      assert.equal(profiles[2].label, undefined);
    });
  });

  describe("active profile tracking", () => {
    it("starts null and respects setActiveProfileIndex", async () => {
      const { getActiveProfileIndex, setActiveProfileIndex } = await loadProfiles();
      assert.equal(getActiveProfileIndex(), null);
      setActiveProfileIndex(3);
      assert.equal(getActiveProfileIndex(), 3);
      setActiveProfileIndex(null);
      assert.equal(getActiveProfileIndex(), null);
    });

    it("clamps out-of-range active index on reload", async () => {
      const home = makeFakeHome({
        modelProfiles: [{ model: "openai/gpt-5", thinking: "high" }],
      });
      tmpHomes.push(home);
      process.env.HOME = home;
      const { reloadProfiles, setActiveProfileIndex, getActiveProfileIndex } = await loadProfiles();
      reloadProfiles();
      setActiveProfileIndex(5);
      reloadProfiles();
      assert.equal(getActiveProfileIndex(), null);
    });
  });

  describe("saveProfiles", () => {
    it("returns false when settings cannot be parsed", async () => {
      const home = makeFakeHome("{ not json");
      tmpHomes.push(home);
      process.env.HOME = home;
      const { saveProfiles } = await loadProfiles();
      assert.equal(saveProfiles([{ model: "p/m", thinking: "off" }]), false);
    });

    it("returns false when write fails", async () => {
      const home = mkdtempSync(join(tmpdir(), "powerline-profiles-ro-"));
      tmpHomes.push(home);
      process.env.HOME = home;
      // Lock the home directory so mkdirSync + writeFileSync fail.
      chmodSync(home, 0o500);
      const { saveProfiles } = await loadProfiles();
      assert.equal(saveProfiles([{ model: "p/m", thinking: "off" }]), false);
    });

    it("persists and updates the cache", async () => {
      const home = makeFakeHome({ existing: true });
      tmpHomes.push(home);
      process.env.HOME = home;
      const { saveProfiles, getProfilesCache } = await loadProfiles();
      const profiles = [{ model: "openai/gpt-5", thinking: "off" as const }];
      assert.equal(saveProfiles(profiles), true);
      const settingsPath = join(home, ".pi", "agent", "settings.json");
      const written = JSON.parse(readFileSync(settingsPath, "utf-8"));
      assert.equal(written.existing, true);
      assert.deepEqual(written.modelProfiles, profiles);
      assert.deepEqual(getProfilesCache(), profiles);
    });

    it("creates settings.json when missing", async () => {
      const home = mkdtempSync(join(tmpdir(), "powerline-profiles-new-"));
      tmpHomes.push(home);
      process.env.HOME = home;
      const { saveProfiles } = await loadProfiles();
      const profiles = [{ model: "p/m", thinking: "high" as const }];
      assert.equal(saveProfiles(profiles), true);
      const settingsPath = join(home, ".pi", "agent", "settings.json");
      assert.equal(existsSync(settingsPath), true);
      assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf-8")).modelProfiles, profiles);
    });

    it("returns false when settings contents are not an object", async () => {
      const home = makeFakeHome("[1,2,3]");
      tmpHomes.push(home);
      process.env.HOME = home;
      const { saveProfiles } = await loadProfiles();
      assert.equal(saveProfiles([]), false);
    });
  });

  describe("home resolution", () => {
    it("falls back to USERPROFILE when HOME is missing", async () => {
      const home = mkdtempSync(join(tmpdir(), "powerline-profiles-profile-"));
      tmpHomes.push(home);
      delete process.env.HOME;
      process.env.USERPROFILE = home;
      const { reloadProfiles } = await loadProfiles();
      // Missing settings file path.
      assert.deepEqual(reloadProfiles(), []);
    });

    it("falls back to os.homedir() when HOME and USERPROFILE are missing", async () => {
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const { reloadProfiles } = await loadProfiles();
      // Just verify the call doesn't throw and returns an array.
      assert.equal(Array.isArray(reloadProfiles()), true);
    });
  });
});
