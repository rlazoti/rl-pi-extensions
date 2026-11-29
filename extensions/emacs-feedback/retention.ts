/**
 * emacs-feedback — the retention rule, pure on purpose: no Pi, no filesystem,
 * no clock, no `process.kill`, so every branch is a row in a table.
 *
 * ## What was accumulating
 *
 * Measured in `~/.pi/emacs-feedback` on 2026-11-29, eight weeks after the
 * extension started being used:
 *
 * - `inbox/` — 474 files, **every one of them zero bytes**, 451 with no
 *   descriptor left. They were created by `session_start`, not by feedback.
 * - `sessions/` — 23 descriptors, 21 with a dead PID, oldest 51 days. They leak
 *   whenever Pi dies without `session_shutdown` (killed terminal, crash), and
 *   both readers already ignore them: `pi-feedback--pid-live-p` filters them on
 *   the Emacs side, and Pi never reads another session's descriptor at all.
 * - `archive/` — 0 files, because archiving had never run.
 *
 * So the sweep has one job: remove residue that is provably not content. It is
 * not a disk-space feature — the whole tree was 92 KB.
 *
 * ## The line it will not cross
 *
 * **A non-empty inbox is never deleted, at any age.** It holds notes that Emacs
 * sent and Pi has not addressed, and it becomes reachable again: the descriptor
 * key is the stable Pi session id, so resuming that session recreates the
 * descriptor pointing at the same inbox file. Age alone must never be the
 * criterion for something with content. The archive is kept for the same reason
 * and reported instead — it is the only durable record, since the Emacs pending
 * queue is an in-memory hash that dies with the Emacs session.
 *
 * ## Pid liveness, and why grace is a second condition
 *
 * A dead PID is the signal, but PIDs are recycled by the OS: a fresh descriptor
 * whose PID happens to be reused by another process must not be collectable
 * seconds after it was written. So a descriptor needs *both* an unlive PID and
 * to be older than `descriptorGraceMs`. The caller passes the live set rather
 * than a per-entry boolean so the rule keeps the PID it judged, and the reason
 * string can name it.
 */

/** Which subtree of `~/.pi/emacs-feedback` an entry lives in. */
export type SweepDirectory = 'sessions' | 'inbox' | 'archive' | 'other';

export interface SweepEntry {
  /** The subtree this file was read from. */
  directory: SweepDirectory;
  /**
   * The `readdir` name, never a path. A name containing a separator or a dot
   * segment is refused by the rule, because the caller builds a path by joining
   * this name onto the storage directory.
   */
  name: string;
  /** Size in bytes; for an inbox this is the content test. */
  size: number;
  /** Last modification time, epoch milliseconds, supplied by the caller. */
  modifiedAt: number;
  /** `pid` from the descriptor JSON, when the caller could read and parse it. */
  pid?: number;
  /** True when the entry is a symlink (or otherwise not a plain file). */
  isSymbolicLink?: boolean;
}

export interface SweepRules {
  /** Now, epoch milliseconds. */
  now: number;
  /** PIDs the caller found live. Anything else counts as a dead session. */
  livePids: ReadonlySet<number>;
  /** How long a dead session's descriptor is kept. */
  descriptorGraceMs: number;
  /** How long an empty inbox must be idle before it goes. */
  inboxIdleMs: number;
}

export interface SweepDecision {
  action: 'delete' | 'keep';
  /** Short human reason; `keep` reasons are what the report explains. */
  reason: string;
}

export interface SweepSummary {
  deletedDescriptors: number;
  deletedInboxes: number;
  deletedBytes: number;
  /** Non-empty inboxes left alone — queued feedback nobody has addressed. */
  keptQueuedInboxes: number;
  /** Descriptors left in place: live session, inside grace, or unparseable PID. */
  keptDescriptors: number;
  /** Anything kept for being too recent, an unmanaged name, or a symlink. */
  keptOther: number;
  archiveFiles: number;
  archiveBytes: number;
}

/** Defaults the sweep runs with; exported so tests and docs name one number. */
export const DESCRIPTOR_GRACE_MS = 24 * 60 * 60 * 1000;
export const INBOX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

const DESCRIPTOR_SUFFIX = '.json';
const INBOX_SUFFIX = '.jsonl';

/**
 * True when `name` cannot be part of a path at all: a separator, or a dot
 * segment. This is the half of the name rule the filesystem layer needs before
 * it joins anything, and it is deliberately separate from "is this a managed
 * session file" — dot files are this extension's own bookkeeping and are skipped
 * quietly, while an escaping name is reported. `readdir` names do not contain
 * separators in practice; the check stays anyway, because the sweep is the only
 * code that deletes files here and the check belongs with it rather than with
 * whichever caller happens to build the path today.
 */
export function isPathSafeName(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false;
  return !name.includes('/') && !name.includes('\\');
}

/**
 * True when `name` is safe to join onto a storage directory. A name containing a
 * separator or a dot segment is refused, because the caller builds a path by
 * joining this name onto the storage directory.
 */
export function isSweepableName(name: string): boolean {
  if (!isPathSafeName(name)) return false;
  // Dot files are ours (`.last-sweep`) or a writer's in-flight temp file
  // (`.<id>.<pid>.<uuid>.tmp`), and neither is residue to collect.
  if (name.startsWith('.')) return false;
  return true;
}

/** The descriptor/inbox key shared by `sessions/<id>.json` and `inbox/<id>.jsonl`. */
function sessionKeyOf(directory: SweepDirectory, name: string): string | undefined {
  if (directory === 'sessions' && name.endsWith(DESCRIPTOR_SUFFIX)) {
    const key = name.slice(0, -DESCRIPTOR_SUFFIX.length);
    return key === '' ? undefined : key;
  }
  if (directory === 'inbox' && name.endsWith(INBOX_SUFFIX)) {
    const key = name.slice(0, -INBOX_SUFFIX.length);
    return key === '' ? undefined : key;
  }
  return undefined;
}

