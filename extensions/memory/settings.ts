/** Validated optional policies. Defaults do not silently enable experimental tuning. */
import { DEFAULT_RETRIEVAL, type RetrievalConfig } from "./retrieval.js";
import { DEFAULT_MAINTENANCE, type MaintenanceConfig } from "./maintenance.js";
import { DEFAULT_SCOPE, validScopeName, validScopeRoots, type ScopeConfig } from "./scope.js";
import { DEFAULT_REVISIONS, type RevisionConfig } from "./revisions.js";
import { DEFAULT_GATE_LIMITS, type GateLimits } from "./writeGates.js";
import { DEFAULT_SEARCH, type SearchConfig } from "./semantic.js";
export interface RuntimeSettings { retrieval: RetrievalConfig; maintenance: MaintenanceConfig; scope: ScopeConfig; revisions: RevisionConfig; gates: GateLimits; search: SearchConfig }
type Spec = { key: string; valid: (value: unknown) => boolean; hint: string };
const number = (min: number, max: number) => (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
export const SETTING_SPECS: Spec[] = [
	{ key: "retrieval.mode", valid: (v) => v === "legacy" || v === "balanced", hint: "legacy | balanced (experimental)" },
	{ key: "retrieval.minScorePerTerm", valid: number(0, 1000), hint: "number 0..1000" },
	{ key: "retrieval.minRelativeScore", valid: number(0, 1), hint: "number 0..1" },
	{ key: "retrieval.topicStickiness", valid: (v) => typeof v === "boolean", hint: "true | false" },
	{ key: "retrieval.decisionCaveat", valid: (v) => v === "off" || v === "open" || v === "report", hint: "off | open (name the line that leaves the matter open) | report (also claim nothing decides it; wrong in 2 of its 3 firings when measured over the logged searches)" },
	{ key: "retrieval.toolFloor", valid: (v) => v === "off" || v === "report" || v === "empty-only", hint: "off | report | empty-only (apply the relevance floor to memory_search's own answer; empty-only speaks only when every note failed; needs retrieval.mode balanced)" },
	{ key: "maintenance.historyMaxDays", valid: (v) => number(0, 36500)(v) && Number.isInteger(v), hint: "integer days 0..36500 (0 = all ages)" },
	{ key: "maintenance.carryForwardWarnDays", valid: (v) => number(1, 36500)(v) && Number.isInteger(v), hint: "integer days 1..36500" },
	{ key: "maintenance.review", valid: (v) => v === "off" || v === "report", hint: "off | report (local weekly memory review)" },
	{ key: "scope.mode", valid: (v) => typeof v === "string" && ["off", "on", "auto", "explicit", "mapped"].includes(v as string), hint: "on | off (on: the project is found from the directory, notes from another project rank lower, nothing is hidden)" },
	{ key: "scope.roots", valid: validScopeRoots, hint: 'override only — JSON object mapping absolute directories to knowledge folder IDs, e.g. {"/work/app":"app"}; needed for no project that has a .git, an AGENTS.md or a build file' },
	{ key: "scope.name", valid: (v) => typeof v === "string" && (v === "" || validScopeName(v)), hint: "override only — force one folder name whatever the directory is (not shared, '.', '..', slash or control characters); empty clears it" },
	{ key: "revisions.enabled", valid: (v) => typeof v === "boolean", hint: "true | false" },
	{ key: "revisions.maxPerFile", valid: (v) => number(1, 100)(v) && Number.isInteger(v), hint: "integer 1..100" },
	{ key: "revisions.maxTotalBytes", valid: (v) => number(65536, 1024 * 1024 * 1024)(v) && Number.isInteger(v), hint: "integer bytes 65536..1073741824" },
	{ key: "search.semantic", valid: (v) => v === "off" || v === "auto", hint: "auto | off (auto: also search by meaning with qmd when it is installed)" },
	{ key: "search.semanticTimeoutMs", valid: (v) => number(200, 30000)(v) && Number.isInteger(v), hint: "integer milliseconds 200..30000" },
	{ key: "search.refreshDelayMs", valid: (v) => number(0, 600000)(v) && Number.isInteger(v), hint: "integer milliseconds 0..600000 (wait after a write before refreshing the qmd index)" },
	{ key: "gates.enabled", valid: (v) => typeof v === "boolean", hint: "true | false (write gates on core/dailyContext.md)" },
	{ key: "gates.completedWords", valid: (v) => number(0, 1000)(v) && Number.isInteger(v), hint: "integer 0..1000 (max words per Completed bullet; 0 = off)" },
	{ key: "gates.keyDecisionsWords", valid: (v) => number(0, 1000)(v) && Number.isInteger(v), hint: "integer 0..1000 (max words per Key Decisions bullet; 0 = off)" },
	{ key: "gates.dailyContextMaxChars", valid: (v) => number(0, 1_000_000)(v) && Number.isInteger(v), hint: "integer 0..1000000 (max characters a write may grow dailyContext to; 0 = off)" },
];
export function defaultSettings(): RuntimeSettings { return { retrieval: { ...DEFAULT_RETRIEVAL }, maintenance: { ...DEFAULT_MAINTENANCE }, scope: { ...DEFAULT_SCOPE }, revisions: { ...DEFAULT_REVISIONS }, gates: { ...DEFAULT_GATE_LIMITS }, search: { ...DEFAULT_SEARCH } }; }
export function parseSettings(raw: unknown): RuntimeSettings {
	const out = defaultSettings();
	for (const spec of SETTING_SPECS) {
		const [section, key] = spec.key.split(".");
		const value = (raw as any)?.[section]?.[key];
		if (spec.valid(value)) (out as any)[section][key] = value;
	}
	return out;
}
export function changeSetting(current: RuntimeSettings, key: string, text: string): RuntimeSettings {
	const spec = SETTING_SPECS.find((s) => s.key === key);
	if (!spec) throw new Error(`Unknown policy setting: ${key}`);
	let value: unknown = text;
	try { value = JSON.parse(text); } catch {}
	if (!spec.valid(value)) throw new Error(`${key}: expected ${spec.hint}`);
	const next = structuredClone(current);
	const [section, name] = key.split("."); (next as any)[section][name] = value;
	return next;
}
export function settingsLines(settings: RuntimeSettings): string[] {
	return SETTING_SPECS.map(({ key }) => {
		const [section, name] = key.split(".");
		const value = key === "scope.roots" ? JSON.stringify(settings.scope.roots ?? {}) : String((settings as any)[section][name]);
		return `  ${key} = ${value}`;
	});
}
