/**
 * The filesystem side of retention: `sweepStaleStorage`, the two commands that
 * show its numbers, and the `session_start` pass that runs it daily.
 *
 * Everything runs against a real temp tree with real `unlink`, because the claim
 * under test is "this file is still on disk" and "this file is gone" — the
 * AGENTS.md § 5 rule that a producer is tested by running what it produced. The
 * injected `operations` exist only for what a temp directory cannot produce on
 * its own: a `readdir` name that tries to escape the storage directory, an
 * `unlink` that refuses, and an `unlink` beaten by a concurrent sweep.
 *
 * The load-bearing test is `a readdir name that escapes the storage directory is
 * refused and its file survives`: with the structural name check here and the
 * name rule in `retention.ts` both removed, that victim really is deleted. That
 * is the only way a sweep could damage something it was never told about, and
 * the pure rule's own name rows cannot pin the filesystem half — the path is
 * built here, not there.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  SWEEP_INTERVAL_MS,
  formatByteCount,
  formatSweepReport,
  registerCommands,
  registerSessionLifecycle,
  storagePaths,
  sweepStaleStorage,
} from './implementation.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
/** A pid no OS will have handed out: kern.pidmax is far below 2^31 - 1. */
const DEAD_PID = 2 ** 31 - 1;

/** A note the inbox validator accepts, so "non-empty inbox" really means feedback. */
const BUNDLE = `${JSON.stringify({
  version: 1,
  bundleId: 'b-1',
  projectRoot: '/repo',
  sentAt: '2026-11-29T10:00:00.000Z',
  source: 'emacs',
  notes: [
    {
      id: 1,
      file: 'a.ts',
      absoluteFile: '/repo/a.ts',
      startLine: 1,
      endLine: 2,
      quote: 'const x = 1;',
      feedback: 'name this',
      createdAt: '2026-11-29T10:00:00.000Z',
    },
  ],
})}
`;

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
});

async function makeStorageHome(prefix = 'emacs-feedback-sweep-') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(home);
  return { home, storage: storagePaths(home) };
}

async function write(filePath, content = '') {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return filePath;
}

async function aged(filePath, ageMs, reference = NOW) {
  const when = new Date(reference - ageMs);
  await fs.utimes(filePath, when, when);
  return filePath;
}

async function addDescriptor(storage, sessionId, { pid = DEAD_PID, ageMs = 3 * DAY, reference = NOW } = {}) {
  const file = path.join(storage.sessionsDir, `${sessionId}.json`);
  await write(file, `${JSON.stringify({ version: 1, sessionId, projectRoot: '/repo', pid })}\n`);
  return aged(file, ageMs, reference);
}

async function addInbox(storage, sessionId, { content = '', ageMs = 30 * DAY, reference = NOW } = {}) {
  const file = path.join(storage.inboxDir, `${sessionId}.jsonl`);
  await write(file, content);
  return aged(file, ageMs, reference);
}

/**
 * Residue aged against the real clock, for the `session_start` test: that path
 * runs the sweep with the host's own `Date.now()`, so a date invented against
 * `NOW` would be in the future and would correctly be kept.
 */
async function addStaleResidueOnRealClock(storage, sessionId) {
  await addDescriptor(storage, sessionId, { ageMs: 10 * DAY, reference: Date.now() });
  await addInbox(storage, sessionId, { ageMs: 10 * DAY, reference: Date.now() });
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Every name under `dir`, relative, with a trailing `/` on directories. */
async function listing(dir) {
  const names = [];
  async function walk(current, prefix) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      names.push(`${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`);
      if (entry.isDirectory()) await walk(path.join(current, entry.name), `${prefix}${entry.name}/`);
    }
  }
  await walk(dir, '');
  return names.sort();
}

const liveOnlyThisProcess = (pid) => pid === process.pid;

function sweep(storage, options = {}) {
  return sweepStaleStorage({ storage, now: NOW, pidLive: liveOnlyThisProcess, ...options });
}

