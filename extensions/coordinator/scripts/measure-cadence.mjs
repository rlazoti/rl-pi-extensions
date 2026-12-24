#!/usr/bin/env node
/**
 * measure-cadence — how far apart do a healthy child's activities actually get?
 *
 * Reads two recorded signals and prints the gap distribution for each, so the
 * stall-tag lane can set `stallAfterMs` from data instead of a guess:
 *
 *  1. the coordinator log (`<project>/.coord/log.jsonl`): lifecycle events,
 *     roughly one per child report/mail — sparse, per-child via the `child` field;
 *  2. the child transcripts (each `project.json` `children[].sessionFile`):
 *     every timestamped Pi session entry — dense, the signal that actually
 *     tracks "doing something right now".
 *
 * Usage:
 *   node extensions/coordinator/scripts/measure-cadence.mjs <path...> [--json]
 *
 * A path may be a `log.jsonl` file, a transcript `.jsonl` file, a coordinator
 * project dir (expanded to its log plus every child transcript that still
 * exists), or a parent dir whose children are project dirs (e.g. ~/.pi/coordinator).
 * Coordinator-owned transcripts are skipped in directory expansion — human idle
 * time is not child work — but an explicitly named transcript is always measured.
 *
 * The derived default follows the rule in docs/cadence-measurement.md: the
 * largest healthy gap observed in the transcript signal, times SAFETY_FACTOR,
 * rounded up to a whole minute. Percentiles use nearest-rank on the sorted
 * gaps (rank = ceil(p/100 × n), 1-based) so every number here is exactly
 * reproducible.
 *
 * Nothing in this file is loaded by the extension; tests feed fixtures. The
 * real ~/.pi data is only read when a human runs this script.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** Multiplier on the largest observed healthy gap before the tag may fire. */
export const SAFETY_FACTOR = 2;
/** The derived default is rounded up to this granularity. */
export const ROUND_TO_MS = 60_000;
/** Log events without a `child` field belong to the coordinator itself. */
export const COORDINATOR_LABEL = '(coordinator)';
/** How many largest gaps each summary carries. */
const TOP_GAP_COUNT = 5;

// ---------------------------------------------------------------------------
// Stats core (pure)
// ---------------------------------------------------------------------------

/** Nearest-rank percentile over an ascending-sorted gap list. 1-based rank. */
function nearestRank(sortedGapMs, p) {
  const n = sortedGapMs.length;
  if (n === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * n));
  return sortedGapMs[rank - 1];
}

/**
 * Consecutive gaps of a timestamp list. Returns `{ gapMs, startMs }` records in
 * chronological order. Non-finite timestamps are dropped, never thrown over.
 */
export function gapsOf(timestampsMs) {
  const sorted = (timestampsMs ?? [])
    .filter((t) => typeof t === 'number' && Number.isFinite(t))
    .sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) {
    gaps.push({ gapMs: sorted[i] - sorted[i - 1], startMs: sorted[i - 1] });
  }
  return gaps;
}

/** Same summary as `summarizeGaps`, over precomputed `{ gapMs, ... }` records. */
export function summarizeGapList(gapRecords) {
  const gaps = (gapRecords ?? []).filter(
    (g) => g && typeof g.gapMs === 'number' && Number.isFinite(g.gapMs),
  );
  const ascending = gaps.map((g) => g.gapMs).sort((a, b) => a - b);
  const top = [...gaps]
    .sort((a, b) => b.gapMs - a.gapMs || a.startMs - b.startMs)
    .slice(0, TOP_GAP_COUNT)
    .map((g) => ({ gapMs: g.gapMs, startMs: g.startMs }));
  return {
    count: gaps.length,
    p50: nearestRank(ascending, 50),
    p90: nearestRank(ascending, 90),
    p99: nearestRank(ascending, 99),
    max: ascending.length > 0 ? ascending[ascending.length - 1] : null,
    topGaps: top,
  };
}

/**
 * The stats core: gaps between consecutive timestamps (ms since epoch),
 * summarised. Empty or single-timestamp input yields count 0 and null
 * percentiles; duplicate timestamps yield zero gaps, not errors.
 */
export function summarizeGaps(timestampsMs) {
  return summarizeGapList(gapsOf(timestampsMs));
}

/**
 * The documented rule: largest observed healthy gap × SAFETY_FACTOR, rounded
 * up to a whole minute. `null` in (no data) yields `null` — no default is
 * invented from nothing.
 */
export function deriveStallDefault(maxGapMs, safetyFactor = SAFETY_FACTOR) {
  if (typeof maxGapMs !== 'number' || !Number.isFinite(maxGapMs) || maxGapMs <= 0) {
    return null;
  }
  return Math.ceil((maxGapMs * safetyFactor) / ROUND_TO_MS) * ROUND_TO_MS;
}

