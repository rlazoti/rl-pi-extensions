/**
 * Path-derived rank, not authority, shadowing, or a privacy boundary.
 *
 * One switch for the owner (`scope.mode: off | on`); everything else is derived. A project is a
 * directory — Git is not required, and a basename alone does not identify one, because
 * `…/web/mouse-trap` and `…/mobile/mouse-trap` are two projects with one name. No filesystem
 * import here on purpose: the rule is a table over an injected probe, so the cases that decided
 * it (same-name directories, a non-Git tree, `$HOME`, a temp directory) are asserted rather than
 * simulated.
 */
import * as path from "node:path";

export type ScopeMode = "off" | "on";
/** Configs written before 2026-12-02 name one of the four modes; every one is read as `on`. */
export type ScopeConfigMode = ScopeMode | "auto" | "explicit" | "mapped";
export interface ScopeConfig { mode: ScopeConfigMode; name: string; roots?: Record<string, string> }
export const DEFAULT_SCOPE: ScopeConfig = { mode: "on", name: "" }; // automatic mode
export type ProjectSource = "off" | "override" | "name" | "git" | "marker" | "declared" | "learned" | "none";
export interface ActiveScope {
	/** Normalized: a legacy mode name never reaches a reader of this object. */
	mode: ScopeMode;
	name: string | null;
	source: ProjectSource;
	/** The directory the name came from — a resolved root, or the resolved cwd when there is none. */
	at: string;
	/** The config value `on` was read from, so `/memory scope` can name what it replaced. */
	legacy: ScopeConfigMode | null;
}

/** A directory that declares itself a project, without Git. */
export const PROJECT_DECLARING_FILES = ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".pi-project"];
/** A directory with a build manifest is a project too — the shape Pi is asked to work in most often. */
export const PROJECT_MANIFEST_FILES = [
	"package.json", "pyproject.toml", "setup.py", "Cargo.toml", "go.mod", "CMakeLists.txt", "Makefile",
	"meson.build", "pom.xml", "build.gradle", "Gemfile", "composer.json",
];
export const PROJECT_MANIFEST_SUFFIXES = [".sln", ".xcodeproj"];
/** Never a project, whatever it contains: one bank, many callers, and `/tmp` is not a project. */
export const DEFAULT_TMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
/**
 * What a note from another project loses. Not tuned: a starting value chosen so a foreign note
 * still wins when it is one-and-a-half times better on words, which is a rule a reader can check.
 * `scope.test.ts` pins the ordering this produces; the frozen-bank run decides the number.
 */
export const FOREIGN_PROJECT_WEIGHT = 0.6;

export function validScopeName(name: string): boolean {
	return name.length > 0 && name.length <= 100 && name.trim() === name && ![".", "..", "shared"].includes(name) && !/[\\/\p{Cc}]/u.test(name);
}
/** Only visible folder IDs and absolute directory paths. Legacy names retain their existing rules. */
export function validScopeRoots(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const names = new Map<string, string>();
	return Object.entries(value).every(([root, id]) => {
		if (!path.isAbsolute(root) || /\p{Cc}/u.test(root) || typeof id !== "string" || !validScopeName(id) || id.startsWith(".")) return false;
		// Common filesystem aliases must not become two IDs pointing at one knowledge folder.
		const key = id.toLowerCase().normalize("NFC"), previous = names.get(key);
		if (key === "shared" || (previous !== undefined && previous !== id)) return false;
		names.set(key, id);
		return true;
	});
}
/** `on` for every non-`off` value, including the three retired mode names. */
export function scopeEnabled(mode: ScopeConfigMode): boolean { return mode !== "off"; }

