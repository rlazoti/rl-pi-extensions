import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
	DEFAULT_SCOPE, DEFAULT_TMP_ROOTS, FOREIGN_PROJECT_WEIGHT, assignId, captureGuideline, declaredPaths, describeScope, detectProject,
	fileScope, knownNames, localNames, queryProjectNames, scopeFolders, scopePathNotice, scopeWeight, validScopeName,
	type ActiveScope, type FsProbe, type ProjectInput,
} from "./scope.js";
import { MemoryIndex } from "./search.js";
import { changeSetting, defaultSettings, parseSettings, settingsLines, SETTING_SPECS } from "./settings.js";

/** A filesystem the table can state: which paths exist, and what each directory holds. */
function fakeFs(tree: Record<string, string[]>): FsProbe & { dirs: string[] } {
	const dirs = Object.keys(tree);
	// Every directory in the tree is also implicitly a directory for its ancestors' walk.
	return {
		dirs,
		isDirectory: (dir) => dirs.includes(dir),
		entries: (dir) => tree[dir] ?? [],
	};
}
/** One test bank: a git project at `/work/app`, its subdirectory, and a bare `/work/legacy`. */
function probeCase(over: Partial<ProjectInput> = {}): ActiveScope {
	const probe = fakeFs({
		"/work": ["app", "legacy"],
		"/work/app": [".git", "src", "package.json"],
		"/work/app/src": ["main.ts"],
		"/work/legacy": ["game.cpp"],
	});
	return detectProject({ cwd: "/work/app", home: "/home/me", probe, ...over });
}