/** Real filesystem calls, with extra `readdir` names layered on for the escape test. */
function operationsAddingNames(namesForDir, overrides = {}) {
  return {
    async readNames(dir) {
      const names = await fs.readdir(dir);
      return [...names, ...(namesForDir(dir) ?? [])];
    },
    async stat(filePath) {
      const info = await fs.lstat(filePath);
      const kind = info.isSymbolicLink()
        ? 'symlink'
        : info.isFile()
          ? 'file'
          : info.isDirectory()
            ? 'directory'
            : 'other';
      return { size: info.size, modifiedAt: info.mtimeMs, kind };
    },
    async readFile(filePath) {
      return fs.readFile(filePath, 'utf8');
    },
    async writeFile(filePath, data) {
      await fs.writeFile(filePath, data, 'utf8');
    },
    async unlink(filePath) {
      await fs.unlink(filePath);
    },
    ...overrides,
  };
}

function errorWith(code) {
  return Object.assign(new Error(`${code}: injected`), { code });
}

function makeFakePi() {
  const commands = new Map();
  const notices = [];
  const displayed = [];
  const events = new Map();

  return {
    commands,
    notices,
    displayed,
    registerCommand(name, command) {
      commands.set(name, command);
    },
    sendMessage(message) {
      displayed.push(message);
    },
    sendUserMessage(message) {
      displayed.push({ customType: 'user-message', content: message, display: false });
    },
    on(event, handler) {
      if (!events.has(event)) events.set(event, []);
      events.get(event).push(handler);
    },
    async emit(event, payload, ctx) {
      for (const handler of events.get(event) ?? []) await handler(payload, ctx);
    },
    getSessionName: () => 'review session',
  };
}

function makeFakeCtx() {
  const notices = [];
  return {
    notices,
    hasUI: true,
    isIdle: () => true,
    sessionManager: { getSessionId: () => 'session-1' },
    ui: {
      notify: (message, type = 'info') => notices.push({ message, type }),
      setStatus: () => {},
      confirm: () => true,
    },
  };
}

