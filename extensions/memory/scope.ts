/** Path-derived eligibility, not authority, shadowing, or a privacy boundary. */
import * as fs from "node:fs";
import * as path from "node:path";
export interface ScopeConfig { mode: "off" | "auto" | "explicit"; name: string }
export const DEFAULT_SCOPE: ScopeConfig = { mode: "off", name: "" };
export interface ActiveScope {
	mode: ScopeConfig["mode"];
	name: string | null;
	source: "off" | "explicit" | "git" | "cwd" | "unavailable";
	/** The directory the name came from: the repo root when a `.git` was found, else the resolved cwd. */
	at: string;
}
export function validScopeName(name: string): boolean {
	return name.length > 0 && name.length <= 100 && name.trim() === name && ![".", "..", "shared"].includes(name) && !/[\\/\p{Cc}]/u.test(name);
}
export function detectScope(config: ScopeConfig, cwd: string): ActiveScope {
	const here = path.resolve(cwd);
	if (config.mode === "off") return { mode: "off", name: null, source: "off", at: "" };
	if (validScopeName(config.name)) return { mode: config.mode, name: config.name, source: "explicit", at: here };
	if (config.mode === "explicit") return { mode: config.mode, name: null, source: "unavailable", at: here };
	let at = here;
	for (;;) {
		try {
			const marker = fs.lstatSync(path.join(at, ".git"));
			if (marker.isDirectory() || marker.isFile()) {
				const name = path.basename(at);
				return { mode: config.mode, name: validScopeName(name) ? name : null, source: validScopeName(name) ? "git" : "unavailable", at };
			}
		} catch {}
		const parent = path.dirname(at); if (parent === at) break; at = parent;
	}
	// A project need not be a git repo — measured on one bank's 50 recorded cwds, 28 had no `.git`
	// ancestor at all — so the cwd fallback is the common case, not the exotic one.
	const name = path.basename(here);
	return { mode: config.mode, name: validScopeName(name) ? name : null, source: validScopeName(name) ? "cwd" : "unavailable", at: here };
}
/** Null means global; flat and shared notes stay compatible with existing banks. */
export function fileScope(rel: string): string | null {
	const parts = rel.split("/");
	return parts[0] === "knowledge" && parts.length > 2 && parts[1] !== "shared" ? parts[1] : null;
}
export function scopeLabel(rel: string): string { const name = fileScope(rel); return name ? `project:${name}` : "global"; }
export function scopeReason(rel: string, active: ActiveScope): string | null {
	if (active.mode === "off") return null;
	const name = fileScope(rel);
	return name !== null && name !== active.name ? `scope ${name} is outside ${active.name ?? "unresolved explicit scope"} (still searchable)` : null;
}
/**
 * Where the model is told to put a new knowledge note. Eligibility is read from the path and no tool
 * relocates a note, so this sentence is the only thing that ever fills a scoped folder — an agent never
 * told about `knowledge/<scope>/` writes everything flat and the mode has nothing to filter. Null keeps
 * the pre-scope wording, byte for byte: the guideline is rendered when the tool registers, so it reflects
 * the config at load, which is the same rule every other setting follows (a change needs a reload).
 */
export function captureGuideline(name: string | null): string {
	// A dot-named project directory (`~/.emacs.d`, so scope `.emacs.d`) has no usable folder: a note under
	// `knowledge/.emacs.d/` is skipped by the index and leaves search as well as injection — that is how
	// `.retired/` stays invisible. Such a scope is told the flat path even though it is scoped.
	if (!name || name.startsWith(".")) return "as a knowledge file in knowledge/<name>.md. ";
	return `as a knowledge file — project-only notes in knowledge/${name}/<name>.md, and anything another project could use flat in knowledge/<name>.md. `;
}

/**
 * The directory the name came from travels with it. A scope is a bare basename, so two directories
 * with the same basename are one scope (`test1`, `ledger`, `todo-list` were all real collisions in one
 * bank) and nothing else on screen distinguishes them; without the path the merge is invisible.
 */
export function describeScope(active: ActiveScope): string {
	const label = active.name ?? (active.mode === "off" ? "off" : "unresolved");
	return `scope: ${label} (${active.at ? `${active.source}: ${active.at}` : active.source}; mode ${active.mode})`;
}

/**
 * One scope name, two directories: `knowledge/<name>/` now serves both. That is fine for a second
 * checkout of one project and wrong for two projects that share a basename, and no rule in the code
 * can tell those apart — so the change of sighting is reported once, naming both paths.
 */
export function scopePathNotice(known: string | null, active: ActiveScope): string | null {
	if (!active.name || !active.at || !known || known === active.at) return null;
	return `scope "${active.name}" was last used from ${known} and is now ${active.at} — knowledge/${active.name}/ serves both. If they are different projects, separate them with /memory config scope.name <folder>.`;
}
export function scopeFolders(files: string[], active: ActiveScope): string[] {
	const groups = new Map<string, { count: number; eligible: boolean }>();
	for (const rel of files) {
		const label = scopeLabel(rel), previous = groups.get(label);
		groups.set(label, { count: (previous?.count ?? 0) + 1, eligible: !scopeReason(rel, active) });
	}
	return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([label, group]) => `${label}: ${group.count} file(s), ${group.eligible ? "eligible" : "not injected here"}`);
}
