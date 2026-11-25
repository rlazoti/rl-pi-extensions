/** Read-only hygiene and eligibility, never deletion or task-completion inference. */
import { capFile, MAX_INJECTED_FILE_CHARS, MAX_INJECTED_FILE_LINES, MIN_FILE_CUT_CHARS } from "./caps.js";
import { withheldShare } from "./search.js";

export const DEFAULT_MAINTENANCE: MaintenanceConfig = { historyMaxDays: 0, carryForwardWarnDays: 14, review: "off" };
export interface MaintenanceConfig { historyMaxDays: number; carryForwardWarnDays: number; review: "off" | "report" }
const DAY = 86_400_000;
function ordinal(date: Date): number { return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY); }
export function archiveDate(rel: string): string | null {
	const match = rel.match(/^history\/daily\/(\d{4}-\d{2})\/(\d{4}-\d{2}-\d{2})-dailyContext\.md$/);
	if (!match || match[1] !== match[2].slice(0, 7)) return null;
	const at = new Date(`${match[2]}T12:00:00Z`);
	return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === match[2] ? match[2] : null;
}
export function archiveAgeDays(rel: string, now = new Date()): number | null {
	const day = archiveDate(rel); return day ? ordinal(now) - Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY) : null;
}
export function archiveReason(rel: string, maxDays: number, now = new Date()): string | null {
	if (maxDays <= 0) return null;
	const age = archiveAgeDays(rel, now);
	return age !== null && age > maxDays ? `archive ${age} days old, outside ${maxDays}-day injection window (still searchable)` : null;
}
function carriedItems(text: string): string[] {
	const items: string[] = []; let active = false;
	for (const line of text.split("\n")) {
		if (/^#{2,3}\s+/.test(line)) { active = /^#{2,3}\s+Carried Forward\s*$/.test(line); continue; }
		if (!active || /^\s*<!--/.test(line)) continue;
		const bullet = line.match(/^\s*[-*]\s+(.+)/);
		if (bullet) items.push(bullet[1].trim());
		else if (/^\s+\S/.test(line) && items.length) items[items.length - 1] += " " + line.trim();
	}
	return items;
}
const normalize = (item: string) => item.trim().toLowerCase().replace(/\s+/g, " ");
export interface CarryFinding { item: string; firstSeen: string | null; ageDays: number | null; snapshots: number; duplicate: boolean }
export function auditCarryForward(current: string, archives: Array<{ path: string; content: string }>, warnDays: number, now = new Date()): CarryFinding[] {
	const first = new Map<string, { day: string; snapshots: number }>();
	for (const file of archives) {
		const day = archiveDate(file.path); if (!day) continue;
		for (const key of new Set(carriedItems(file.content).map(normalize))) {
			const previous = first.get(key);
			first.set(key, { day: previous && previous.day < day ? previous.day : day, snapshots: (previous?.snapshots ?? 0) + 1 });
		}
	}
	const items = carriedItems(current), counts = new Map<string, number>();
	for (const item of items) counts.set(normalize(item), (counts.get(normalize(item)) ?? 0) + 1);
	const findings: CarryFinding[] = [], emitted = new Set<string>();
	for (const item of items) {
		const key = normalize(item); if (emitted.has(key)) continue; emitted.add(key);
		const seen = first.get(key), duplicate = counts.get(key)! > 1;
		const ageDays = seen ? ordinal(now) - Math.floor(Date.parse(`${seen.day}T00:00:00Z`) / DAY) : null;
		if (duplicate || (ageDays !== null && ageDays >= warnDays)) findings.push({ item, firstSeen: seen?.day ?? null, ageDays, snapshots: seen?.snapshots ?? 0, duplicate });
	}
	return findings;
}

export interface KnowledgeFit { kind: "cut" | "withheld" | "tight"; chars: number; lines: number; message: string }

/**
 * What the injection caps will do to this knowledge text, or null when it arrives whole with
 * room to spare. Says so in the units the caps are written in, with the fix.
 *
 * One function because the same rule is read in three places: the injector acts on the caps,
 * `/memory doctor` audits the whole bank, and a write result has to describe the file it just
 * wrote. Measured 2026-11-24: a 12,104-character note lost its content 26 times in 17 days and
 * nothing on the write path ever mentioned it — knowledge notes are written through the ungated
 * `memory_update`/`memory_append`, and the only automated report samples part of the bank.
 */
export function knowledgeFit(rel: string, text: string): KnowledgeFit | null {
	const lines = text.split("\n").length;
	const capped = capFile(text);
	const { skipWhole, share } = withheldShare(text.length, capped.hiddenChars);
	const size = `${rel} is ${text.length.toLocaleString()} characters, ${lines} lines`;
	if (skipWhole) return {
		kind: "withheld", chars: text.length, lines,
		message: `${size} — ${Math.round(share * 100)} % of it is past the ${MAX_INJECTED_FILE_CHARS.toLocaleString()}-character cap, so injection sends its name instead of its content. Split it by kind into separate notes, or trim it under ${MAX_INJECTED_FILE_CHARS.toLocaleString()} characters.`,
	};
	if (capped.cut) return {
		kind: "cut", chars: text.length, lines,
		message: `${size} — injection sends ${capped.text.length.toLocaleString()} of those characters (${capped.cut} beyond the ${MAX_INJECTED_FILE_LINES}-line and ${MAX_INJECTED_FILE_CHARS.toLocaleString()}-character caps). Trim it under both, or split it by kind into separate notes.`,
	};
	const headroom = MAX_INJECTED_FILE_CHARS - text.length;
	if (headroom < 0) return {
		kind: "tight", chars: text.length, lines,
		message: `${size} — ${(-headroom).toLocaleString()} characters over the ${MAX_INJECTED_FILE_CHARS.toLocaleString()}-character injection cap, but a cut under ${MIN_FILE_CUT_CHARS} characters is not worth its own small print, so injection sends it whole for now. Split or trim it before the next addition.`,
	};
	if (headroom < MIN_FILE_CUT_CHARS) return {
		kind: "tight", chars: text.length, lines,
		message: `${size} — ${headroom.toLocaleString()} characters short of the ${MAX_INJECTED_FILE_CHARS.toLocaleString()}-character injection cap, so the next section is likely to be cut or withheld. Split it by kind before adding to it.`,
	};
	return null;
}