// ---------------------------------------------------------------------------
// Parsers (pure over file text)
// ---------------------------------------------------------------------------

function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function eachJsonObject(text, onObject) {
  let badLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      badLines += 1;
      continue;
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      badLines += 1;
      continue;
    }
    onObject(obj);
  }
  return badLines;
}

/** A coordinator log line: `{ ts, event, actor, child? }`. */
export function isCoordinatorLogLine(obj) {
  return typeof obj.event === 'string';
}

/**
 * Parse a `log.jsonl`. Timestamps group by the event's `child` field; events
 * without one join the coordinator label. Malformed lines are counted, never
 * thrown over.
 */
export function parseCoordinatorLog(text) {
  const byChild = new Map();
  let eventCount = 0;
  const badLines = eachJsonObject(text, (obj) => {
    if (!isCoordinatorLogLine(obj)) return;
    const t = parseTime(obj.ts);
    if (t === null) return;
    eventCount += 1;
    const label = typeof obj.child === 'string' && obj.child !== '' ? obj.child : COORDINATOR_LABEL;
    if (!byChild.has(label)) byChild.set(label, []);
    byChild.get(label).push(t);
  });
  return { byChild, eventCount, badLines };
}

/**
 * Parse a child transcript (Pi session JSONL). Every entry with a parseable
 * `timestamp` is one activity point — a tool call, a tool result, a message,
 * an injected mail — the recorded proof that the session was alive then.
 * A `coord-role` custom entry names the child when present.
 */
export function parseTranscript(text) {
  let timestamps;
  let coordRoleChild = null;
  let entryCount = 0;
  const badLines = eachJsonObject(text, (obj) => {
    const t = parseTime(obj.timestamp);
    if (t === null) return;
    entryCount += 1;
    if (
      obj.type === 'custom' &&
      obj.customType === 'coord-role' &&
      obj.data &&
      typeof obj.data.childName === 'string' &&
      obj.data.childName !== ''
    ) {
      coordRoleChild = obj.data.childName;
    }
    (timestamps ??= []).push(t);
  });
  return { timestamps: timestamps ?? [], coordRoleChild, entryCount, badLines };
}

/** First valid JSON line decides the kind: an `event` field means coordinator log. */
export function classifyJsonl(text) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return isCoordinatorLogLine(obj) ? 'log' : 'transcript';
      }
    } catch {
      continue;
    }
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Path expansion and file reading
// ---------------------------------------------------------------------------

function readProjectChildren(coordDir) {
  /** Maps a resolved sessionFile to the child name; also reports the coordinator's own. */
  const map = new Map();
  let coordinatorSessionFile = null;
  const projectFile = path.join(coordDir, 'project.json');
  try {
    const doc = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
    const children = doc.children ?? {};
    const list = Array.isArray(children) ? children : Object.values(children);
    for (const child of list) {
      if (child && typeof child.sessionFile === 'string' && child.sessionFile !== '') {
        map.set(path.resolve(child.sessionFile), String(child.name ?? child.sessionFile));
      }
    }
    if (doc.coordinator && typeof doc.coordinator.sessionFile === 'string') {
      coordinatorSessionFile = path.resolve(doc.coordinator.sessionFile);
    }
  } catch {
    // A missing or broken project.json only costs attribution niceness.
  }
  return { sessionFileToChild: map, coordinatorSessionFile };
}

function isProjectDir(dir) {
  return fs.existsSync(path.join(dir, '.coord', 'project.json'));
}

/**
 * Expand CLI inputs into a work list. Directories become their `.coord` log
 * plus every existing child transcript; a directory without `.coord` contributes
 * its child directories that have one. Files are handed over unclassified;
 * content decides. Returns `{ files, sessionFileToChild, coordinatorSessionFiles, problems }`.
 */
