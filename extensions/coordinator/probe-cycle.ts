/**
 * Pure rules for one batched liveness cycle (lane probe-batch, T2).
 *
 * A cycle asks each backend once (tmux: one `list-panes`; rex: one
 * `block ls` per distinct session) and derives a per-child verdict from
 * that single answer. The tri-state is the invariant carrier:
 *
 * - `alive`   — the probe authoritatively listed the id.
 * - `absent`  — the probe authoritatively answered without the id.
 * - `unknown` — the probe could not answer (timeout, CLI failure,
 *               unparseable output). `unknown` never transitions a child:
 *               only `absent` may move a running child to `offline`.
 */

import type { ProbeResult } from "./launcher.js";

export type Probe = "alive" | "absent" | "unknown";

/** One child's probe target: its pane/block id and (rex) the session that anchors the lookup. */
export interface ProbeTarget {
	paneId: string | null | undefined;
	rexSessionId?: string | null;
}

/** Trimmed, non-empty, de-duplicated ids from a target list, in first-seen order. */
export function uniqueProbeIds(targets: Iterable<ProbeTarget>): string[] {
	const seen = new Set<string>();
	for (const t of targets) {
		const id = (t.paneId ?? "").trim();
		if (id) seen.add(id);
	}
	return [...seen];
}

/**
 * Map one batched {@link ProbeResult} onto verdicts for `ids`.
 * An answer-less result (`{ ok: false }` — timeout, CLI failure, hostile
 * output) is `unknown` for every id: the probe failing is not evidence
 * that the pane died. A real answer decides by exact membership.
 */
export function probeMapFromResult(result: ProbeResult, ids: Iterable<string>): Map<string, Probe> {
	const map = new Map<string, Probe>();
	for (const id of ids) {
		map.set(id, result.ok ? (result.ids.has(id) ? "alive" : "absent") : "unknown");
	}
	return map;
}

/**
 * Compatibility adapter for fakes and fallbacks that only answer the old
 * two-valued question: true is `alive`, false is an authoritative `absent`
 * — exactly what the pre-tri-state code concluded from `isPaneAlive`.
 * A fake that wants to produce `unknown` supplies the batched primitive
 * instead of going through this adapter.
 */
export function probeMapFromSingleIdAnswer(
	ids: Iterable<string>,
	answer: (id: string) => boolean,
): Map<string, Probe> {
	const map = new Map<string, Probe>();
	for (const id of ids) {
		map.set(id, answer(id) ? "alive" : "absent");
	}
	return map;
}

/**
 * Group target ids by the rex session their answer comes from:
 * `rexSessionId ?? null`, where the `null` bucket means "the current /
 * coordinator session, probe without `-s`". Ids are trimmed and empties
 * skipped; a group never holds the same id twice. One `block ls` call
 * answers one group — documented limit: window-mode children each own a
 * session, so the worst case stays one call per child.
 */
export function groupProbeTargetsBySession(targets: Iterable<ProbeTarget>): Map<string | null, string[]> {
	const groups = new Map<string | null, string[]>();
	const seenPerGroup = new Map<string | null, Set<string>>();
	for (const t of targets) {
		const id = (t.paneId ?? "").trim();
		if (!id) continue;
		const raw = (t.rexSessionId ?? "").trim();
		const key: string | null = raw ? raw : null;
		let seen = seenPerGroup.get(key);
		if (!seen) {
			seen = new Set<string>();
			seenPerGroup.set(key, seen);
			groups.set(key, []);
		}
		if (seen.has(id)) continue;
		seen.add(id);
		groups.get(key)!.push(id);
	}
	return groups;
}

/**
 * Children-table token rendered after a child's status. ` pane-off` is
 * reserved for an authoritative absence; a failed probe renders ` probe?`
 * so a wedged host never reads as a dead child. A missing entry means the
 * child has no id to probe (or was not part of the cycle): it keeps the
 * historical ` pane-off`, because nothing was ever answered about it.
 */
export function probeToken(probe: Probe | undefined): string {
	if (probe === "alive") return " live";
	if (probe === "unknown") return " probe?";
	return " pane-off";
}
