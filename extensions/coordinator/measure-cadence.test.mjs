/**
 * Tests for the cadence measurement script that set the stall-tag threshold
 * (`scripts/measure-cadence.mjs`). Everything runs against inline strings or
 * temp-dir fixtures — no test reads ~/.pi, per the handoff's isolation rule.
 *
 * The load-bearing pins:
 *  - the percentile rule (`nearest-rank` with a ceil rank): the n=9 table goes
 *    red if ceil becomes floor or round — that choice is what makes every
 *    percentile in the doc exactly reproducible;
 *  - the derived default (`max × 2, rounded UP to a minute`): the exact real
 *    dataset numbers (419744 → 840000) are pinned as data, so a changed rule
 *    or changed doc is caught, and floor instead of ceil goes red;
 *  - the signal choice: the default comes from the transcript signal, the log
 *    number only appears as the rejected alternative;
 *  - malformed-line tolerance: without the try/catch the bad-line tests throw.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildReport,
  classifyJsonl,
  deriveStallDefault,
  expandInputs,
  formatText,
  gapsOf,
  jsonReport,
  main,
  parseCoordinatorLog,
  parseTranscript,
  summarizeGapList,
  summarizeGaps,
} from './scripts/measure-cadence.mjs';

/** The measured dataset's real maximum healthy transcript gap and the derived default it produced. */
const MEASURED_MAX_GAP_MS = 419_744;
const DERIVED_DEFAULT_MS = 840_000;

const isoAt = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Stats core: hand-computed tables
// ---------------------------------------------------------------------------

test('summarizeGaps returns hand-computed percentiles (nearest-rank)', () => {
  // Timestamps 0,10,30,60,100 → gaps 10,20,30,40 (sorted).
  // p50 rank ceil(0.5×4)=2 → 20. p90 rank ceil(0.9×4)=4 → 40. p99 rank 4 → 40.
  const s = summarizeGaps([0, 10, 30, 60, 100]);
  assert.deepEqual(
    { count: s.count, p50: s.p50, p90: s.p90, p99: s.p99, max: s.max },
    { count: 4, p50: 20, p90: 40, p99: 40, max: 40 },
  );
  assert.deepEqual(s.topGaps.map((g) => g.gapMs), [40, 30, 20, 10]);
  assert.deepEqual(s.topGaps[0], { gapMs: 40, startMs: 60 });
});

test('nearest-rank rounds the rank UP: n=9 p50 picks index 5, p90 index 9', () => {
  // Gaps 1..9 (n=9). p50 rank ceil(4.5)=5 → 5. p90 rank ceil(8.1)=9 → 9.
  // A floor or round rank would pick 8 — this is the mutation-visible row.
  const timestamps = [0, 1, 3, 6, 10, 15, 21, 28, 36, 45];
  const s = summarizeGaps(timestamps);
  assert.equal(s.count, 9);
  assert.equal(s.p50, 5);
  assert.equal(s.p90, 9);
  assert.equal(s.p99, 9);
  assert.equal(s.max, 9);
});

test('topGaps caps at five, descending, ties broken by earliest start', () => {
  const timestamps = [0, 10, 20, 40, 80, 160, 320, 640]; // gaps 10,10,20,40,80,160,320
  const s = summarizeGaps(timestamps);
  assert.deepEqual(s.topGaps.map((g) => g.gapMs), [320, 160, 80, 40, 20]);
  const tied = summarizeGaps([0, 10, 20]); // gaps 10@0 and 10@10
  assert.deepEqual(tied.topGaps, [
    { gapMs: 10, startMs: 0 },
    { gapMs: 10, startMs: 10 },
  ]);
});

test('empty and single-timestamp inputs summarize to nothing, not errors', () => {
  for (const input of [[], [42]]) {
    const s = summarizeGaps(input);
    assert.equal(s.count, 0);
    assert.equal(s.p50, null);
    assert.equal(s.p90, null);
    assert.equal(s.p99, null);
    assert.equal(s.max, null);
    assert.deepEqual(s.topGaps, []);
  }
});

test('unsorted input yields the same summary as sorted input', () => {
  const sorted = summarizeGaps([0, 10, 30, 60, 100]);
  const shuffled = summarizeGaps([60, 0, 100, 10, 30]);
  assert.deepEqual(shuffled, sorted);
});