export interface FsProbe {
	isDirectory(dir: string): boolean;
	/** Directory entries, or an empty list when the directory cannot be read. */
	entries(dir: string): string[];
}
export interface ProjectInput {
	cwd: string;
	home: string;
	/** `scope.mode`. A retired name is read as `on` and reported through `legacy`. */
	mode?: ScopeConfigMode;
	/** Directories that are never a project, and anything below them. Defaults to the OS temp roots. */
	tmpRoots?: string[];
	/** `id → directory`, the bank's `.scope-paths.json`. Also the authority on which ids are taken. */
	learned?: Record<string, string>;
	/** Directories named in `core/activeProjects.md` — the list the owner keeps for another purpose. */
	declared?: string[];
	/** `scope.roots`: absolute directory → folder id. Wins over detection. */
	roots?: Record<string, string>;
	/** `scope.name`: force one id whatever the directory is. */
	name?: string;
	probe: FsProbe;
	/** Resolve symlinks. Defaults to returning the path as given. */
	real?: (dir: string) => string | null;
}

function under(dir: string, parent: string): boolean {
	return dir === parent || dir.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}
function hasGit(entries: string[]): boolean { return entries.includes(".git"); }
function declaresProject(entries: string[]): boolean {
	if (hasGit(entries)) return true;
	for (const name of PROJECT_DECLARING_FILES) if (entries.includes(name)) return true;
	for (const name of entries) {
		if (PROJECT_MANIFEST_FILES.includes(name)) return true;
		if (PROJECT_MANIFEST_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
	}
	return false;
}

/**
 * The folder a project's notes go in. A basename already held by another directory is extended
 * with its parent names (`web-mouse-trap`), because one folder serving two projects mixes them
 * quietly; a directory keeps the id the map holds for it, so a name is extended once and never
 * revisited.
 */
export function assignId(basename: string, dir: string, learned: Record<string, string>): string | null {
	const clean = (id: string) => id.replace(/^\.+/, "").replace(/[\\/\p{Cc}]/gu, "").trim().slice(0, 100);
	const taken = (id: string) => learned[id] !== undefined && learned[id] !== dir;
	const base = clean(basename);
	if (!validScopeName(base)) return null;
	if (!taken(base)) return base;
	const parts = dir.split(path.sep).filter(Boolean);
	for (let depth = 1; depth <= 3; depth++) {
		const chain = parts.slice(Math.max(0, parts.length - 1 - depth), parts.length - 1);
		if (!chain.length) break;
		const id = clean([...chain, base].join("-"));
		if (validScopeName(id) && !taken(id)) return id;
	}
	for (let n = 2; n <= 9; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
	// Two directories, no free name: keep the shared id and let the drift notice say so. Inventing
	// a third name would move a real project's notes out from under it.
	return base;
}

/**
 * Why this directory can never be a project, or null when it could. The walk in `detectFromDirectory`
 * stops at these, and `/memory project here` asks first so it never says "Remembered" about a
 * directory it is about to refuse. A throwaway tree that became a project would collect notes nobody
 * can find again: one bank recorded a session started in `$TMPDIR`.
 */
export function projectDirRefusal(dir: string, home: string, tmpRoots: readonly string[] = DEFAULT_TMP_ROOTS): string | null {
	if (dir === home) return "the home directory itself";
	if (path.dirname(dir) === dir) return "the filesystem root";
	// Inside the owner's home is never "temporary", even when home itself sits in a temp tree — a test
	// harness or a sandbox puts it there, and refusing everything under it would make this machine
	// unable to hold a project at all.
	if (under(dir, home)) return null;
	const inside = tmpRoots.find((tmp) => under(dir, tmp));
	return inside ? `a temporary tree under ${inside}` : null;
}

/** Which project, if any, the current directory belongs to. See the table in `docs/project-scope-design.md`. */
export function detectProject(input: ProjectInput): ActiveScope {
	const mode: ScopeMode = scopeEnabled(input.mode ?? "on") ? "on" : "off";
	const legacy: ScopeConfigMode | null =
		input.mode === "auto" || input.mode === "explicit" || input.mode === "mapped" ? input.mode : null;
	const hit = mode === "off" ? { name: null, source: "off" as ProjectSource, at: "" } : detectFromDirectory(input);
	return { mode, ...hit, legacy };
}

function detectFromDirectory(input: ProjectInput): { name: string | null; source: ProjectSource; at: string } {
	const real = input.real ?? ((dir: string) => dir);
	const here = real(path.resolve(input.cwd)) ?? path.resolve(input.cwd);
	// An explicit name is the owner's own statement and wins over anything detected.
	if (input.name !== undefined && validScopeName(input.name)) return { name: input.name, source: "name", at: here };

	// So does an explicit directory. The most specific containing path wins; two ids for one
	// resolved root is a config mistake, and no ranking is honest about that, so it resolves to none.
	let best = "";
	let ids = new Set<string>();
	for (const [root, id] of Object.entries(input.roots ?? {})) {
		const dir = real(path.resolve(root));
		if (!dir || !input.probe.isDirectory(dir) || dir.length < best.length) continue;
		if (!under(here, dir)) continue;
		if (dir !== best) { best = dir; ids = new Set(); }
		ids.add(id);
	}
	if (ids.size === 1) return { name: [...ids][0], source: "override", at: best };
	if (ids.size > 1) return { name: null, source: "none", at: best };

	const learned = input.learned ?? {};
	const declared = new Set(input.declared ?? []);
	const tmpRoots = input.tmpRoots ?? DEFAULT_TMP_ROOTS;
	// The first directory that would claim itself for want of anything better. Kept aside rather than
	// returned: `/work/app/src` must belong to `/work/app`, and only a walk that finds no marker all the
	// way up can conclude that the starting directory is the project.
	let fallback: { name: string; source: ProjectSource; at: string } | null = null;
	let dir = here;
	for (;;) {
		// A refused directory ends the walk rather than being climbed past. `/home/me` is refused, and
		// climbing to `/home` would make every note filed from a session started in home land in
		// `knowledge/home/` — a project nobody named, from a directory that is a container of projects.
		if (projectDirRefusal(dir, input.home, tmpRoots) !== null) break;
		if (input.probe.isDirectory(dir)) {
			const root = (source: ProjectSource, forced?: string) => {
				const name = forced ?? assignId(path.basename(dir), dir, learned);
				return name ? { name, source, at: dir } : null;
			};
			const entries = input.probe.entries(dir);
			// Order of evidence: the owner's list says it, then the repository, then a file that
			// declares a project, then the fact that it was a project before.
			if (declared.has(dir)) { const hit = root("declared"); if (hit) return hit; }
			if (hasGit(entries)) { const hit = root("git"); if (hit) return hit; }
			if (declaresProject(entries)) { const hit = root("marker"); if (hit) return hit; }
			const known = Object.entries(learned).find(([, at]) => at === dir)?.[0];
			if (known !== undefined) { const hit = root("learned", validScopeName(known) ? known : undefined); if (hit) return hit; }
			// Nothing declares it, and nothing below this point ever will: a bare directory is what an
			// empty new project and a scratch directory look like, and no rule that reads only the path
			// separates them. A project is a place (2026-12-02), so this directory claims itself unless a
			// stronger statement is found further up. One that grows an `AGENTS.md` or a `.git` later is
			// named the same way, so no note is orphaned by the change.
			if (!fallback) fallback = root("marker");
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	if (fallback) return fallback;
	// Reached only by walking past every directory that could claim, which in practice means the
	// walk ran from home or a temp tree and was refused the whole way up. Everything competes on its
	// own score — see the 2026-12-01 note in `docs/project-scope-design.md`: withholding every project
	// folder from a session started there is a silent loss, not a safe default.
	return { name: null, source: "none", at: here };
}

/**
 * The directories the owner named in `core/activeProjects.md`. That list is kept for another
 * purpose and already says where each project lives, which is the one thing a bare directory does
 * not tell you. Both `~/Projects/x` and `/Users/me/Projects/x` are read, in prose, in backticks or
 * bare. Only a path under the home directory counts: `docs/harness/run_all.sh` in a sentence
 * contains `/harness/run_all.sh`, and a project outside the home directory belongs in
 * `scope.roots`, where it was said on purpose. Depth ≥ 3 keeps `$HOME` and a single folder inside
 * it (`~/Documents`) from becoming projects because some prose mentioned them.
 */
export function declaredPaths(text: string, home: string): string[] {
	const found: string[] = [];
	for (const match of text.matchAll(/(?<![\w.~-])(~?\/[\w.@+%-]+(?:\/[\w.@+%-]+)*)/g)) {
		let raw = match[1];
		while (raw.length > 1 && /[.:!?)]$/.test(raw)) raw = raw.slice(0, -1);
		const dir = path.normalize(raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw);
		// A project path is at least two directories below home. Home itself and its direct children are
		// excluded on purpose: prose names "~/Downloads" and "~/.pi" as often as it names a project.
		if (dir === home || !under(dir, home)) continue;
		const below = path.relative(home, dir);
		if (!below || !below.includes(path.sep) || below.startsWith("..") || below.startsWith(".")) continue;
		if (!found.includes(dir)) found.push(dir);
	}
	return found;
}

/** Null means global; flat and shared notes stay compatible with existing banks. */
export function fileScope(rel: string): string | null {
	const parts = rel.split("/");
	return parts[0] === "knowledge" && parts.length > 2 && parts[1] !== "shared" ? parts[1] : null;
}
export function scopeLabel(rel: string): string { const name = fileScope(rel); return name ? `project:${name}` : "global"; }

/**
 * Which projects the question itself names — words, not meanings. `mouse-trap` in "how do we
 * release mouse-trap" is a name the bank holds; "how do we release this" names nothing and leaves
 * the directory as the only signal. A question that names two projects ranks both first, which is
 * the compare-the-two case. Conservative by design: a name the bank does not have is not a match.
 * Hyphen, underscore and plus are inside a word, so `mouse-trap-web` never reads as `mouse-trap`;
 * a dot is not, because a sentence ends with one and a hidden directory begins with one.
 */
export function queryProjectNames(query: string, names: Iterable<string>): Set<string> {
	const found = new Set<string>();
	const lower = query.toLowerCase();
	const edge = (ch: string) => ch === "" || !/[\p{L}\p{N}_+-]/u.test(ch);
	for (const name of names) {
		const needle = name.toLowerCase();
		if (!needle) continue;
		for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
			const before = at === 0 ? "" : lower[at - 1];
			const after = at + needle.length >= lower.length ? "" : lower[at + needle.length];
			if (edge(before) && edge(after)) { found.add(name); break; }
		}
	}
	return found;
}

/**
 * The multiplier on a note's BM25 score. Applied after the search returns, never inside it: the
 * index's statistics stay what every recorded number in this bank was measured against, which is
 * why this is a weight and not a per-project corpus. 1 means no change and nothing is ever 0 — a
 * note from another project ranks below an equal one rather than disappearing, so "what do I know
 * about X" stays answerable across projects.
 */
/**
 * Whether a note belongs to the project the session resolved to: 1 means it ranks as written, below
 * that means it ranks lower. A note with no project folder — flat or `knowledge/shared/`, and core
 * and history, which keep their own rules — always ranks as written: §"Storage" of
 * `docs/project-scope-design.md` put shared knowledge outside the scope mechanism, and rank is not a
 * reason to bury it. A note whose folder is a known project is a project note even when the folder
 * name is not a name this directory would choose; without that, a note filed from `$HOME` or `/tmp`
 * while the resolver declined to claim (before 2026-12-02, or in one of the refusals) would become
 * global the moment a session ran from a real project.
 */
export function scopeWeight(
	path: string, current: string | null,
	opts: { local?: ReadonlySet<string>; named?: ReadonlySet<string>; knownNames?: ReadonlySet<string>; weight?: number } = {},
): number {
	const local = opts.local ?? new Set<string>();
	const named = opts.named ?? new Set<string>();
	const knownNames = opts.knownNames ?? new Set<string>();
	const weight = opts.weight ?? FOREIGN_PROJECT_WEIGHT;
	const scope = fileScope(path);
	if (scope === null) return 1;                       // flat, shared, core, history
	// The question is the stronger statement: when it names projects, only those rank as written.
	if (named.size > 0) return named.has(scope) ? 1 : weight;
	if (scope === current || local.has(scope)) return 1;
	// Nothing claimed here: a folder the owner has been shown as a project stays a project note, and
	// anything else is treated as global rather than silently demoted.
	if (current === null) return knownNames.has(scope) ? weight : 1;
	return weight;
}

/**
 * Folder ids that belong to this directory: the one resolved now, plus every id sighted here. Two
 * checkouts of one project, or a directory that was claimed under two names, must not rank each
 * other's notes below their own home.
 */
export function localNames(seen: Readonly<Record<string, string>>, at: string, current: string | null): Set<string> {
	const out = new Set<string>();
	if (current) out.add(current);
	for (const [id, dir] of Object.entries(seen)) if (dir === at) out.add(id);
	return out;
}

/** The names that count as projects when judging a folder: every sighting, plus the current one. */
export function knownNames(names: Iterable<string>, current: string | null = null): Set<string> {
	const out = new Set(names);
	if (current) out.add(current);
	return out;
}

/**
 * Where the model is told to put a new knowledge note. Rank is read from the path and no tool
 * relocates a note, so this sentence is the only thing that ever fills a project folder — an agent
 * never told about `knowledge/<project>/` writes everything flat and the mode has nothing to rank.
 * Render this from the active scope on each prompt, not at tool registration.
 */
export function captureGuideline(name: string | null): string {
	// `assignId` strips a leading dot (`~/.emacs.d` → `emacs.d`) because a dot-named folder is
	// invisible to the index and would leave search as well as injection. Guard kept for a name that
	// reached here from `scope.name` unchanged.
	if (!name || name.startsWith(".")) return "as a knowledge file in knowledge/<name>.md. ";
	return `as a knowledge file — project-only notes in knowledge/${name}/<name>.md, and anything another project could use flat in knowledge/<name>.md. `;
}

/**
 * The directory the name came from travels with it: the name is derived, so a reader must be able to
 * check which of two same-name directories it was read from, and what happens when nothing matches
 * has to be visible rather than assumed.
 */
export function describeScope(active: ActiveScope): string {
	if (active.mode === "off") return "scope: off (notes from every project compete equally)";
	if (!active.name) return `project scope: on, no project claimed (${active.source}: ${active.at}; every knowledge folder competes on its own score)`;
	return `project scope: ${active.name} (${active.source}: ${active.at})`;
}

/**
 * One project name, two directories: `knowledge/<name>/` now serves both. That is right for a
 * second checkout of one project and wrong for two projects that share a basename, and no rule in
 * the code can tell those apart — so the change of sighting is reported once, naming both paths.
 */
export function scopePathNotice(known: string | null, active: ActiveScope): string | null {
	if (!active.name || !active.at || !known || known === active.at) return null;
	return `project "${active.name}" was last used from ${known} and is now ${active.at} — knowledge/${active.name}/ serves both. If they are different projects, separate them with /memory project here <name>.`;
}

/** What each knowledge folder is worth in this directory, counted rather than truncated. */
export function scopeFolders(files: string[], active: ActiveScope): string[] {
	const groups = new Map<string, { count: number; first: boolean }>();
	for (const rel of files) {
		const label = scopeLabel(rel);
		const ahead = scopeWeight(rel, active.name, { local: new Set(active.name ? [active.name] : []) }) === 1;
		const previous = groups.get(label);
		groups.set(label, { count: (previous?.count ?? 0) + 1, first: previous ? previous.first && ahead : ahead });
	}
	return [...groups].sort(([a], [b]) => a.localeCompare(b))
		.map(([label, group]) => `${label}: ${group.count} file(s), ${group.first ? "ranked normally here" : "ranked below local notes here"}`);
}