describe("project identity from a directory", () => {
	it("uses the nearest .git ancestor, so any subdirectory names the same project", () => {
		const nested = probeCase({ cwd: "/work/app/src" });
		expect(nested).toMatchObject({ mode: "on", name: "app", source: "git", at: "/work/app" });
		expect(describeScope(nested)).toContain("git: /work/app");
	});
	it("finds a project with no Git, because a project is a place", () => {
		// 28 of one bank's 50 recorded cwds had no `.git` ancestor at all.
		for (const marker of ["AGENTS.md", "CLAUDE.md", "package.json", "CMakeLists.txt", "Makefile", "go.mod", "App.sln"]) {
			const scope = detectProject({
				cwd: "/home/me/Projects/tool", home: "/home/me",
				probe: fakeFs({ "/home/me": [], "/home/me/Projects": [], "/home/me/Projects/tool": [marker] }),
			});
			expect(scope, marker).toMatchObject({ name: "tool", source: "marker", at: "/home/me/Projects/tool" });
		}
	});
	it("uses a path written in core/activeProjects.md when the directory holds nothing", () => {
		const scope = probeCase({ cwd: "/work/legacy", declared: ["/work/legacy"] });
		expect(scope).toMatchObject({ name: "legacy", source: "declared", at: "/work/legacy" });
	});
	it("keeps a directory a project once it has been one, even after its marker goes", () => {
		const scope = probeCase({ cwd: "/work/legacy", learned: { legacy: "/work/legacy" } });
		expect(scope).toMatchObject({ name: "legacy", source: "learned", at: "/work/legacy" });
	});
	it("claims the nearest directory that is not home, a temp tree or the root", () => {
		// A project is a place (2026-12-02), so a bare directory claims itself: the owner's list cannot
		// be assumed, and a new project holds nothing yet that could be recognised by a marker.
		const scope = probeCase({ cwd: "/work/legacy" });
		expect(scope).toMatchObject({ mode: "on", name: "legacy", source: "marker", at: "/work/legacy" });
		const opts = { local: localNames({}, scope.at, scope.name) };
		expect(scopeWeight("knowledge/legacy/release.md", scope.name, opts)).toBe(1);
		expect(scopeWeight("knowledge/other/x.md", scope.name, opts)).toBe(FOREIGN_PROJECT_WEIGHT);
		expect(scopeWeight("knowledge/flat.md", scope.name, opts)).toBe(1);
	});
	it("claims the deepest directory when a bare tree has nothing to go on, and says which it chose", () => {
		// Two guesses, both wrong in a different way: the outer folder merges every project inside it,
		// the inner one keeps them apart. Pinning the choice keeps a later "improvement" from silently
		// merging notes filed under the first answer.
		const probe = fakeFs({ "/": ["work"], "/work": ["p"], "/work/p": ["src"], "/work/p/src": [] });
		expect(detectProject({ cwd: "/work/p/src", home: "/home/me", probe })).toMatchObject({ name: "src", at: "/work/p/src" });
		// The moment any ancestor declares a project, that ancestor wins and the subdirectory follows it.
		const withMarker = fakeFs({ "/": ["work"], "/work": ["p"], "/work/p": ["package.json"], "/work/p/src": [] });
		expect(detectProject({ cwd: "/work/p/src", home: "/home/me", probe: withMarker })).toMatchObject({ name: "p", at: "/work/p" });
	});

	it("still ranks every note equally when nothing can be claimed", () => {
		// Refused the whole way up: the walk started in home, so there is no project and no preference.
		const scope = detectProject({ cwd: "/home/me", home: "/home/me", probe: fakeFs({ "/home/me": [".git"], "/home": ["me"], "/": ["home"] }) });
		expect(scope).toMatchObject({ mode: "on", name: null, source: "none" });
		const opts = { local: localNames({}, scope.at, scope.name) };
		for (const rel of ["knowledge/app/release.md", "knowledge/other/x.md", "knowledge/flat.md"]) expect(scopeWeight(rel, scope.name, opts)).toBe(1);
	});
	it("never makes the home directory, a temp tree, or the filesystem root a project", () => {
		const probe = fakeFs({
			"/": ["home", "tmp", "work"], "/home": [], "/home/me": [".git", "AGENTS.md"],
			"/tmp/job": [".git", "AGENTS.md"], "/var/folders/zz/T/x": [".git"], "/work": ["app"],
		});
		expect(detectProject({ cwd: "/home/me", home: "/home/me", probe })).toMatchObject({ name: null, source: "none" });
		expect(detectProject({ cwd: "/tmp/job", home: "/home/me", probe })).toMatchObject({ name: null, source: "none" });
		expect(detectProject({ cwd: "/var/folders/zz/T/x", home: "/home/me", probe, tmpRoots: [...DEFAULT_TMP_ROOTS, "/var/folders"] })).toMatchObject({ name: null, source: "none" });
		// Prove the guard: drop it and the same directories do resolve, which is what they must not do.
		expect(detectProject({ cwd: "/tmp/job", home: "/home/me", probe, tmpRoots: [] })).toMatchObject({ name: "job", source: "git" });
	});
	it("still finds a project when the home directory itself sits in a temp tree", () => {
		// A test harness or a sandbox puts $HOME under $TMPDIR. Refusing everything below it would mean
		// this machine cannot hold a project, which is not what a throwaway-directory guard is for.
		const home = "/var/folders/zz/T/home";
		const probe = fakeFs({ [home]: ["proj"], "/var/folders/zz/T": ["home"], "/var/folders": ["zz"], "/var": ["folders"], "/": ["var"], [`${home}/proj`]: [".git"] });
		expect(detectProject({ cwd: `${home}/proj`, home, probe })).toMatchObject({ name: "proj", source: "git" });
		expect(detectProject({ cwd: home, home, probe })).toMatchObject({ name: null });
	});
	it("gives two same-name directories two ids, and keeps an id the directory already earned", () => {
		const web = "/work/web/mouse-trap", mobile = "/work/mobile/mouse-trap";
		const probe = fakeFs({ "/work": ["web", "mobile"], [web]: ["AGENTS.md"], [mobile]: ["AGENTS.md"], "/work/web": [], "/work/mobile": [] });
		// The first sighting keeps the plain name; the same directory keeps it forever after.
		expect(detectProject({ cwd: web, home: "/home/me", probe })).toMatchObject({ name: "mouse-trap", source: "marker" });
		expect(detectProject({ cwd: web, home: "/home/me", probe, learned: { "mouse-trap": web } })).toMatchObject({ name: "mouse-trap", source: "marker" });
		// The second is extended with its parent, so one project's notes cannot file into the other's.
		const second = detectProject({ cwd: mobile, home: "/home/me", probe, learned: { "mouse-trap": web } });
		expect(second).toMatchObject({ name: "mobile-mouse-trap", at: mobile });
		expect(detectProject({ cwd: mobile, home: "/home/me", probe, learned: { "mouse-trap": web, "mobile-mouse-trap": mobile } })).toMatchObject({ name: "mobile-mouse-trap" });
	});
	it("strips a leading dot, because a dot-named folder is invisible to the index", () => {
		const scope = detectProject({ cwd: "/home/me/.emacs.d/lisp", home: "/home/me", probe: fakeFs({ "/home/me": [], "/home/me/.emacs.d": [".git", "init.el"], "/home/me/.emacs.d/lisp": [] }) });
		expect(scope).toMatchObject({ name: "emacs.d", source: "git", at: "/home/me/.emacs.d" });
		expect(assignId("..dots", "/x/y", {})).toBe("dots");
		expect(assignId("app", "/work/app", {})).toBe("app");
		// No free name left at all: keep the shared id and let the drift notice report it.
		expect(assignId("app", "/a/app", { app: "/b/app", "a-app": "/c/app", "x-a-app": "/d/app", "app-2": "/e/app", "app-3": "/f/app", "app-4": "/g/app", "app-5": "/h/app", "app-6": "/i/app", "app-7": "/j/app", "app-8": "/k/app", "app-9": "/l/app" })).toBe("app");
	});
	it("reads scope.name and scope.roots as overrides, not as setup", () => {
		expect(probeCase({ name: "chosen" })).toMatchObject({ name: "chosen", source: "name" });
		expect(probeCase({ roots: { "/work/legacy": "legacy-id" }, cwd: "/work/legacy" })).toMatchObject({ name: "legacy-id", source: "override" });
		// Most specific containing path wins, and a .git below it does not.
		expect(probeCase({ roots: { "/work": "work-id" }, cwd: "/work/app/src" })).toMatchObject({ name: "work-id", source: "override" });
		expect(probeCase({ roots: { "/work": "work-id", "/work/app": "app-id" }, cwd: "/work/app/src" })).toMatchObject({ name: "app-id", source: "override" });
		// Two ids for one resolved root is a config mistake: claim nothing rather than pick one.
		expect(probeCase({ roots: { "/work/app": "one", "/work/app/../app": "two" }, cwd: "/work/app" })).toMatchObject({ name: null, source: "none" });
		// An override whose directory is gone does not match, so detection carries on.
		expect(probeCase({ roots: { "/gone/app": "ghost" }, cwd: "/work/app" })).toMatchObject({ name: "app", source: "git" });
	});
	it("resolves symlinks on both sides of a comparison", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scope-symlink-")));
		try {
			const dir = path.join(root, "physical"), alias = path.join(root, "alias");
			fs.mkdirSync(dir); fs.mkdirSync(path.join(dir, ".git")); fs.symlinkSync(dir, alias, "dir");
			const probe: FsProbe = { isDirectory: (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } }, entries: (d) => { try { return fs.readdirSync(d); } catch { return []; } } };
			const real = (d: string) => { try { return fs.realpathSync.native(d); } catch { return null; } };
			const fromAlias = detectProject({ cwd: alias, home: os.homedir(), probe, real, tmpRoots: [] });
			expect(fromAlias.at).toBe(real(dir));
			expect(detectProject({ cwd: alias, home: os.homedir(), roots: { [dir]: "phys" }, probe, real, tmpRoots: [] })).toMatchObject({ name: "phys", source: "override" });
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("reads one switch, and a retired mode name simply means on", () => {
		expect(detectProject({ cwd: "/work/app", home: "/home/me", mode: "off", probe: fakeFs({ "/work": [], "/work/app": [".git"] }) })).toMatchObject({ mode: "off", name: null, at: "" });
		// Off means off even with a stale name in the config — the switch is the only thing that opens it.
		expect(detectProject({ cwd: "/work/app", home: "/home/me", mode: "off", name: "chosen", probe: fakeFs({ "/work": [], "/work/app": [".git"] }) })).toMatchObject({ mode: "off", name: null });
		for (const retired of ["auto", "explicit", "mapped"] as const) {
			const scope = detectProject({ cwd: "/work/app", home: "/home/me", mode: retired, probe: fakeFs({ "/work": [], "/work/app": [".git"] }) });
			expect(scope).toMatchObject({ mode: "on", name: "app" });   // nobody is asked to migrate a config
		}
		expect(detectProject({ cwd: "/work/app", home: "/home/me", mode: "on", probe: fakeFs({ "/work": [], "/work/app": [".git"] }) })).toMatchObject({ mode: "on" });
	});
});

describe("the question decides which project is read", () => {
	const names = ["mouse-trap", "mobile-mouse-trap", "BudgetKite", "emacs.d"];
	it("finds a project named in the question, whole-word and case-insensitively", () => {
		expect([...queryProjectNames("how do we release Mouse-Trap?", names)]).toEqual(["mouse-trap"]);
		expect([...queryProjectNames("BUDGETKITE migration", names)]).toEqual(["BudgetKite"]);
		expect([...queryProjectNames("the .emacs.d init order", names)]).toEqual(["emacs.d"]);
		expect([...queryProjectNames("how do we release this?", names)]).toEqual([]);
		// A name at either edge of the sentence, and a name followed by its own punctuation.
		expect([...queryProjectNames("mouse-trap", names)]).toEqual(["mouse-trap"]);
		expect([...queryProjectNames("BudgetKite's schema", names)]).toEqual(["BudgetKite"]);
		expect([...queryProjectNames("the release, see mouse-trap.", names)]).toEqual(["mouse-trap"]);
	});
	it("does not read a longer name as the shorter one it starts with", () => {
		// "mouse-trap-web" is not "mouse-trap": a hyphenated id is one word, and a partial match here
		// would answer a question about one project as if it had asked about another.
		expect([...queryProjectNames("release procedure for mouse-trap-web", names)]).toEqual([]);
		expect([...queryProjectNames("mouse-trapping the cursor", names)]).toEqual([]);
		expect([...queryProjectNames("the BudgetKiteV2 rewrite", names)]).toEqual([]);
	});
	it("ranks both when the question asks about both", () => {
		expect([...queryProjectNames("compare mouse-trap and mobile-mouse-trap releases", names)].sort()).toEqual(["mobile-mouse-trap", "mouse-trap"]);
	});
});

describe("project rank", () => {
	const inApp: ActiveScope = { mode: "on", name: "app", source: "git", at: "/work/app", legacy: null };
	it("is a multiplier that never hides a note and never touches global ones", () => {
		const opts = { local: localNames({}, inApp.at, inApp.name) };
		expect(scopeWeight("knowledge/app/x.md", inApp.name, opts)).toBe(1);
		expect(scopeWeight("knowledge/flat.md", inApp.name, opts)).toBe(1);
		expect(scopeWeight("knowledge/shared/x.md", inApp.name, opts)).toBe(1);
		expect(scopeWeight("core/dailyContext.md", inApp.name, opts)).toBe(1);
		expect(scopeWeight("history/daily/2026-11/2026-11-30-dailyContext.md", inApp.name, opts)).toBe(1);
		expect(scopeWeight("knowledge/beta/x.md", inApp.name, opts)).toBe(FOREIGN_PROJECT_WEIGHT);
		// A weight, not a filter: a foreign note 2x better on words still wins.
		expect(100 * FOREIGN_PROJECT_WEIGHT).toBeGreaterThan(50);
	});
	it("treats a directory that was never claimed as having no preference", () => {
		// `scope.mode off` is the caller's decision to pass a constant weight; the rule itself only ever
		// sees a resolved project or none.
		expect(scopeWeight("knowledge/beta/x.md", null)).toBe(1);
		// A folder naming a project the owner has seen is still a project note with nothing claimed: a
		// note filed while the resolver declined to claim must not silently become global.
		expect(scopeWeight("knowledge/beta/x.md", null, { knownNames: new Set(["beta"]) })).toBe(FOREIGN_PROJECT_WEIGHT);
		expect(scopeWeight("knowledge/app/x.md", null, { local: new Set(["app"]), knownNames: new Set(["app"]) })).toBe(1);
		// The set the caller builds: every sighting plus the project resolved now.
		expect([...knownNames(["beta", "gamma"], "app")].sort()).toEqual(["app", "beta", "gamma"]);
	});
	it("follows the question when it names another project", () => {
		const named = new Set(["beta"]);
		expect(scopeWeight("knowledge/beta/x.md", inApp.name, { named })).toBe(1);
		expect(scopeWeight("knowledge/app/x.md", inApp.name, { named })).toBe(FOREIGN_PROJECT_WEIGHT);
		expect(scopeWeight("knowledge/gamma/x.md", inApp.name, { named })).toBe(FOREIGN_PROJECT_WEIGHT);
		expect(scopeWeight("knowledge/flat.md", inApp.name, { named })).toBe(1);
		// Two named: both first, everything else below.
		const two = new Set(["app", "beta"]);
		expect(scopeWeight("knowledge/app/x.md", inApp.name, { named: two })).toBe(1);
		expect(scopeWeight("knowledge/beta/x.md", inApp.name, { named: two })).toBe(1);
		expect(scopeWeight("knowledge/gamma/x.md", inApp.name, { named: two })).toBe(FOREIGN_PROJECT_WEIGHT);
	});
	it("keeps flat, shared and dot-folder paths global", () => {
		for (const rel of ["knowledge/x.md", "knowledge/shared/y.md", "knowledge/shared/deep/y.md", "core/a.md", "history/h.md"]) expect(fileScope(rel)).toBeNull();
		expect(fileScope("knowledge/app/y.md")).toBe("app");
		expect(fileScope("knowledge/app/deep/y.md")).toBe("app");
	});
});

describe("project paths read from prose", () => {
	it("reads the paths the owner wrote for another purpose", () => {
		const text = [
			"- **BudgetKite:** `~/Projects/Desktop/BudgetKite`, main.",
			"- **Other:** /home/me/Projects/other is the second one.",
			"- Deep: `/home/me/Projects/a/b` and `~/Projects/c/d`.",
		].join("\n");
		expect(declaredPaths(text, "/home/me")).toEqual([
			"/home/me/Projects/Desktop/BudgetKite", "/home/me/Projects/other", "/home/me/Projects/a/b", "/home/me/Projects/c/d",
		]);
	});
	it("does not mistake a command or a document path for a project", () => {
		const text = [
			"run `SQLITE3=/usr/local/bin/sqlite3 ./docs/harness/run_all.sh` (verify path)",
			"inspect `docs/evidence/ui-polish/REVIEW.md`, then `npm run verify`.",
			"see `~/Projects/tool`, and `~/Documents`, and `~`.",
			"live `rodrigo.mmb` (md5 `9cb33bbc…`)",
		].join("\n");
		// Only a project under home, at least two directories deep, counts: `/usr/local/bin/sqlite3` is a
		// file nobody declared, `docs/evidence/…` is a document path read mid-word, `~/Documents` is a
		// folder inside home rather than a project, and a hash is not a path.
		expect(declaredPaths(text, "/home/me")).toEqual(["/home/me/Projects/tool"]);
	});
	it("drops a trailing sentence mark and keeps a path that ends in one", () => {
		expect(declaredPaths("lives at /home/me/Projects/tool.", "/home/me")).toEqual(["/home/me/Projects/tool"]);
		expect(declaredPaths("/home/me/Projects/tool, main", "/home/me")).toEqual(["/home/me/Projects/tool"]);
		expect(declaredPaths("outside home: /opt/projects/tool", "/home/me")).toEqual([]);
	});
});

describe("what the mode reports", () => {
	const active: ActiveScope = { mode: "on", name: "test1", source: "marker", at: "/Users/me/B/test1", legacy: null };
	it("names the directory the id came from, because a basename is not an identity", () => {
		expect(describeScope({ mode: "off", name: null, source: "off", at: "", legacy: null })).toBe("scope: off (notes from every project compete equally)");
		expect(describeScope(active)).toContain(`marker: ${"/Users/me/B/test1"}`);
		expect(describeScope(active)).toContain("test1");
		const none = describeScope({ mode: "on", name: null, source: "none", at: "/Users/me", legacy: null });
		expect(none).toContain("no project claimed");
		expect(none).toContain("/Users/me");
	});
	it("says so when a known project name reappears from a different directory", () => {
		expect(scopePathNotice(null, active)).toBeNull();
		expect(scopePathNotice("/Users/me/B/test1", active)).toBeNull();
		expect(scopePathNotice("", active)).toBeNull();
		const notice = scopePathNotice("/Users/me/A/test1", active);
		expect(notice).toContain("/Users/me/A/test1");
		expect(notice).toContain("knowledge/test1/ serves both");
		expect(notice).toContain("/memory project here"); // the way out is named, not implied
		expect(scopePathNotice("/Users/me/A/test1", { ...active, name: null })).toBeNull();
		expect(scopePathNotice("/Users/me/A/test1", { ...active, at: "" })).toBeNull();
	});
	it("counts each knowledge folder by what it is worth here", () => {
		const lines = scopeFolders(["knowledge/flat.md", "knowledge/test1/a.md", "knowledge/beta/b.md", "knowledge/beta/c.md", "core/x.md"], active);
		expect(lines).toEqual([
			"global: 2 file(s), ranked normally here",
			"project:beta: 2 file(s), ranked below local notes here",
			"project:test1: 1 file(s), ranked normally here",
		]);
		// Off: nothing is ranked below anything.
		expect(scopeFolders(["knowledge/beta/b.md"], { mode: "off", name: null, source: "off", at: "", legacy: null }))
			.toEqual(["project:beta: 1 file(s), ranked normally here"]);
	});
	it("names the folder a new note should go in, and only a folder the index can see", () => {
		// Pinned byte-for-byte: this is what a bank with scope off has always been told.
		expect(captureGuideline(null)).toBe("as a knowledge file in knowledge/<name>.md. ");
		expect(captureGuideline("gravel-job-estimator")).toContain("knowledge/gravel-job-estimator/<name>.md");
		expect(captureGuideline("gravel-job-estimator")).toContain("flat in knowledge/<name>.md");
		// A dot-named folder is skipped by scanMarkdownFiles, so pointing a note there would delete it
		// from search, not merely rank it lower.
		expect(captureGuideline(".emacs.d")).toBe(captureGuideline(null));
		expect(captureGuideline("")).toBe(captureGuideline(null));
	});
});

describe("scope settings", () => {
	it("ships the switch on, because the feature is the improvement and not an experiment", () => {
		expect(DEFAULT_SCOPE).toEqual({ mode: "on", name: "" });
	});
	it("accepts one switch and keeps the retired names readable", () => {
		for (const mode of ["on", "off", "auto", "explicit", "mapped"]) expect(changeSetting(defaultSettings(), "scope.mode", mode).scope.mode).toBe(mode);
		expect(() => changeSetting(defaultSettings(), "scope.mode", "sideways")).toThrow("scope.mode");
		expect(defaultSettings().scope.mode).toBe("on");
		expect(settingsLines(changeSetting(defaultSettings(), "scope.mode", "on"))).toContain("  scope.mode = on");
		expect(settingsLines(defaultSettings())).toContain("  scope.mode = on");
		// The hint is the only place a reader learns the switch exists, so it must name both halves.
		const hint = SETTING_SPECS.find((s) => s.key === "scope.mode")?.hint ?? "";
		expect(hint).toContain("on | off");
		expect(hint).toContain("project is found from the directory");
		expect(hint).not.toContain("auto |");
	});
	it("keeps validating overrides, and does not enable the mode when only roots are set", () => {
		const settings = changeSetting(defaultSettings(), "scope.roots", '{"/work/a  b":"BudgetKite","/work/other":"BudgetKite"}');
		expect(settings.scope.mode).toBe("on");   // the default, not an effect of setting roots
		expect(settingsLines(settings)).toContain('  scope.roots = {"/work/a  b":"BudgetKite","/work/other":"BudgetKite"}');
		for (const roots of [{ relative: "app" }, { "/work/app": ".hidden" }, { "/work/app": "Shared" }, { "/a": "App", "/b": "app" }, []]) {
			expect(() => changeSetting(settings, "scope.roots", JSON.stringify(roots))).toThrow("scope.roots");
			expect(parseSettings({ scope: { mode: "mapped", roots } }).scope.roots).toBeUndefined();
		}
		expect(parseSettings({ scope: { mode: "on", name: "../bad" } }).scope).toEqual({ mode: "on", name: "" });
		for (const name of ["../alpha", "/tmp", "shared", ".", "..", "alpha\n"]) expect(validScopeName(name)).toBe(false);
	});
});

describe("rank through the shipped index", () => {
	// Measured on this index: the foreign notes score 0.574 and the local one 0.544, so the raw order
	// puts a foreign note first and 0.6× is enough to flip it. Scores this close are what a weight is
	// for; a fixture where one note repeated the word twelve times would only have proved BM25.
	const FOREIGN = "# Zephyrledger\n\nZephyrledger settles the ledger. Zephyrledger again.\n";
	const LOCAL = "# Zephyrledger\n\nZephyrledger settles the ledger, in this project only.\n";
	function bank(extra: Array<[string, string]> = []): string {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scope-rank-")));
		const put = (rel: string, text: string) => { const full = path.join(root, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); };
		for (let i = 0; i < 12; i++) put(`knowledge/beta/${i}.md`, FOREIGN);
		put("knowledge/app/note.md", LOCAL);
		for (const [rel, text] of extra) put(rel, text);
		return root;
	}
	const active: ActiveScope = { mode: "on", name: "app", source: "git", at: "/work/app", legacy: null };
	const weigh = (rel: string) => scopeWeight(rel, active.name, { local: new Set(["app"]) });

	it("applies the weight before the slot cut, so a local note wins the slot", () => {
		const root = bank();
		try {
			const index = new MemoryIndex(root); index.build();
			const plain = index.search("zephyrledger", 1);
			expect(plain[0].path).toMatch(/^knowledge\/beta\//);
			expect(index.searchForContext("zephyrledger", 1, undefined, { weight: weigh }).map((r) => r.path)).toEqual(["knowledge/app/note.md"]);
			// A weight of 1 everywhere is what a filter would have looked like from the outside, and it is
			// exactly the unweighted order: nothing here hides a note.
			expect(index.search("zephyrledger", 20, () => 1).map((r) => r.path)).toEqual(index.search("zephyrledger", 20).map((r) => r.path));
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("ranks a foreign note lower without hiding it", () => {
		const root = bank();
		try {
			const index = new MemoryIndex(root); index.build();
			const list = index.search("zephyrledger", 20, weigh);
			expect(list[0].path).toBe("knowledge/app/note.md");
			expect(list.filter((r) => r.path.startsWith("knowledge/beta/"))).toHaveLength(12);
			// Same thirteen notes either way: the order moved, the membership did not.
			expect(list.map((r) => r.path).sort()).toEqual(index.search("zephyrledger", 20).map((r) => r.path).sort());
			// Rank, not removal: every foreign note is still 0.6× its own unweighted score.
			const unweighted = new Map(index.search("zephyrledger", 20).map((r) => [r.path, r.score]));
			for (const hit of list) expect(hit.score).toBeCloseTo(unweighted.get(hit.path)! * (hit.path.startsWith("knowledge/beta/") ? FOREIGN_PROJECT_WEIGHT : 1), 10);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("changes nothing at all when the switch is off", () => {
		// Off is the caller passing a constant weight, so this rule is never consulted.
		const root = bank();
		try {
			const index = new MemoryIndex(root); index.build();
			expect(index.search("zephyrledger", 20, weigh).map((r) => r.path)).not.toEqual(index.search("zephyrledger", 20).map((r) => r.path));
			expect(index.search("zephyrledger", 20, () => 1).map((r) => r.path)).toEqual(index.search("zephyrledger", 20).map((r) => r.path));
			expect(index.searchForContext("zephyrledger", 3, undefined, { weight: () => 1 }).map((r) => r.path))
				.toEqual(index.searchForContext("zephyrledger", 3).map((r) => r.path));
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("measures the history bar against the scores that actually applied", () => {
		const root = bank([
			["history/daily/2026-11/2026-11-30-dailyContext.md", "# Zephyrledger yesterday\n\nZephyrledger settled the ledger in full, twice.\n"],
			["knowledge/flat.md", "# Zephyrledger flat\n\nZephyrledger settles the ledger.\n"],
		]);
		try {
			const index = new MemoryIndex(root); index.build();
			const plain = index.searchForContext("zephyrledger", 3);
			const hits = index.searchForContext("zephyrledger", 3, undefined, { weight: weigh });
			// The bar is half the top score after weighting, and weighting lowered it: the local note is
			// on top now, so an archive that cleared the lower bar is in, not excluded by a foreign note's
			// score it never competed against.
			expect(hits[0].path).toBe("knowledge/app/note.md");
			expect(hits[0].score).toBeLessThan(plain[0].score);
			const history = hits.filter((r) => r.path.startsWith("history/"));
			expect(history.length).toBeGreaterThan(0);
			for (const hit of history) expect(hit.score).toBeGreaterThan(hits[0].score * 0.5);
			// Flat knowledge is global, so it is ranked as if there were no scope at all.
			expect(hits.map((r) => r.path)).toContain("knowledge/flat.md");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
});