test('duplicate timestamps produce zero gaps, never negative ones', () => {
  const s = summarizeGaps([5, 5, 5]);
  assert.deepEqual(gapsOf([5, 5, 5]), [
    { gapMs: 0, startMs: 5 },
    { gapMs: 0, startMs: 5 },
  ]);
  assert.equal(s.count, 2);
  assert.equal(s.p50, 0);
  assert.equal(s.max, 0);
});

test('non-numeric and non-finite timestamps are dropped, never thrown over', () => {
  const s = summarizeGaps([0, Number.NaN, 10, '5', undefined, Number.POSITIVE_INFINITY]);
  assert.equal(s.count, 1);
  assert.equal(s.max, 10);
});

test('summarizeGapList applies the same percentile rule to precomputed gaps', () => {
  const s = summarizeGapList([
    { gapMs: 20, startMs: 10 },
    { gapMs: 10, startMs: 0 },
    { gapMs: 40, startMs: 60 },
    { gapMs: 30, startMs: 30 },
  ]);
  assert.deepEqual(
    { count: s.count, p50: s.p50, p90: s.p90, p99: s.p99, max: s.max },
    { count: 4, p50: 20, p90: 40, p99: 40, max: 40 },
  );
});

// ---------------------------------------------------------------------------
// The derived default rule, pinned as data
// ---------------------------------------------------------------------------

test('the doc’s derived default reproduces from its measured max gap', () => {
  // 419744 (confirm-core's largest healthy transcript gap) × 2 = 839488,
  // rounded UP to a whole minute = 840000 (14 min) — the doc's bolded number.
  assert.equal(deriveStallDefault(MEASURED_MAX_GAP_MS), DERIVED_DEFAULT_MS);
});

test('deriveStallDefault rounds up, keeps exact minutes, and refuses no data', () => {
  assert.equal(deriveStallDefault(30_000), 60_000); // 60s → 1m
  assert.equal(deriveStallDefault(60_000), 120_000); // exactly 2m stays exact
  assert.equal(deriveStallDefault(60_001), 180_000); // one ms over → next minute
  assert.equal(deriveStallDefault(0), null);
  assert.equal(deriveStallDefault(null), null);
  assert.equal(deriveStallDefault(-5), null);
});

// ---------------------------------------------------------------------------
// Parsers over file text
// ---------------------------------------------------------------------------

const LOG_TEXT = [
  JSON.stringify({ ts: '2026-12-24T10:00:00.000Z', event: 'coordinator_init', actor: 'user' }),
  JSON.stringify({ ts: '2026-12-24T10:01:00.000Z', event: 'child_approved', actor: 'user', child: 'kid' }),
  'not json at all {{{',
  JSON.stringify([1, 2, 3]),
  JSON.stringify({ ts: 'no-such-date', event: 'child_report', actor: 'child', child: 'kid' }),
  JSON.stringify({ event: 'child_report', actor: 'child', child: 'kid' }),
  JSON.stringify({ ts: '2026-12-24T10:11:00.000Z', event: 'child_report', actor: 'child', child: 'kid' }),
].join('\n');

test('parseCoordinatorLog groups by child; coordinator events get their own label', () => {
  const r = parseCoordinatorLog(LOG_TEXT);
  assert.deepEqual([...r.byChild.keys()], ['(coordinator)', 'kid']);
  assert.equal(r.byChild.get('kid').length, 2);
  assert.equal(r.byChild.get('(coordinator)').length, 1);
  assert.equal(r.eventCount, 3);
});

test('parseCoordinatorLog skips malformed and timestamp-less lines without throwing', () => {
  const r = parseCoordinatorLog(LOG_TEXT + '\n""\n5\nnull\n{"ts":1}');
  assert.equal(r.eventCount, 3); // garbage, array, bad ts, missing ts, bare number — none counted
  assert.ok(r.badLines >= 4, `expected bad lines counted, got ${r.badLines}`);
});