export function expandInputs(inputs) {
  const files = [];
  const sessionFileToChild = new Map();
  const coordinatorSessionFiles = new Set();
  const problems = [];

  const addProject = (dir) => {
    const coordDir = path.join(dir, '.coord');
    const log = path.join(coordDir, 'log.jsonl');
    if (fs.existsSync(log)) files.push(log);
    const { sessionFileToChild: map, coordinatorSessionFile } = readProjectChildren(coordDir);
    for (const [file, name] of map) {
      sessionFileToChild.set(file, name);
      if (fs.existsSync(file)) files.push(file);
    }
    if (coordinatorSessionFile) coordinatorSessionFiles.add(coordinatorSessionFile);
  };

  for (const input of inputs) {
    let stat = null;
    try {
      stat = fs.statSync(input);
    } catch {
      problems.push(`unreadable path: ${input}`);
      continue;
    }
    if (!stat.isDirectory()) {
      files.push(path.resolve(input));
      continue;
    }
    const dir = path.resolve(input);
    if (isProjectDir(dir)) {
      addProject(dir);
      continue;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      problems.push(`unreadable directory: ${dir}`);
      continue;
    }
    let found = 0;
    for (const entry of entries) {
      if (entry.isDirectory() && isProjectDir(path.join(dir, entry.name))) {
        addProject(path.join(dir, entry.name));
        found += 1;
      }
    }
    if (found === 0) problems.push(`no coordinator projects under: ${dir}`);
  }

  return { files, sessionFileToChild, coordinatorSessionFiles, problems };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function iso(ms) {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function summarizeGroup(timestamps, label, signal) {
  const gaps = gapsOf(timestamps);
  const summary = summarizeGapList(gaps);
  const finite = timestamps.filter((t) => Number.isFinite(t));
  return {
    signal,
    label,
    ...summary,
    firstTs: finite.length > 0 ? Math.min(...finite) : null,
    lastTs: finite.length > 0 ? Math.max(...finite) : null,
    gaps,
  };
}

/**
 * Read every input and produce the full report:
 * `{ files, groups, aggregate, derived, problems }`. `groups` carry their raw
 * `gaps` for aggregation; `--json` output strips them and keeps summaries with
 * ISO top-gap positions.
 */
export function buildReport(inputs) {
  const { files, sessionFileToChild, coordinatorSessionFiles, problems } = expandInputs(inputs);
  const fileReports = [];
  const logGroups = new Map();
  const transcriptGroups = new Map();

  for (const file of files) {
    let text = null;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      problems.push(`unreadable file: ${file} (${err.code ?? err.message})`);
      continue;
    }
    const kind = classifyJsonl(text);
    if (kind === 'log') {
      const parsed = parseCoordinatorLog(text);
      for (const [child, timestamps] of parsed.byChild) {
        if (!logGroups.has(child)) logGroups.set(child, []);
        logGroups.get(child).push(...timestamps);
      }
      fileReports.push({
        file,
        kind,
        measured: parsed.eventCount,
        badLines: parsed.badLines,
        groups: [...parsed.byChild.keys()],
      });
      continue;
    }
    if (kind === 'transcript') {
      // Directory expansion never adds the coordinator's own transcript; one
      // reaching this point was named explicitly, which is a request to measure.
      const parsed = parseTranscript(text);
      const label =
        parsed.coordRoleChild ??
        sessionFileToChild.get(path.resolve(file)) ??
        path.basename(file, '.jsonl');
      if (!transcriptGroups.has(label)) transcriptGroups.set(label, []);
      transcriptGroups.get(label).push(...parsed.timestamps);
      fileReports.push({
        file,
        kind,
        measured: parsed.entryCount,
        badLines: parsed.badLines,
        groups: [label],
      });
      continue;
    }
    fileReports.push({ file, kind, measured: 0, badLines: 0, groups: [] });
    problems.push(`no timestamped log or transcript lines in: ${file}`);
  }

  const groups = [];
  for (const [label, ts] of [...logGroups].sort((a, b) => a[0].localeCompare(b[0]))) {
    groups.push(summarizeGroup(ts, label, 'log'));
  }
  for (const [label, ts] of [...transcriptGroups].sort((a, b) => a[0].localeCompare(b[0]))) {
    groups.push(summarizeGroup(ts, label, 'transcript'));
  }

  const aggregate = [];
  for (const signal of ['log', 'transcript']) {
    const all = [];
    for (const g of groups) if (g.signal === signal) all.push(...g.gaps.map((x) => ({ ...x, label: g.label })));
    const summary = summarizeGapList(all);
    aggregate.push({
      signal,
      ...summary,
      topGaps: summary.topGaps.map((t) => ({ ...t, label: allLabel(all, t) })),
    });
  }

  const transcriptMax = aggregate.find((a) => a.signal === 'transcript')?.max ?? null;
  const logMax = aggregate.find((a) => a.signal === 'log')?.max ?? null;
  const derived = {
    signal: 'transcript',
    rationale:
      'largest transcript gap × safety factor, rounded up to a whole minute; ' +
      'the transcript signal tracks live work, the log signal only marks lifecycle boundaries',
    maxGapMs: transcriptMax,
    safetyFactor: SAFETY_FACTOR,
    stallAfterMs: deriveStallDefault(transcriptMax),
    logSignalMaxGapMs: logMax,
    logSignalWouldGiveMs: deriveStallDefault(logMax),
  };

  return { files: fileReports, groups, aggregate, derived, problems };
}

function allLabel(all, gap) {
  const hit = all.find((g) => g.gapMs === gap.gapMs && g.startMs === gap.startMs);
  return hit?.label;
}

// ---------------------------------------------------------------------------
// Text output
// ---------------------------------------------------------------------------

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) {
    const totalSeconds = Math.round(ms / 1000);
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return s === 0 ? `${m}m` : `${m}m${String(s).padStart(2, '0')}s`;
  }
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

