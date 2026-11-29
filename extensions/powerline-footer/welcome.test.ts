import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WelcomeComponent,
  WelcomeHeader,
  discoverLoadedCounts,
  getRecentSessions,
} from "./welcome.ts";

/**
 * console.debug as node:test leaves it: mock.method() wraps the function in
 * place, and the recorded calls hang off that wrapper rather than a handle.
 */
const debugSpy = () =>
  console.debug as unknown as { mock: { callCount(): number; calls: { arguments: unknown[] }[] } };

function makeTempDir(prefix = "powerline-welcome-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const tmpDirs: string[] = [];
const originalEnv = { ...process.env };
const originalCwd = process.cwd();

beforeEach(() => {
  mock.method(console, "debug", () => {});
});

afterEach(() => {
  process.chdir(originalCwd);
  process.env = { ...originalEnv };
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
  mock.restoreAll();
});

// ═══════════════════════════════════════════════════════════════════════════
// WelcomeComponent / WelcomeHeader rendering
// ═══════════════════════════════════════════════════════════════════════════

describe("WelcomeComponent.render", () => {
  it("returns [] when term is too narrow", () => {
    const c = new WelcomeComponent("gpt", "openai");
    assert.deepEqual(c.render(30), []);
  });

  it("renders at minimum layout width (44)", () => {
    const c = new WelcomeComponent("gpt", "openai");
    const out = c.render(44);
    assert.ok((out.length) > 0);
  });

  it("renders at wide width with sessions and counts", () => {
    const c = new WelcomeComponent(
      "claude-opus",
      "anthropic",
      [
        { name: "proj-a", timeAgo: "5m ago" },
        { name: "proj-b", timeAgo: "1h ago" },
        { name: "proj-c", timeAgo: "2d ago" },
        { name: "proj-d", timeAgo: "3d ago" }, // over slice
      ],
      { contextFiles: 2, extensions: 1, skills: 3, promptTemplates: 1 },
    );
    const out = c.render(120);
    assert.ok((out.length) > 5);
    const joined = out.join("\n");
    assert.ok((joined).includes("Welcome back!"));
    assert.ok((joined).includes("Recent sessions"));
    assert.ok((joined).includes("Loaded"));
  });

  it("renders zero counts and no sessions with 'no' fallback", () => {
    const c = new WelcomeComponent("m", "p", [], {
      contextFiles: 0,
      extensions: 0,
      skills: 0,
      promptTemplates: 0,
    });
    const out = c.render(100).join("\n");
    assert.ok((out).includes("No recent sessions"));
    assert.ok((out).includes("No extensions loaded"));
  });

  it("renders with partial counts (some zero, some plural) to hit branch combinations", () => {
    const c = new WelcomeComponent("m", "p", [], {
      contextFiles: 2,
      extensions: 0,
      skills: 0,
      promptTemplates: 3,
    });
    const out = c.render(100).join("\n");
    assert.ok((out).includes("context files"));
    assert.ok((out).includes("prompt templates"));
  });

  it("renders singular forms with count=1", () => {
    const c = new WelcomeComponent("m", "p", [], {
      contextFiles: 1,
      extensions: 1,
      skills: 1,
      promptTemplates: 1,
    });
    const out = c.render(100).join("\n");
    assert.ok((out).includes("context file "));
    assert.ok((out).includes("extension "));
    assert.ok((out).includes("skill "));
    assert.ok((out).includes("prompt template"));
  });

  it("honors setCountdown", () => {
    const c = new WelcomeComponent("m", "p");
    c.setCountdown(5);
    const out = c.render(90).join("\n");
    assert.ok((out).includes("(5s)"));
  });

  it("invalidate is a no-op", () => {
    const c = new WelcomeComponent("m", "p");
    assert.equal(c.invalidate(), undefined);
  });

  it("truncates very long model name (centerText visLen > width)", () => {
    const longName = "x".repeat(200);
    const c = new WelcomeComponent(longName, "provider");
    const out = c.render(80);
    assert.ok((out.length) > 0);
  });
});

describe("WelcomeHeader.render", () => {
  it("returns [] when too narrow", () => {
    const h = new WelcomeHeader("m", "p");
    assert.deepEqual(h.render(10), []);
  });

  it("renders and appends trailing empty line", () => {
    const h = new WelcomeHeader(
      "m",
      "p",
      [{ name: "a", timeAgo: "1m ago" }],
      { contextFiles: 0, extensions: 2, skills: 0, promptTemplates: 0 },
    );
    const out = h.render(90);
    assert.equal(out[out.length - 1], "");
  });

  it("invalidate is a no-op", () => {
    assert.equal(new WelcomeHeader("m", "p").invalidate(), undefined);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// discoverLoadedCounts
// ═══════════════════════════════════════════════════════════════════════════

describe("discoverLoadedCounts", () => {
  function setupHomeAndCwd(): { home: string; cwd: string } {
    const home = makeTempDir("welcome-home-");
    const cwd = makeTempDir("welcome-cwd-");
    tmpDirs.push(home, cwd);
    process.env.HOME = home;
    delete process.env.USERPROFILE;
    process.chdir(cwd);
    return { home, cwd };
  }

  it("counts AGENTS.md, extensions, skills, prompt templates", () => {
    const { home, cwd } = setupHomeAndCwd();

    // context files
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "AGENTS.md"), "");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "AGENTS.md"), "");
    writeFileSync(join(cwd, "AGENTS.md"), "");

    // extensions in home
    const hExt = join(home, ".pi", "agent", "extensions");
    mkdirSync(join(hExt, "alpha"), { recursive: true });
    writeFileSync(join(hExt, "alpha", "index.ts"), "");
    mkdirSync(join(hExt, "beta"), { recursive: true });
    writeFileSync(join(hExt, "beta", "index.js"), "");
    mkdirSync(join(hExt, "gamma"), { recursive: true });
    writeFileSync(join(hExt, "gamma", "package.json"), "{}");
    mkdirSync(join(hExt, "empty-dir"), { recursive: true }); // no index/pkg → skipped
    writeFileSync(join(hExt, "loose.ts"), "");
    writeFileSync(join(hExt, "loose-js.js"), "");
    writeFileSync(join(hExt, ".hidden.ts"), ""); // skipped
    writeFileSync(join(hExt, "readme.md"), ""); // non ts/js → skipped

    // cwd extensions with duplicate name + new
    const cwdExt = join(cwd, "extensions");
    mkdirSync(join(cwdExt, "alpha"), { recursive: true });
    writeFileSync(join(cwdExt, "alpha", "index.ts"), ""); // dup directory
    writeFileSync(join(cwdExt, "loose.ts"), ""); // dup file
    writeFileSync(join(cwdExt, "new-one.ts"), "");

    // .pi/extensions under cwd
    mkdirSync(join(cwd, ".pi", "extensions", "piext"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "extensions", "piext", "index.ts"), "");

    // skills - home + cwd + .pi/skills
    const hSkills = join(home, ".pi", "agent", "skills");
    mkdirSync(join(hSkills, "skillA"), { recursive: true });
    writeFileSync(join(hSkills, "skillA", "SKILL.md"), "");
    mkdirSync(join(hSkills, "no-skill-md"), { recursive: true });
    writeFileSync(join(hSkills, "loose-file.txt"), ""); // not dir → skip

    mkdirSync(join(cwd, "skills", "skillB"), { recursive: true });
    writeFileSync(join(cwd, "skills", "skillB", "SKILL.md"), "");
    mkdirSync(join(cwd, ".pi", "skills", "skillA"), { recursive: true }); // duplicate
    writeFileSync(join(cwd, ".pi", "skills", "skillA", "SKILL.md"), "");

    // prompt templates
    const hCmd = join(home, ".pi", "agent", "commands");
    mkdirSync(hCmd, { recursive: true });
    writeFileSync(join(hCmd, "cmd1.md"), "");
    mkdirSync(join(hCmd, "sub"), { recursive: true });
    writeFileSync(join(hCmd, "sub", "cmd2.md"), ""); // recursed
    writeFileSync(join(hCmd, "readme.txt"), ""); // skipped (not .md)

    mkdirSync(join(home, ".claude", "commands"), { recursive: true });
    writeFileSync(join(home, ".claude", "commands", "cmd1.md"), ""); // duplicate
    writeFileSync(join(home, ".claude", "commands", "cmd3.md"), "");

    const counts = discoverLoadedCounts();
    assert.equal(counts.contextFiles, 3);
    // alpha, beta, gamma, loose, loose-js, new-one, piext  = 7
    assert.equal(counts.extensions, 7);
    // skillA, skillB = 2
    assert.equal(counts.skills, 2);
    // cmd1, cmd2, cmd3 = 3
    assert.equal(counts.promptTemplates, 3);
  });

  it("parses packages settings.json: strings, objects, version, filters, dedup", () => {
    const { home } = setupHomeAndCwd();
    const cfg = {
      packages: [
        "npm:foo@1.0.0", // string w/ version
        "npm:bar", // string w/o version
        { source: "npm:baz@2.0.0" }, // obj
        { source: "npm:qux@1.0.0", extensions: [] }, // empty filter → skip
        { source: "npm:withfilter@1.0.0", extensions: ["x"] }, // has filter, counted
        { source: "git://not-npm" }, // not npm → skip
        { source: 123 }, // non-string source → skip
        "not-npm-string", // not npm → skip
        "npm:foo@2.0.0", // dup name foo → skip
        { source: "  " }, // empty after trim
        null, // array entry non-object/string → skip
        ["arr"], // array pkg → skip
      ],
    };
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify(cfg),
    );

    const counts = discoverLoadedCounts();
    // foo, bar, baz, withfilter = 4
    assert.equal(counts.extensions, 4);
  });

  it("handles non-object and array settings.json (packages=null)", () => {
    const { home } = setupHomeAndCwd();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), "[1,2,3]");
    const counts = discoverLoadedCounts();
    assert.equal(counts.extensions, 0);
  });

  it("handles settings with non-array packages", () => {
    const { home } = setupHomeAndCwd();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ packages: "not-array" }),
    );
    assert.equal(discoverLoadedCounts().extensions, 0);
  });

  it("logs and continues on invalid settings.json", () => {
    const { home } = setupHomeAndCwd();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), "{not json");
    const counts = discoverLoadedCounts();
    assert.equal(counts.extensions, 0);
    assert.ok(debugSpy().mock.callCount() >= 1);
  });

  it("handles errors reading an extension/skill/template entry (broken symlink)", () => {
    const { home } = setupHomeAndCwd();
    const extDir = join(home, ".pi", "agent", "extensions");
    mkdirSync(extDir, { recursive: true });
    symlinkSync("/nonexistent/target/zzz", join(extDir, "broken"));

    const skillDir = join(home, ".pi", "agent", "skills");
    mkdirSync(skillDir, { recursive: true });
    symlinkSync("/nonexistent/target/zzz", join(skillDir, "broken"));

    const cmdDir = join(home, ".pi", "agent", "commands");
    mkdirSync(cmdDir, { recursive: true });
    symlinkSync("/nonexistent/target/zzz", join(cmdDir, "broken"));

    const counts = discoverLoadedCounts();
    assert.equal(counts.extensions, 0);
    assert.equal(counts.skills, 0);
    assert.equal(counts.promptTemplates, 0);
    assert.equal(debugSpy().mock.callCount(), 0);
  });

  it("handles readdirSync errors (dir path that is a file)", () => {
    const { home } = setupHomeAndCwd();
    // Create files where directories are expected
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "extensions"), "not a dir");
    writeFileSync(join(home, ".pi", "agent", "skills"), "not a dir");
    writeFileSync(join(home, ".pi", "agent", "commands"), "not a dir");
    const counts = discoverLoadedCounts();
    assert.equal(counts.extensions, 0);
    assert.ok(debugSpy().mock.callCount() >= 1);
  });

  it("dedupes repeated logDiscoveryError messages", () => {
    const { home } = setupHomeAndCwd();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), "{oops");
    // Call twice — second call should not re-log the same error key
    discoverLoadedCounts();
    const firstCalls = debugSpy().mock.calls.length;
    discoverLoadedCounts();
    const secondCalls = debugSpy().mock.calls.length;
    assert.equal(secondCalls, firstCalls);
  });

  it("falls back to USERPROFILE when HOME unset", () => {
    const home = makeTempDir("welcome-home-");
    const cwd = makeTempDir("welcome-cwd-");
    tmpDirs.push(home, cwd);
    delete process.env.HOME;
    process.env.USERPROFILE = home;
    process.chdir(cwd);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "AGENTS.md"), "");
    assert.equal(discoverLoadedCounts().contextFiles, 1);
  });

  it("falls back to osHomedir when HOME and USERPROFILE unset", () => {
    const cwd = makeTempDir("welcome-cwd-");
    tmpDirs.push(cwd);
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    process.chdir(cwd);
    // Should not throw; just exercises the homedir() fallback.
    assert.doesNotThrow(() => discoverLoadedCounts());
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// getRecentSessions
// ═══════════════════════════════════════════════════════════════════════════

describe("getRecentSessions", () => {
  function setupHome(): string {
    const home = makeTempDir("welcome-session-home-");
    tmpDirs.push(home);
    process.env.HOME = home;
    delete process.env.USERPROFILE;
    return home;
  }

  it("returns [] when no sessions", () => {
    setupHome();
    assert.deepEqual(getRecentSessions(), []);
  });

  it("discovers, dedupes, truncates names, sorts by mtime and formats timeAgo", () => {
    const home = setupHome();
    const base = join(home, ".pi", "agent", "sessions");

    // parent "--foo-bar-baz" → project "baz"
    mkdirSync(join(base, "--foo-bar-baz"), { recursive: true });
    writeFileSync(join(base, "--foo-bar-baz", "s1.jsonl"), "");
    // Second jsonl in same parent → dup "baz" → dedup
    writeFileSync(join(base, "--foo-bar-baz", "s2.jsonl"), "");

    // Plain parent name → used as is
    mkdirSync(join(base, "normal-proj"), { recursive: true });
    writeFileSync(join(base, "normal-proj", "s.jsonl"), "");

    // Long name >20 chars → truncated
    const longName = "this-is-a-very-long-project-name";
    mkdirSync(join(base, longName), { recursive: true });
    writeFileSync(join(base, longName, "s.jsonl"), "");

    // Edge case: parentName starts with "--" but filter leaves empty → fallback to parentName
    mkdirSync(join(base, "--"), { recursive: true });
    writeFileSync(join(base, "--", "s.jsonl"), "");

    // Also .pi/sessions (second root)
    const altBase = join(home, ".pi", "sessions");
    mkdirSync(join(altBase, "alt-proj"), { recursive: true });
    writeFileSync(join(altBase, "alt-proj", "s.jsonl"), "");

    // Non-jsonl files and nested dir to hit recursion and file-skip
    writeFileSync(join(base, "rootfile.txt"), "");
    mkdirSync(join(base, "nested", "deeper"), { recursive: true });
    writeFileSync(join(base, "nested", "deeper", "deep.jsonl"), "");

    // Set mtimes to differentiate time buckets
    const now = Date.now();
    const setM = (p: string, msAgo: number) => {
      const t = (now - msAgo) / 1000;
      utimesSync(p, t, t);
    };
    setM(join(base, "--foo-bar-baz", "s1.jsonl"), 2 * 24 * 3600 * 1000); // 2d
    setM(join(base, "--foo-bar-baz", "s2.jsonl"), 5 * 24 * 3600 * 1000); // older dup
    setM(join(base, "normal-proj", "s.jsonl"), 3 * 3600 * 1000); // 3h
    setM(join(base, longName, "s.jsonl"), 10 * 60 * 1000); // 10m
    setM(join(base, "--", "s.jsonl"), 1 * 24 * 3600 * 1000); // 1d
    setM(join(altBase, "alt-proj", "s.jsonl"), 5 * 1000); // just now
    setM(join(base, "nested", "deeper", "deep.jsonl"), 30 * 1000); // just now

    const out = getRecentSessions(10);
    // There must be a mix of d/h/m/just-now timeAgo values
    const agos = out.map((s) => s.timeAgo).join(",");
    assert.match(agos, /d ago/);
    assert.match(agos, /h ago/);
    assert.match(agos, /m ago/);
    assert.match(agos, /just now/);

    // Long name truncated to 17 chars + ellipsis (18 total)
    const long = out.find((s) => s.name.endsWith("…"));
    assert.notEqual(long, undefined);
    assert.equal(long!.name.length, 18);

    // Contains "baz" (from -- prefixed name) and "--" fallback
    const names = out.map((s) => s.name);
    assert.ok((names).includes("baz"));
    assert.ok((names).includes("--"));
    // Dedup: only one "baz"
    assert.equal(names.filter((n) => n === "baz").length, 1);
  });

  it("applies maxCount slice", () => {
    const home = setupHome();
    const base = join(home, ".pi", "agent", "sessions");
    for (let i = 0; i < 5; i++) {
      mkdirSync(join(base, `p${i}`), { recursive: true });
      writeFileSync(join(base, `p${i}`, "s.jsonl"), "");
    }
    assert.equal(getRecentSessions(3).length, 3);
  });

  it("handles readdir errors on sessions dir", () => {
    const home = setupHome();
    // Make sessions a file, not a dir
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "sessions"), "oops");
    assert.deepEqual(getRecentSessions(), []);
    assert.ok(debugSpy().mock.callCount() >= 1);
  });

  it("handles stat errors on session entries (broken symlink)", () => {
    const home = setupHome();
    const base = join(home, ".pi", "agent", "sessions", "proj");
    mkdirSync(base, { recursive: true });
    symlinkSync("/nonexistent/target/zzz", join(base, "broken"));
    // No real jsonl entries exist — should still return []
    assert.deepEqual(getRecentSessions(), []);
    assert.equal(debugSpy().mock.callCount(), 0);
  });

  it("falls back to USERPROFILE when HOME unset", () => {
    const home = makeTempDir("welcome-session-up-");
    tmpDirs.push(home);
    delete process.env.HOME;
    process.env.USERPROFILE = home;
    assert.deepEqual(getRecentSessions(), []);
  });

  it("falls back to osHomedir when HOME and USERPROFILE unset", () => {
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    assert.doesNotThrow(() => getRecentSessions());
  });
});
