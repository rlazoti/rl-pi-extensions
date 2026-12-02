import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { captureGuideline, DEFAULT_SCOPE, describeScope, detectScope, fileScope, scopePathNotice, scopeReason, validScopeName } from "./scope.js";
import { MemoryIndex } from "./search.js";
import { parseSettings } from "./settings.js";
describe("optional path-derived scope", () => {
	it("preserves flat/shared/global paths and fails closed for unresolved project folders", () => {
		const alpha = detectScope({ mode: "explicit", name: "alpha" }, "/tmp");
		for (const rel of ["knowledge/flat.md", "knowledge/shared/x.md", "knowledge/alpha/x.md", "core/dailyContext.md", "history/design.md"]) expect(scopeReason(rel, alpha)).toBeNull();
		expect(scopeReason("knowledge/beta/x.md", alpha)).toContain("outside alpha");
		const missing = detectScope({ mode: "explicit", name: "" }, "/tmp");
		expect(scopeReason("knowledge/alpha/x.md", missing)).not.toBeNull();
		expect(scopeReason("knowledge/shared/x.md", missing)).toBeNull();
		expect(scopeReason("knowledge/beta/x.md", detectScope(DEFAULT_SCOPE, "/tmp"))).toBeNull();
		expect(fileScope("knowledge/shared/deep/x.md")).toBeNull();
		for (const name of ["../alpha", "/tmp", "shared", ".", "..", "alpha\n"]) expect(validScopeName(name)).toBe(false);
		expect(parseSettings({ scope: { mode: "explicit", name: "../bad" } }).scope).toEqual({ mode: "explicit", name: "" });
	});
	it("detects the nearest git directory or worktree marker, with an explicit override", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "scope-detect-"));
		try {
			const repo = path.join(root, "alpha"), nested = path.join(repo, "packages/widget"); fs.mkdirSync(nested, { recursive: true });
			fs.writeFileSync(path.join(repo, ".git"), "gitdir: /unused/worktree\n");
			expect(detectScope({ mode: "auto", name: "" }, nested)).toEqual({ mode: "auto", name: "alpha", source: "git", at: repo });
			expect(detectScope({ mode: "auto", name: "override" }, nested).source).toBe("explicit");
			fs.mkdirSync(path.join(nested, ".git")); expect(detectScope({ mode: "auto", name: "" }, nested).name).toBe("widget");
			expect(detectScope({ mode: "auto", name: "" }, path.join(root, "no-repo")).source).toBe("cwd");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("prints the directory a scope name came from, because a basename is not an identity", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "scope-identity-"));
		try {
			const repo = path.join(root, "PencilSprig"), nested = path.join(repo, "src/pages");
			fs.mkdirSync(nested, { recursive: true }); fs.mkdirSync(path.join(repo, ".git"));
			const loose = path.join(root, "test4"); fs.mkdirSync(loose);
			// A git project: the repo root is the identity, so any subdirectory names the same scope.
			const git = detectScope({ mode: "auto", name: "" }, nested);
			expect(git).toMatchObject({ name: "PencilSprig", source: "git", at: repo });
			expect(describeScope(git)).toContain(`git: ${repo}`);
			// A project need not be a git repo — 28 of one bank's 50 recorded cwds had no `.git` ancestor,
			// including the two busiest ($HOME and /tmp) — so the cwd half is the common case, and printed.
			const fromCwd = detectScope({ mode: "auto", name: "" }, loose);
			expect(fromCwd).toMatchObject({ name: "test4", source: "cwd", at: loose });
			expect(describeScope(fromCwd)).toContain(`cwd: ${loose}`);
			// An explicit name still says where the session is, and `off` stays the byte-compat line.
			expect(describeScope(detectScope({ mode: "explicit", name: "my-app" }, loose))).toContain(`scope: my-app (explicit: ${loose}; mode explicit)`);
			expect(describeScope(detectScope({ mode: "off", name: "" }, loose))).toBe("scope: off (off; mode off)");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("says so when a known scope name reappears from a different directory", () => {
		const active = { mode: "auto", name: "test1", source: "cwd", at: "/Users/me/B/test1" } as const;
		expect(scopePathNotice(null, active)).toBeNull();                          // first sighting: record, stay quiet
		expect(scopePathNotice("/Users/me/B/test1", active)).toBeNull();           // same directory, nothing to say
		expect(scopePathNotice("", active)).toBeNull();
		expect(scopePathNotice("/Users/me/A/test1", active)).toContain("/Users/me/A/test1");
		expect(scopePathNotice("/Users/me/A/test1", active)).toContain("knowledge/test1/ serves both");
		expect(scopePathNotice("/Users/me/A/test1", active)).toContain("scope.name"); // the way out is named, not implied
		expect(scopePathNotice("/Users/me/A/test1", { ...active, name: null })).toBeNull();
		expect(scopePathNotice("/Users/me/A/test1", { ...active, at: "" })).toBeNull();
	});
	it("excludes other projects before the candidate cap, without hiding them from explicit search", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "scope-ranking-"));
		try {
			const put = (rel: string, body: string) => { const full = path.join(root, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body); };
			for (let i = 0; i < 12; i++) put(`knowledge/beta/${i}.md`, "# Zephyrledger\n\nZephyrledger rules.\n");
			put("knowledge/alpha/note.md", "# Alpha\n\nZephyrledger note.\n");
			const index = new MemoryIndex(root); index.build(); const active = detectScope({ mode: "explicit", name: "alpha" }, root);
			expect(index.searchForContext("zephyrledger", 1, undefined, { filter: (rel) => !scopeReason(rel, active) }).map((r) => r.path)).toEqual(["knowledge/alpha/note.md"]);
			expect(index.search("zephyrledger", 20).some((r) => r.path.startsWith("knowledge/beta/"))).toBe(true);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("names the folder a new note should go in, and only a folder the index can see", () => {
		// Pinned byte-for-byte: this is what a bank with scope off has always been told.
		expect(captureGuideline(null)).toBe("as a knowledge file in knowledge/<name>.md. ");
		expect(captureGuideline("gravel-job-estimator")).toContain("knowledge/gravel-job-estimator/<name>.md");
		expect(captureGuideline("gravel-job-estimator")).toContain("flat in knowledge/<name>.md");
		// `.emacs.d` is a real scope name here (~/.emacs.d is a git repo) and a dot-directory is skipped by
		// scanMarkdownFiles, so pointing a note there would delete it from search, not merely un-scope it.
		expect(captureGuideline(".emacs.d")).toBe(captureGuideline(null));
		expect(captureGuideline("")).toBe(captureGuideline(null));
	});
});