function pad(text, width) {
  return String(text).padEnd(width);
}

function tableRow(label, s) {
  return [
    pad(label, 26),
    pad(s.count, 6),
    pad(fmtDuration(s.p50), 9),
    pad(fmtDuration(s.p90), 9),
    pad(fmtDuration(s.p99), 9),
    fmtDuration(s.max),
  ].join('');
}

const TABLE_HEADER = [pad('label', 26), pad('gaps', 6), pad('p50', 9), pad('p90', 9), pad('p99', 9), 'max'].join('');

export function formatText(report) {
  const lines = [];
  lines.push(`files read: ${report.files.length}`);
  for (const f of report.files) {
    lines.push(`  ${f.kind === 'unknown' ? '?' : f.kind.padEnd(10)} ${f.file}  (${f.measured} measured, ${f.badLines} bad)`);
  }
  for (const problem of report.problems) lines.push(`  problem: ${problem}`);

  for (const signal of ['log', 'transcript']) {
    lines.push('');
    lines.push(`Signal: ${signal}`);
    lines.push(TABLE_HEADER);
    const rows = report.groups.filter((g) => g.signal === signal);
    if (rows.length === 0) lines.push('  (no data)');
    for (const g of rows) lines.push(tableRow(g.label, g));
    const agg = report.aggregate.find((a) => a.signal === signal);
    if (agg) lines.push(tableRow('— aggregate —', agg));
    if (agg && agg.topGaps.length > 0) {
      lines.push('  top gaps:');
      for (const t of agg.topGaps) {
        lines.push(`    ${fmtDuration(t.gapMs)} starting ${iso(t.startMs)}${t.label ? ` in ${t.label}` : ''}`);
      }
    }
  }

  lines.push('');
  lines.push(
    `Rule: largest healthy transcript gap × ${SAFETY_FACTOR}, rounded up to a whole minute ` +
      `(nearest-rank percentiles: rank = ceil(p/100 × n)).`,
  );
  const d = report.derived;
  if (d.stallAfterMs === null) {
    lines.push('Derived default: no transcript data — no default derived.');
  } else {
    lines.push(
      `Candidate (transcript, tracks live work): max ${fmtDuration(d.maxGapMs)} × ${d.safetyFactor} = ` +
        `${d.maxGapMs * d.safetyFactor} ms → stallAfterMs = ${d.stallAfterMs} (${fmtDuration(d.stallAfterMs)})`,
    );
    if (d.logSignalWouldGiveMs !== null) {
      lines.push(
        `Rejected (log signal, lifecycle boundaries only): max ${fmtDuration(d.logSignalMaxGapMs)} × ` +
          `${d.safetyFactor} → ${d.logSignalWouldGiveMs} (${fmtDuration(d.logSignalWouldGiveMs)})`,
      );
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** The report shape `--json` prints: groups without raw gaps, top gaps as ISO. */
export function jsonReport(report) {
  return {
    files: report.files,
    problems: report.problems,
    groups: report.groups.map((g) => ({
      signal: g.signal,
      label: g.label,
      count: g.count,
      p50: g.p50,
      p90: g.p90,
      p99: g.p99,
      max: g.max,
      firstTs: iso(g.firstTs),
      lastTs: iso(g.lastTs),
      topGaps: g.topGaps.map((t) => ({ gapMs: t.gapMs, startTs: iso(t.startMs) })),
    })),
    aggregate: report.aggregate.map((a) => ({
      signal: a.signal,
      count: a.count,
      p50: a.p50,
      p90: a.p90,
      p99: a.p99,
      max: a.max,
      topGaps: a.topGaps.map((t) => ({ gapMs: t.gapMs, startTs: iso(t.startMs), label: t.label })),
    })),
    derived: report.derived,
  };
}

export function main(argv) {
  const args = argv.filter((a) => a !== '--json');
  const asJson = argv.includes('--json');
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      'usage: node extensions/coordinator/scripts/measure-cadence.mjs <log.jsonl|transcript.jsonl|project dir>... [--json]\n',
    );
    return args.length === 0 ? 1 : 0;
  }
  const report = buildReport(args);
  if (report.groups.length === 0) {
    process.stderr.write('no timestamped data found in the given paths\n');
    for (const p of report.problems) process.stderr.write(`  ${p}\n`);
    return 1;
  }
  process.stdout.write(asJson ? `${JSON.stringify(jsonReport(report), null, 2)}\n` : `${formatText(report)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