test('parseTranscript counts every timestamped entry and reads the coord-role name', () => {
  const text = [
    JSON.stringify({ type: 'session', timestamp: '2026-12-24T10:00:00.000Z', cwd: '/w' }),
    JSON.stringify({ type: 'model_change', timestamp: '2026-12-24T10:00:02.000Z' }),
    JSON.stringify({
      type: 'custom',
      customType: 'coord-role',
      data: { role: 'child', childName: 'named-kid', projectName: 'proj' },
      timestamp: '2026-12-24T10:00:03.000Z',
    }),
    JSON.stringify({ type: 'message', timestamp: '2026-12-24T10:07:22.744Z', message: { role: 'assistant' } }),
    '{"broken\n',
    JSON.stringify({ type: 'no_timestamp_here' }),
  ].join('\n');
  const r = parseTranscript(text);
  assert.equal(r.entryCount, 4);
  assert.equal(r.coordRoleChild, 'named-kid');
  assert.equal(r.badLines, 1);
  assert.equal(r.timestamps.length, 4);
  assert.equal(Math.max(...r.timestamps) - Math.min(...r.timestamps), 442_744);
});

test('classifyJsonl tells a coordinator log from a transcript by shape, garbage is unknown', () => {
  assert.equal(classifyJsonl(LOG_TEXT), 'log');
  assert.equal(classifyJsonl(JSON.stringify({ type: 'session', timestamp: 'x' })), 'transcript');
  assert.equal(classifyJsonl('}}} not json'), 'unknown');
  assert.equal(classifyJsonl(''), 'unknown');
});

// ---------------------------------------------------------------------------
// buildReport over temp fixtures
// ---------------------------------------------------------------------------

function makeTempProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);

/**
 * A project fixture whose transcript has max gap exactly MEASURED_MAX_GAP_MS,
 * so the rule must reproduce the doc's DERIVED_DEFAULT_MS from fixture data.
 */