/** Poll for something the background sweep is expected to have caused. */
async function until(condition, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error('condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// --- one real pass over a real tree -----------------------------------------

test('a sweep removes dead-session residue and keeps every live or content-bearing file', async () => {
  const { storage } = await makeStorageHome();

  await addDescriptor(storage, 'dead', { pid: DEAD_PID, ageMs: 10 * DAY });
  const deadDescriptorBytes = (await fs.stat(path.join(storage.sessionsDir, 'dead.json'))).size;
  await addInbox(storage, 'dead');
  await addDescriptor(storage, 'live', { pid: process.pid, ageMs: 20 * DAY });
  await addInbox(storage, 'live');
  await addInbox(storage, 'queued', { content: BUNDLE, ageMs: 60 * DAY });
  await addInbox(storage, 'recent', { ageMs: 60 * 60 * 1000 });
  await aged(await write(path.join(storage.sessionsDir, 'unreadable.json'), 'not json atall\n'), 9 * DAY);
  await aged(
    await write(path.join(storage.archiveDir, 'archived-session', 'bundle-1.json'), BUNDLE),
    100 * DAY,
  );

  const result = await sweep(storage);

  assert.equal(result.ran, true);
  assert.equal(result.dryRun, false);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.summary, {
    deletedDescriptors: 1,
    // 'dead' is a dead session's empty inbox; 'live' has a live session; 'recent'
    // is inside the idle period; 'queued' holds a bundle.
    deletedInboxes: 1,
    // Only the descriptor had bytes; a deleted empty inbox adds nothing.
    deletedBytes: deadDescriptorBytes,
    keptQueuedInboxes: 1,
    keptDescriptors: 2,
    keptOther: 2,
    archiveFiles: 1,
    archiveBytes: BUNDLE.length,
  });

  assert.deepEqual(await listing(storage.baseDir), [
    '.last-sweep',
    'archive/',
    'archive/archived-session/',
    'archive/archived-session/bundle-1.json',
    'inbox/',
    'inbox/live.jsonl',
    'inbox/queued.jsonl',
    'inbox/recent.jsonl',
    'sessions/',
    'sessions/live.json',
    'sessions/unreadable.json',
  ]);

  const state = JSON.parse(await fs.readFile(path.join(storage.baseDir, '.last-sweep'), 'utf8'));
  assert.deepEqual(state, { at: NOW, removed: 2 });
});

test('a sweep runs once a day, says so when it is not due, and the manual command forces it', async () => {
  const { storage } = await makeStorageHome();
  await addDescriptor(storage, 'first', { ageMs: 5 * DAY });
  await addInbox(storage, 'first');

  assert.equal((await sweep(storage)).ran, true);

  await addDescriptor(storage, 'second', { ageMs: 5 * DAY });
  await addInbox(storage, 'second');

  const skipped = await sweep(storage, { now: NOW + 60 * 60 * 1000 });
  assert.equal(skipped.ran, false);
  assert.equal(skipped.lastSweepAt, NOW);
  assert.equal(skipped.summary.deletedDescriptors, 0);
  assert.match(formatSweepReport(skipped), /runs once a day/);
  // The pass that did not run also deleted nothing.
  assert.equal(await exists(path.join(storage.sessionsDir, 'second.json')), true);
  assert.equal(await exists(path.join(storage.inboxDir, 'second.jsonl')), true);

  // Exactly at the interval it runs again.
  const due = await sweep(storage, { now: NOW + SWEEP_INTERVAL_MS });
  assert.equal(due.ran, true);
  assert.equal(due.summary.deletedDescriptors, 1);
  assert.equal(due.summary.deletedInboxes, 1);
  assert.match(formatSweepReport(due), /previous sweep 2026-11-29 12:00 UTC/);
  assert.equal(await exists(path.join(storage.sessionsDir, 'second.json')), false);

  await addDescriptor(storage, 'third', { ageMs: 5 * DAY });
  const forced = await sweep(storage, { now: NOW + SWEEP_INTERVAL_MS + 60 * 1000, force: true });
  assert.equal(forced.ran, true);
  assert.equal(await exists(path.join(storage.sessionsDir, 'third.json')), false);
});

test('a state file that is missing, garbage, or from the future behaves the honest way', async () => {
  const { storage } = await makeStorageHome();
  const statePath = path.join(storage.baseDir, '.last-sweep');
  await addDescriptor(storage, 'stale', { ageMs: 5 * DAY });

  for (const garbage of ['not json', '', '{}', '{"at":"yesterday"}', '{"at":-1}', 'null', '{"at":null}']) {
    await write(statePath, garbage);
    assert.equal((await sweep(storage)).ran, true, `state ${JSON.stringify(garbage)} must not block a sweep`);
  }

  await write(statePath, `${JSON.stringify({ at: NOW + DAY })}\n`);
  assert.equal((await sweep(storage)).ran, false);
});

test('a storage tree that does not exist yet sweeps to nothing and writes no state', async () => {
  const { storage } = await makeStorageHome();

  const result = await sweep(storage);

  assert.equal(result.ran, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.summary.deletedDescriptors, 0);
  assert.equal(result.summary.archiveFiles, 0);
  assert.deepEqual(await listing(storage.baseDir), []);
});

test('a base directory occupied by an ordinary file is reported, not thrown', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'emacs-feedback-blocked-'));
  tempDirs.push(home);
  const storage = storagePaths(home);
  await write(storage.baseDir, 'something else lives here\n');

  const result = await sweep(storage);

  assert.equal(result.ran, true);
  assert.equal(result.summary.deletedDescriptors, 0);
  assert.ok(result.errors.length > 0, 'an unreadable storage tree must be reported');
  assert.match(formatSweepReport(result), /problem/);
});

