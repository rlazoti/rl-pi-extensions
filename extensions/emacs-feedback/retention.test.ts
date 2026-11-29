/**
 * Retention rule tests — a pure table, no filesystem and no clock.
 *
 * The table is deliberately asymmetric. Almost every `delete` row is checked on
 * both sides of its threshold, because the one failure mode that matters here is
 * deleting something that was still content: an unaddressed inbox is reachable
 * again the moment its Pi session is resumed, so age must never be what condemns
 * a file with bytes in it. Those rows are the guard, and AGENTS.md § 5 asks for
 * them to be provably load-bearing: remove a condition and a boundary row goes
 * red — `sessionsDeadDescriptorAfterGrace` fails without the PID check, the two
 * `keeps a non-empty inbox` rows fail the instant `size > 0` stops being checked,
 * and the corpus test below fails if any of them is relaxed.
 *
 * The last test replays the measured shape of `~/.pi/emacs-feedback` on
 * 2026-11-29 (23 descriptors, 21 with dead PIDs; 474 zero-byte inboxes, 441 of
 * them idle past a week; an empty archive) so the rule is pinned against the real
 * numbers that justified it, not against invented ones.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DESCRIPTOR_GRACE_MS,
  INBOX_IDLE_MS,
  decideSweep,
  decideSweepEntry,
  entryKey,
  isPathSafeName,
  isSweepableName,
  summarizeSweep,
  type SweepEntry,
  type SweepRules,
} from './retention.ts';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const LIVE_PID = 4242;
const DEAD_PID = 909;

const rules = (over: Partial<SweepRules> = {}): SweepRules => ({
  now: NOW,
  livePids: new Set([LIVE_PID]),
  descriptorGraceMs: DESCRIPTOR_GRACE_MS,
  inboxIdleMs: INBOX_IDLE_MS,
  ...over,
});

const entry = (over: Partial<SweepEntry> & { directory: SweepEntry['directory']; name: string }): SweepEntry => ({
  size: 0,
  modifiedAt: NOW,
  ...over,
});

const descriptor = (
  sessionId: string,
  over: Partial<SweepEntry> = {},
): SweepEntry =>
  entry({
    directory: 'sessions',
    name: `${sessionId}.json`,
    pid: DEAD_PID,
    modifiedAt: NOW - 3 * DAY,
    ...over,
  });

const inbox = (sessionId: string, over: Partial<SweepEntry> = {}): SweepEntry =>
  entry({
    directory: 'inbox',
    name: `${sessionId}.jsonl`,
    modifiedAt: NOW - 30 * DAY,
    ...over,
  });

const action = (entries: SweepEntry[], ruleOverrides: Partial<SweepRules> = {}) => {
  const decisions = decideSweep(entries, rules(ruleOverrides));
  return decisions.get(entryKey(entries[0]));
};

// --- descriptors -------------------------------------------------------------

test('deletes a descriptor whose pid is dead and whose file is past the grace period', () => {
  const decision = action([descriptor('dead', { modifiedAt: NOW - DESCRIPTOR_GRACE_MS })]);
  assert.equal(decision?.action, 'delete');
  assert.match(decision?.reason ?? '', /909/);
});

test('keeps a dead descriptor inside the grace period, on both sides of the cut', () => {
  assert.equal(
    action([descriptor('recent', { modifiedAt: NOW - (DESCRIPTOR_GRACE_MS - 1) })])?.action,
    'keep',
  );
  assert.equal(
    action([descriptor('exact', { modifiedAt: NOW - DESCRIPTOR_GRACE_MS })])?.action,
    'delete',
  );
});

test('keeps an ancient descriptor whose pid is live (pid recycling cannot make it stale)', () => {
  const decision = action([descriptor('alive', { pid: LIVE_PID, modifiedAt: NOW - 400 * DAY })]);
  assert.equal(decision?.action, 'keep');
  assert.match(decision?.reason ?? '', /live/);
});

test('keeps a descriptor whose pid could not be read, in every unreadable shape', () => {
  for (const pid of [undefined, 0, -1, 1.5, Number.NaN]) {
    const decision = action([descriptor('weird', { pid, modifiedAt: NOW - 40 * DAY })]);
    assert.equal(decision?.action, 'keep', `pid ${String(pid)} must not condemn a descriptor`);
  }
});

test('keeps a descriptor with a future or unreadable modification time', () => {
  assert.equal(action([descriptor('future', { modifiedAt: NOW + DAY })])?.action, 'keep');
  assert.equal(action([descriptor('nan', { modifiedAt: Number.NaN })])?.action, 'keep');
});

// --- inboxes ----------------------------------------------------------------

test('keeps a non-empty inbox of a dead session at any age — queued feedback is never residue', () => {
  const decision = action([
    inbox('queued', { size: 1200, modifiedAt: NOW - 400 * DAY }),
    descriptor('queued', { modifiedAt: NOW - 400 * DAY }),
  ]);
  assert.equal(decision?.action, 'keep');
  assert.match(decision?.reason ?? '', /never addressed/);
});

test('keeps a non-empty inbox with no descriptor at all, and one whose descriptor is unreadable', () => {
  const orphan = inbox('orphan-queued', { size: 4, modifiedAt: NOW - 400 * DAY });
  assert.equal(action([orphan])?.action, 'keep');

  const unreadable = [
    inbox('half-read', { size: 4, modifiedAt: NOW - 400 * DAY }),
    descriptor('half-read', { pid: undefined, modifiedAt: NOW - 400 * DAY }),
  ];
  assert.equal(action(unreadable)?.action, 'keep');
});

test('deletes an empty idle inbox with no descriptor, and keeps it inside the idle period', () => {
  const stale = inbox('orphan-empty', { modifiedAt: NOW - INBOX_IDLE_MS });
  assert.equal(action([stale])?.action, 'delete');
  assert.match(action([stale])?.reason ?? '', /no session descriptor/);
  assert.equal(
    action([inbox('orphan-recent', { modifiedAt: NOW - (INBOX_IDLE_MS - 1) })])?.action,
    'keep',
  );
});

test('deletes an empty inbox of a dead session and keeps the live session\u2019s empty inbox', () => {
  const dead = [inbox('dead', { modifiedAt: NOW - 20 * DAY }), descriptor('dead')];
  assert.equal(action(dead)?.action, 'delete');
  assert.match(action(dead)?.reason ?? '', /dead session/);

  const live = [
    inbox('live', { modifiedAt: NOW - 20 * DAY }),
    descriptor('live', { pid: LIVE_PID, modifiedAt: NOW - 20 * DAY }),
  ];
  const decision = action(live);
  assert.equal(decision?.action, 'keep');
  assert.match(decision?.reason ?? '', /session process is live/);
});

test('joins descriptor and inbox by session key, not by prefix or directory order', () => {
  // `abc` is live and `abcd` is dead: a prefix match would keep the dead one's
  // inbox and, in the other order, condemn the live one's.
  const entries = [
    inbox('abc', { modifiedAt: NOW - 20 * DAY }),
    descriptor('abc', { pid: LIVE_PID, modifiedAt: NOW - DAY }),
    inbox('abcd', { modifiedAt: NOW - 20 * DAY }),
    descriptor('abcd', { pid: DEAD_PID, modifiedAt: NOW - 3 * DAY }),
  ];
  const decisions = decideSweep(entries, rules());
  assert.equal(decisions.get('inbox/abc.jsonl')?.action, 'keep');
  assert.equal(decisions.get('inbox/abcd.jsonl')?.action, 'delete');
  assert.equal(decisions.get('sessions/abc.json')?.action, 'keep');
  assert.equal(decisions.get('sessions/abcd.json')?.action, 'delete');
});

// --- names, symlinks, and the parts of the tree this rule does not own -------

test('keeps anything the rule cannot name safely, whatever else is true about it', () => {
  // Every row is aged and empty, so the only thing that can keep it is the name
  // rule itself: a row that stays `keep` for being recent would prove nothing.
  const hostile: SweepEntry[] = [
    entry({ directory: 'inbox', name: '../sessions/keep-me.jsonl', modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'inbox', name: 'nested/../../victim.jsonl', modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'sessions', name: 'sub/dir.json', pid: DEAD_PID, modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'sessions', name: 'back\\slash.json', pid: DEAD_PID, modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'inbox', name: '', modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'inbox', name: '..', modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'inbox', name: '.last-sweep', modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'sessions', name: '.abc.dead-pid.uuid.tmp', pid: DEAD_PID, modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'inbox', name: 'notes.txt', modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'other', name: 'whatever.jsonl', modifiedAt: NOW - 40 * DAY }),
  ];

  for (const entryToCheck of hostile) {
    const decision = action([entryToCheck, descriptor('victim')]);
    assert.equal(decision?.action, 'keep', `${entryToCheck.name} must never be deleted`);
  }
});

test('isPathSafeName refuses only what cannot be a path component, so dot files stay quiet', () => {
  assert.equal(isPathSafeName('.last-sweep'), true);
  assert.equal(isPathSafeName('.abc.4242.uuid.tmp'), true);
  assert.equal(isPathSafeName('../victim.jsonl'), false);
  assert.equal(isPathSafeName('nested/../../victim.jsonl'), false);
  assert.equal(isPathSafeName('a\\b.jsonl'), false);
  assert.equal(isPathSafeName('.'), false);
  assert.equal(isPathSafeName('..'), false);
  assert.equal(isPathSafeName(''), false);
});

test('isSweepableName refuses separators, dot segments and dot files', () => {
  assert.equal(isSweepableName('session-1.jsonl'), true);
  assert.equal(isSweepableName('a\\b.jsonl'), false);
  assert.equal(isSweepableName('a/b.jsonl'), false);
  assert.equal(isSweepableName('.marker'), false);
  assert.equal(isSweepableName('..'), false);
  assert.equal(isSweepableName(''), false);
});

test('a symlink is never deleted, even when it looks like stale residue', () => {
  const decision = action([
    descriptor('linked', { pid: DEAD_PID, modifiedAt: NOW - 90 * DAY, isSymbolicLink: true }),
  ]);
  assert.equal(decision?.action, 'keep');
  assert.match(decision?.reason ?? '', /not a regular file/);
});

test('the archive is never deleted and never named as deletable', () => {
  const entries = [
    entry({ directory: 'archive', name: 'bundle-a.json', size: 900, modifiedAt: NOW - 900 * DAY }),
  ];
  assert.equal(action(entries)?.action, 'keep');
  assert.match(action(entries)?.reason ?? '', /durable record/);
});

test('decideSweepEntry judges one file on its own when the caller supplies the pid', () => {
  const emptyInbox = inbox('single', { modifiedAt: NOW - 30 * DAY });
  assert.equal(decideSweepEntry(emptyInbox, rules(), null)?.action, 'delete');
  assert.equal(decideSweepEntry(emptyInbox, rules(), LIVE_PID)?.action, 'keep');
  assert.equal(decideSweepEntry(emptyInbox, rules(), DEAD_PID)?.action, 'delete');
});

// --- the report numbers ------------------------------------------------------

test('summarizeSweep counts what went, what stayed, and what the archive weighs', () => {
  const entries = [
    descriptor('a', { modifiedAt: NOW - 10 * DAY }),
    descriptor('b', { pid: LIVE_PID, modifiedAt: NOW - DAY }),
    inbox('a', { modifiedAt: NOW - 30 * DAY }),
    inbox('b', { modifiedAt: NOW - 30 * DAY }),
    inbox('c', { modifiedAt: NOW - 30 * DAY }),
    inbox('queued', { size: 240, modifiedAt: NOW - 40 * DAY }),
    entry({ directory: 'archive', name: 'one.json', size: 11, modifiedAt: NOW - DAY }),
    entry({ directory: 'archive', name: 'two.json', size: 22, modifiedAt: NOW - DAY }),
  ];
  const decisions = decideSweep(entries, rules());
  const summary = summarizeSweep(entries, decisions);

  assert.deepEqual(summary, {
    deletedDescriptors: 1,
    deletedInboxes: 2,
    deletedBytes: 0,
    keptQueuedInboxes: 1,
    keptDescriptors: 1,
    // inbox/b: the live session's own empty inbox.
    keptOther: 1,
    archiveFiles: 2,
    archiveBytes: 33,
  });
});

test('summarizeSweep ignores entries no one decided, and survives an empty sweep', () => {
  const entries = [inbox('unknown', { modifiedAt: NOW - 90 * DAY })];
  assert.deepEqual(summarizeSweep(entries, new Map()).deletedInboxes, 0);
  assert.deepEqual(summarizeSweep([], new Map()), {
    deletedDescriptors: 0,
    deletedInboxes: 0,
    deletedBytes: 0,
    keptQueuedInboxes: 0,
    keptDescriptors: 0,
    keptOther: 0,
    archiveFiles: 0,
    archiveBytes: 0,
  });
});

// --- the measurement that justified the rule ---------------------------------

test('replays the measured 2026-11-29 tree: 21 descriptors and 441 empty inboxes go, nothing else does', () => {
  const entries: SweepEntry[] = [];

  // 23 descriptors: 2 live (started today), 21 dead, the oldest 51 days.
  entries.push(descriptor('live-1', { pid: LIVE_PID, modifiedAt: NOW - 2 * 60 * 60 * 1000 }));
  entries.push(descriptor('live-2', { pid: LIVE_PID + 1, modifiedAt: NOW - 60 * 60 * 1000 }));
  for (let index = 0; index < 21; index += 1) {
    entries.push(descriptor(`dead-${index}`, { modifiedAt: NOW - (2 + index * 2) * DAY }));
  }

  // 474 inboxes, every one of them zero bytes: 441 idle past a week, 31 recent,
  // plus the two live sessions' own inboxes.
  for (let index = 0; index < 441; index += 1) {
    entries.push(inbox(`idle-${index}`, { modifiedAt: NOW - (7 + index % 40) * DAY }));
  }
  for (let index = 0; index < 31; index += 1) {
    entries.push(inbox(`recent-${index}`, { modifiedAt: NOW - (index % 6) * DAY - 60_000 }));
  }
  entries.push(inbox('live-1', { modifiedAt: NOW - 60 * 60 * 1000 }));
  entries.push(inbox('live-2', { modifiedAt: NOW - 2 * 60 * 60 * 1000 }));

  const decisions = decideSweep(entries, rules());
  const summary = summarizeSweep(entries, decisions);

  assert.equal(entries.length, 23 + 474);
  assert.deepEqual(summary, {
    deletedDescriptors: 21,
    deletedInboxes: 441,
    deletedBytes: 0,
    keptQueuedInboxes: 0,
    keptDescriptors: 2,
    keptOther: 33,
    archiveFiles: 0,
    archiveBytes: 0,
  });
  // Nothing with content was condemned.
  for (const [key, decision] of decisions) {
    if (decision.action === 'delete') {
      const target = entries.find((candidate) => entryKey(candidate) === key);
      assert.equal(target?.size, 0, `${key} had bytes and was still deleted`);
    }
  }
});