function writeProjectFixture(root, { coordRole = false } = {}) {
  const coordDir = path.join(root, '.coord');
  fs.mkdirSync(coordDir, { recursive: true });
  const transcript = path.join(root, 'kid-session.jsonl');

  const entries = [
    { type: 'session', timestamp: isoAt(T0) },
    { type: 'message', timestamp: isoAt(T0 + 5_000) },
    { type: 'message', timestamp: isoAt(T0 + 5_000 + MEASURED_MAX_GAP_MS) },
    { type: 'message', timestamp: isoAt(T0 + 5_000 + MEASURED_MAX_GAP_MS + 1_200) },
  ];
  if (coordRole) {
    entries.splice(1, 0, {
      type: 'custom',
      customType: 'coord-role',
      data: { role: 'child', childName: 'named-kid', projectName: 'fixture' },
      timestamp: isoAt(T0 + 2_000),
    });
  }
  fs.writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');

  fs.writeFileSync(
    path.join(coordDir, 'project.json'),
    JSON.stringify({
      version: 1,
      projectName: 'fixture',
      coordinator: { sessionFile: path.join(root, 'missing-coordinator-session.jsonl') },
      children: { kid: { name: 'kid', sessionFile: transcript } },
    }),
  );
  fs.writeFileSync(
    path.join(coordDir, 'log.jsonl'),
    [
      { ts: isoAt(T0), event: 'coordinator_init', actor: 'user' },
      { ts: isoAt(T0 + 60_000), event: 'child_approved', actor: 'user', child: 'kid' },
      { ts: isoAt(T0 + 660_000), event: 'child_report', actor: 'child', child: 'kid' },
      { ts: isoAt(T0 + 661_000), event: 'child_report', actor: 'child', child: 'kid' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n',
  );
  return { coordDir, transcript };
}

test('a project dir expands to its log plus child transcript and derives the doc default', (t) => {
  const root = makeTempProject(t);
  writeProjectFixture(root);
  const report = buildReport([root]);

  const transcriptGroup = report.groups.find((g) => g.signal === 'transcript');
  assert.ok(transcriptGroup, 'expected a transcript group');
  assert.equal(transcriptGroup.label, 'kid'); // attributed through project.json's sessionFile map
  assert.equal(transcriptGroup.max, MEASURED_MAX_GAP_MS);

  const logKid = report.groups.find((g) => g.signal === 'log' && g.label === 'kid');
  assert.equal(logKid.max, 600_000); // child_report minus child_approved

  assert.equal(report.derived.signal, 'transcript');
  assert.equal(report.derived.maxGapMs, MEASURED_MAX_GAP_MS);
  assert.equal(report.derived.safetyFactor, 2);
  assert.equal(report.derived.stallAfterMs, DERIVED_DEFAULT_MS);
  // The log signal is measured too, but only as the rejected alternative.
  assert.equal(report.derived.logSignalWouldGiveMs, 1_200_000);
});

test('a coord-role entry names the transcript even when passed with no project context', (t) => {
  const root = makeTempProject(t);
  const { transcript } = writeProjectFixture(root, { coordRole: true });
  const report = buildReport([transcript]); // just the file — the map cannot help
  const group = report.groups.find((g) => g.signal === 'transcript');
  assert.equal(group.label, 'named-kid');
});

test('an unattributed transcript falls back to its file basename', (t) => {
  const root = makeTempProject(t);
  const orphan = path.join(root, 'stranger.jsonl');
  fs.writeFileSync(
    orphan,
    [
      { type: 'session', timestamp: isoAt(T0) },
      { type: 'message', timestamp: isoAt(T0 + 45_000) },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n'),
  );
  const report = buildReport([orphan]);
  const group = report.groups.find((g) => g.signal === 'transcript');
  assert.equal(group.label, 'stranger');
  assert.equal(group.max, 45_000);
});

test('aggregate pools gaps across groups and labels its top gaps', (t) => {
  const root = makeTempProject(t);
  writeProjectFixture(root);
  const report = buildReport([root]);
  const agg = report.aggregate.find((a) => a.signal === 'transcript');
  assert.equal(agg.count, 3); // 3 transcript gaps, all from kid
  assert.equal(agg.max, MEASURED_MAX_GAP_MS);
  assert.equal(agg.topGaps[0].label, 'kid');
});

test('unreadable paths are reported as problems, not thrown', () => {
  const report = buildReport([path.join(os.tmpdir(), 'definitely-not-here-419744')]);
  assert.equal(report.groups.length, 0);
  assert.ok(report.problems.some((p) => p.startsWith('unreadable path:')));
});

test('expandInputs walks a parent directory of project dirs one level', (t) => {
  const root = makeTempProject(t);
  const proj = path.join(root, 'proj-a');
  fs.mkdirSync(proj, { recursive: true });
  writeProjectFixture(proj);
  fs.writeFileSync(path.join(root, 'not-a-project.txt'), 'hello');
  const { files, sessionFileToChild, problems } = expandInputs([root]);
  assert.equal(problems.length, 0);
  assert.ok(files.some((f) => f.endsWith('log.jsonl')));
  assert.equal(sessionFileToChild.size, 1);
});

test('formatText names the groups and prints the derived line with the doc number', (t) => {
  const root = makeTempProject(t);
  writeProjectFixture(root);
  const text = formatText(buildReport([root]));
  assert.match(text, /Signal: log/);
  assert.match(text, /Signal: transcript/);
  assert.match(text, /stallAfterMs = 840000 \(14m\)/);
  assert.match(text, /Rejected \(log signal/);
  assert.match(text, /kid/);
});

test('jsonReport keeps summaries with ISO positions and drops raw gap lists', (t) => {
  const root = makeTempProject(t);
  writeProjectFixture(root);
  const json = jsonReport(buildReport([root]));
  for (const g of json.groups) {
    assert.ok(!('gaps' in g));
    for (const top of g.topGaps) assert.match(top.startTs, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.equal(json.derived.stallAfterMs, DERIVED_DEFAULT_MS);
});

test('main prints usage and exits 1 with no paths', (t) => {
  const written = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stdout.write = original;
  });
  assert.equal(main([]), 1);
  assert.match(written.join(''), /usage: node extensions\/coordinator\/scripts\/measure-cadence\.mjs/);
});

test('main --json on a fixture project parses and carries the derived default', (t) => {
  const root = makeTempProject(t);
  writeProjectFixture(root);
  const written = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stdout.write = original;
  });
  assert.equal(main([root, '--json']), 0);
  const parsed = JSON.parse(written.join(''));
  assert.equal(parsed.derived.stallAfterMs, DERIVED_DEFAULT_MS);
  assert.ok(parsed.groups.some((g) => g.signal === 'transcript' && g.label === 'kid'));
});