// --- what the rule will not touch, and what the filesystem will not give up --

test('a readdir name that escapes the storage directory is refused and its file survives', async () => {
  const { home, storage } = await makeStorageHome();
  // The inbox directory has to exist for `readdir` to answer at all; a dot file
  // keeps it there without becoming a candidate itself.
  await write(path.join(storage.inboxDir, '.placeholder'));

  // Two zero-byte, week-old `.jsonl` files — exactly the shape the rule deletes —
  // sitting OUTSIDE the inbox, reachable only through a `..` inside a name
  // `readdir` can never really return. One is dot-prefixed, which the dot-file
  // skip also catches; the other is not, so it is the load-bearing case: with the
  // structural name check here and the name rule in `retention.ts` both removed,
  // that file really is unlinked (verified by mutation — each guard alone still
  // holds, which is what defense in depth looks like). The `nested` directory has
  // to exist, because the OS resolves a `..` through a component that exists.
  const escaping = 'nested/../../../victim.jsonl';
  const dotEscaping = '../elsewhere/victim.jsonl';
  await fs.mkdir(path.join(storage.inboxDir, 'nested'), { recursive: true });
  const victim = await aged(await write(path.join(home, '.pi', 'victim.jsonl')), 30 * DAY);
  const dotVictim = await aged(
    await write(path.join(storage.baseDir, 'elsewhere', 'victim.jsonl')),
    30 * DAY,
  );

  const result = await sweep(storage, {
    operations: operationsAddingNames((dir) => (dir === storage.inboxDir ? [escaping, dotEscaping] : [])),
  });

  // Survival first: the report is worthless if the file is gone, and asserting
  // the report first would hide which half of the defence actually broke.
  assert.equal(await exists(victim), true);
  assert.equal(await exists(dotVictim), true);
  assert.deepEqual(result.refused, [
    `inbox/${dotEscaping}`,
    `inbox/${escaping}`,
  ]);
  assert.equal(result.summary.deletedInboxes, 0);
  assert.match(formatSweepReport(result), /2 names refused/);
});

test('an unlink that is refused keeps the file, is reported, and is not counted as deleted', async () => {
  const { storage } = await makeStorageHome();
  await addDescriptor(storage, 'gone', { ageMs: 5 * DAY });
  await addInbox(storage, 'gone');
  await addInbox(storage, 'stubborn');
  const stubborn = path.join(storage.inboxDir, 'stubborn.jsonl');

  const result = await sweep(storage, {
    operations: operationsAddingNames(() => [], {
      async unlink(filePath) {
        if (filePath === stubborn) throw errorWith('EPERM');
        await fs.unlink(filePath);
      },
    }),
  });

  assert.equal(await exists(stubborn), true);
  assert.equal(result.summary.deletedInboxes, 1);
  assert.equal(result.summary.keptOther, 1, 'the file the filesystem kept is reported as kept');
  assert.deepEqual(result.errors, ['inbox/stubborn.jsonl: EPERM: injected']);
  assert.match(formatSweepReport(result), /1 problem: inbox\/stubborn\.jsonl/);
});