function decideDescriptor(entry: SweepEntry, rules: SweepRules): SweepDecision {
  const { pid } = entry;

  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    // Unreadable or malformed: not residue we understand, so not ours to delete.
    return { action: 'keep', reason: 'descriptor PID could not be read' };
  }
  if (rules.livePids.has(pid)) {
    return { action: 'keep', reason: 'session process is live' };
  }
  const age = rules.now - entry.modifiedAt;
  if (!(age >= rules.descriptorGraceMs)) {
    // Also the NaN branch: a nonsense mtime keeps its file.
    return { action: 'keep', reason: 'descriptor is inside the grace period' };
  }
  return { action: 'delete', reason: `descriptor for dead pid ${pid}` };
}

function decideInbox(entry: SweepEntry, rules: SweepRules, descriptorPid: number | null): SweepDecision {
  if (entry.size > 0) {
    // The rule this whole module exists to state.
    return { action: 'keep', reason: 'inbox holds feedback that was never addressed' };
  }
  if (descriptorPid !== null && rules.livePids.has(descriptorPid)) {
    return { action: 'keep', reason: 'its session process is live' };
  }
  const age = rules.now - entry.modifiedAt;
  if (!(age >= rules.inboxIdleMs)) {
    return { action: 'keep', reason: 'inbox is inside the idle period' };
  }
  return {
    action: 'delete',
    reason: descriptorPid === null ? 'empty inbox with no session descriptor' : 'empty inbox of a dead session',
  };
}

/**
 * Decide one entry on its own. `descriptorPid` is the PID of the descriptor
 * sharing the entry's session key, or `null` when there is none; `decideSweep`
 * derives it, and callers that judge a single file pass it explicitly.
 */
export function decideSweepEntry(
  entry: SweepEntry,
  rules: SweepRules,
  descriptorPid: number | null = null,
): SweepDecision {
  if (entry.isSymbolicLink === true) {
    return { action: 'keep', reason: 'not a regular file' };
  }
  if (!isSweepableName(entry.name)) {
    return { action: 'keep', reason: 'name is not a managed session file' };
  }
  if (entry.directory === 'archive') {
    return { action: 'keep', reason: 'archive is the durable record' };
  }
  if (entry.directory === 'other') {
    return { action: 'keep', reason: 'not managed by this extension' };
  }
  if (entry.directory === 'sessions') {
    if (!entry.name.endsWith(DESCRIPTOR_SUFFIX)) {
      return { action: 'keep', reason: 'not a session descriptor' };
    }
    return decideDescriptor(entry, rules);
  }

  if (!entry.name.endsWith(INBOX_SUFFIX)) {
    return { action: 'keep', reason: 'not a session inbox' };
  }
  return decideInbox(entry, rules, descriptorPid);
}

function livePidOf(entriesBySession: Map<string, SweepEntry>, key: string): number | null {
  const descriptor = entriesBySession.get(key);
  const { pid } = descriptor ?? {};
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Decide every entry of one storage sweep. A descriptor and its inbox are judged
 * together through the shared session key, so an empty inbox belonging to a live
 * session is kept even when the caller cannot stat the PID twice.
 */
export function decideSweep(entries: readonly SweepEntry[], rules: SweepRules): Map<string, SweepDecision> {
  const descriptors = new Map<string, SweepEntry>();
  for (const entry of entries) {
    if (entry.directory !== 'sessions' || entry.isSymbolicLink === true) continue;
    const key = sessionKeyOf(entry.directory, entry.name);
    if (key !== undefined) descriptors.set(key, entry);
  }

  const decisions = new Map<string, SweepDecision>();
  for (const entry of entries) {
    const key = sessionKeyOf(entry.directory, entry.name);
    const descriptorPid =
      entry.directory === 'inbox' && key !== undefined ? livePidOf(descriptors, key) : null;
    decisions.set(entryKey(entry), decideSweepEntry(entry, rules, descriptorPid));
  }
  return decisions;
}

/** Identity for one entry in a sweep result; a name is unique per directory. */
export function entryKey(entry: SweepEntry): string {
  return `${entry.directory}/${entry.name}`;
}

/**
 * Fold decisions into the numbers the report prints. The archive is counted from
 * every entry, decided or not: it is never deleted here, and its size is the one
 * number that says when the archive needs its own rule.
 */
export function summarizeSweep(
  entries: readonly SweepEntry[],
  decisions: ReadonlyMap<string, SweepDecision>,
): SweepSummary {
  const summary: SweepSummary = {
    deletedDescriptors: 0,
    deletedInboxes: 0,
    deletedBytes: 0,
    keptQueuedInboxes: 0,
    keptDescriptors: 0,
    keptOther: 0,
    archiveFiles: 0,
    archiveBytes: 0,
  };

  for (const entry of entries) {
    if (entry.directory === 'archive') {
      summary.archiveFiles += 1;
      summary.archiveBytes += entry.size;
      continue;
    }

    const decision = decisions.get(entryKey(entry));
    if (decision === undefined) continue;

    if (decision.action === 'delete') {
      summary.deletedBytes += entry.size;
      if (entry.directory === 'sessions') summary.deletedDescriptors += 1;
      else if (entry.directory === 'inbox') summary.deletedInboxes += 1;
      continue;
    }

    if (entry.directory === 'inbox' && entry.size > 0) summary.keptQueuedInboxes += 1;
    else if (entry.directory === 'sessions') summary.keptDescriptors += 1;
    else summary.keptOther += 1;
  }

  return summary;
}