test('an unlink beaten by a concurrent sweep is the wanted outcome, not an error', async () => {
  const { storage } = await makeStorageHome();
  await addInbox(storage, 'raced');

  const result = await sweep(storage, {
    operations: operationsAddingNames(() => [], {
      async unlink() {
        throw errorWith('ENOENT');
      },
    }),
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.summary.deletedInboxes, 1);
});

test('a symlink and a directory are structure, not residue, and nothing under them goes', async () => {
  const { storage } = await makeStorageHome();
  const target = await aged(
    await write(path.join(storage.baseDir, 'elsewhere', 'target.json'), BUNDLE),
    30 * DAY,
  );
  const link = path.join(storage.sessionsDir, 'link.json');
  await fs.mkdir(storage.sessionsDir, { recursive: true });
  await fs.symlink(target, link);

  const nested = await aged(
    await write(path.join(storage.inboxDir, 'a-directory', 'old.jsonl')),
    40 * DAY,
  );

  const result = await sweep(storage, { pidLive: () => false });

  assert.equal(result.summary.deletedDescriptors, 0);
  assert.equal(result.summary.deletedInboxes, 0);
  assert.equal(await exists(link), true);
  assert.equal(await exists(nested), true);
  assert.equal(await fs.readFile(target, 'utf8'), BUNDLE);
});

test('a descriptor whose pid is not a usable number is kept', async () => {
  const { storage } = await makeStorageHome();
  const bodies = ['{"pid":"42"}', '{"pid":0}', '{"pid":-3}', '{"pid":1.5}', '{}', '[1,2]', 'null'];

  for (const [index, body] of bodies.entries()) {
    await aged(await write(path.join(storage.sessionsDir, `weird-${index}.json`), body), 40 * DAY);
  }

  const result = await sweep(storage, { pidLive: () => true });

  assert.equal(result.summary.deletedDescriptors, 0);
  assert.equal(result.summary.keptDescriptors, bodies.length);
});

// --- the commands and the daily pass ----------------------------------------

test('/emacs-feedback-cleanup sweeps now and reports what went', async () => {
  const { storage } = await makeStorageHome();
  await addDescriptor(storage, 'dead', { ageMs: 5 * DAY });
  await addInbox(storage, 'dead');

  const pi = makeFakePi();
  const ctx = makeFakeCtx();
  registerCommands(pi, () => undefined, storage);

  await pi.commands.get('emacs-feedback-cleanup').handler('', ctx);

  assert.equal(await exists(path.join(storage.sessionsDir, 'dead.json')), false);
  assert.equal(ctx.notices.length, 1);
  assert.equal(ctx.notices[0].type, 'info');
  assert.match(ctx.notices[0].message, /Emacs feedback retention: removed 1 stale descriptor and 1 empty inbox/);
  assert.ok(await exists(path.join(storage.baseDir, '.last-sweep')));
});

test('/emacs-feedback-list ends with a retention report and deletes nothing', async () => {
  const { storage } = await makeStorageHome();
  await addInbox(storage, 'stale-but-real', { content: BUNDLE, ageMs: 40 * DAY });
  await addInbox(storage, 'stale-and-empty', { ageMs: 40 * DAY });

  const descriptor = {
    version: 1,
    sessionId: 'stale-but-real',
    projectRoot: '/repo',
    cwd: '/repo',
    pid: process.pid,
    inboxPath: path.join(storage.inboxDir, 'stale-but-real.jsonl'),
    startedAt: '2026-11-29T12:00:00.000Z',
  };

  const pi = makeFakePi();
  const ctx = makeFakeCtx();
  registerCommands(pi, () => descriptor, storage);

  await pi.commands.get('emacs-feedback-list').handler('', ctx);

  const content = pi.displayed.at(-1).content;
  assert.match(content, /Queued Emacs feedback: 1 note/);
  assert.match(content, /retention \(dry run\): would remove 0 stale descriptors and 1 empty inbox/);
  assert.equal(await exists(path.join(storage.inboxDir, 'stale-and-empty.jsonl')), true);
  assert.equal(await exists(path.join(storage.inboxDir, 'stale-but-real.jsonl')), true);
  assert.equal(
    await exists(path.join(storage.baseDir, '.last-sweep')),
    false,
    'a dry run must not record a sweep that never happened',
  );
});

test('session_start runs the retention pass in the background and reports only when it changed something', async () => {
  const { home, storage } = await makeStorageHome();
  await addStaleResidueOnRealClock(storage, 'dead');

  const pi = makeFakePi();
  const ctx = makeFakeCtx();
  registerSessionLifecycle(pi, storage, { home, cwd: home });

  await pi.emit('session_start', {}, ctx);

  await until(async () => await exists(path.join(storage.baseDir, '.last-sweep')));
  assert.equal(await exists(path.join(storage.sessionsDir, 'dead.json')), false);
  await until(async () => ctx.notices.some((notice) => /retention/.test(notice.message)));
  assert.match(
    ctx.notices.find((notice) => /retention/.test(notice.message)).message,
    /removed 1 stale descriptor and 1 empty inbox/,
  );

  // A start with nothing due and nothing to remove says nothing at all.
  const quiet = await makeStorageHome('emacs-feedback-sweep-quiet-');
  const piAgain = makeFakePi();
  const ctxAgain = makeFakeCtx();
  registerSessionLifecycle(piAgain, quiet.storage, { home: quiet.home, cwd: quiet.home });
  await piAgain.emit('session_start', {}, ctxAgain);
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.deepEqual(ctxAgain.notices, []);
  assert.equal(
    await exists(path.join(quiet.storage.baseDir, '.last-sweep')),
    true,
    'this session\u2019s own descriptor is an entry, so the pass is worth recording; the point here is the silence',
  );
});

// --- the report line --------------------------------------------------------

test('the report says would for a dry run and did for a real pass', async () => {
  const { storage } = await makeStorageHome();
  await addInbox(storage, 'empty-old', { ageMs: 30 * DAY });
  await addInbox(storage, 'queued-old', { content: BUNDLE, ageMs: 30 * DAY });

  const dry = await sweep(storage, { dryRun: true });
  assert.equal(
    formatSweepReport(dry),
    'Emacs feedback retention (dry run): would remove 0 stale descriptors and 1 empty inbox (0 B); '
      + 'keeps 0 descriptors (live session, grace, or unreadable pid), 1 inbox with queued feedback, '
      + '0 recent entries; archive: 0 files (0 B).',
  );
  assert.equal(await exists(path.join(storage.inboxDir, 'empty-old.jsonl')), true);

  const real = await sweep(storage, { force: true });
  assert.equal(
    formatSweepReport(real),
    'Emacs feedback retention: removed 0 stale descriptors and 1 empty inbox (0 B); '
      + 'kept 0 descriptors (live session, grace, or unreadable pid), 1 inbox with queued feedback, '
      + '0 recent entries; archive: 0 files (0 B).',
  );
  assert.equal(await exists(path.join(storage.inboxDir, 'empty-old.jsonl')), false);
});

test('the report pluralises the irregular words it introduces', async () => {
  const { storage } = await makeStorageHome();
  await addInbox(storage, 'a', { ageMs: 30 * DAY });
  await addInbox(storage, 'b', { ageMs: 30 * DAY });
  await addInbox(storage, 'c', { content: BUNDLE, ageMs: 30 * DAY });
  await addInbox(storage, 'd', { content: BUNDLE, ageMs: 30 * DAY });
  await addInbox(storage, 'fresh', { ageMs: 60 * 1000 });

  assert.equal(
    formatSweepReport(await sweep(storage)),
    'Emacs feedback retention: removed 0 stale descriptors and 2 empty inboxes (0 B); '
      + 'kept 0 descriptors (live session, grace, or unreadable pid), 2 inboxes with queued feedback, '
      + '1 recent entry; archive: 0 files (0 B).',
  );
});

test('byte counts stay short and never go negative or infinite', () => {
  assert.equal(formatByteCount(0), '0 B');
  assert.equal(formatByteCount(-5), '0 B');
  assert.equal(formatByteCount(Number.NaN), '0 B');
  assert.equal(formatByteCount(512), '512 B');
  assert.equal(formatByteCount(1024), '1.0 KB');
  assert.equal(formatByteCount(1536), '1.5 KB');
  assert.equal(formatByteCount(20 * 1024), '20 KB');
  assert.equal(formatByteCount(3 * 1024 * 1024), '3.0 MB');
  assert.equal(formatByteCount(5 * 1024 * 1024 * 1024), '5.0 GB');
});
