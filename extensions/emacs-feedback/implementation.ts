import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import {
  DESCRIPTOR_GRACE_MS,
  INBOX_IDLE_MS,
  decideSweep,
  entryKey,
  isPathSafeName,
  isSweepableName,
  summarizeSweep,
  type SweepDirectory,
  type SweepEntry,
  type SweepSummary,
} from './retention.js';

const STATUS_KEY = 'emacs-feedback';

type NotifyType = 'info' | 'warning' | 'error';

export interface FeedbackNote {
  id: number;
  file: string;
  absoluteFile: string;
  startLine: number;
  endLine: number;
  quote: string;
  feedback: string;
  createdAt: string;
  source?: 'diff';
  location?: string;
  lineSide?: 'new' | 'old' | 'mixed';
  hunkHeader?: string;
}

export interface FeedbackBundle {
  version: 1;
  bundleId: string;
  projectRoot: string;
  sentAt: string;
  source: 'emacs';
  notes: FeedbackNote[];
}

export interface SessionDescriptor {
  version: 1;
  /**
   * Stable descriptor key: the Pi session id (sanitized, see
   * descriptorSessionId) when available, otherwise a random UUID. The inbox
   * and archive paths derive from it, so a stable id keeps a session's queued
   * notes reachable across switches, resumes, and reloads.
   */
  sessionId: string;
  projectRoot: string;
  cwd: string;
  pid: number;
  inboxPath: string;
  startedAt: string;
  sessionName?: string;
}

export interface StoragePaths {
  baseDir: string;
  sessionsDir: string;
  inboxDir: string;
  archiveDir: string;
}

export interface InboxParseError {
  line: number;
  content: string;
  message: string;
}

export interface ParsedInbox {
  bundles: FeedbackBundle[];
  errors: InboxParseError[];
}

export interface CreateSessionDescriptorOptions {
  home?: string;
  cwd?: string;
  sessionId?: string;
  now?: string;
  sessionName?: string;
}

export interface DescriptorFileOperations {
  writeFile(file: string, data: string, encoding: 'utf8'): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<unknown>;
  rm(file: string, options: { force: true }): Promise<unknown>;
}

export interface CommandContextLike {
  hasUI?: boolean;
  isIdle(): boolean;
  sessionManager?: {
    getSessionId?(): string | undefined;
  };
  ui?: {
    notify?(message: string, type?: NotifyType): void;
    setStatus?(key: string, value: string | undefined): void;
    confirm?(title: string, message?: string): boolean | Promise<boolean>;
  };
}

export interface RegisteredCommand {
  description: string;
  handler(args: unknown, ctx: CommandContextLike): void | Promise<void>;
}

export interface PiLike {
  registerCommand(name: string, command: RegisteredCommand): void;
  sendUserMessage(message: string, options?: { deliverAs: 'steer' | 'followUp' }): void;
  sendMessage?(message: { customType: string; content: string; display?: boolean }): void | Promise<void>;
}

export interface SessionLifecyclePiLike extends PiLike {
  on(
    event: string,
    handler: (event: unknown, ctx: CommandContextLike) => void | Promise<void>,
  ): void;
  getSessionName?(): string | undefined;
}

export function storagePaths(home = os.homedir()): StoragePaths {
  const baseDir = path.join(home, '.pi', 'emacs-feedback');

  return {
    baseDir,
    sessionsDir: path.join(baseDir, 'sessions'),
    inboxDir: path.join(baseDir, 'inbox'),
    archiveDir: path.join(baseDir, 'archive'),
  };
}

export function normalizeDirectory(directory: string): string {
  let normalized = path.resolve(directory);
  try {
    normalized = realpathSync.native(normalized);
  } catch (_error) {
    // The fallback path may not exist yet; still normalize it deterministically.
  }

  const parsed = path.parse(normalized);
  if (normalized === parsed.root) return normalized;
  return normalized.replace(/[\\/]+$/, '');
}

export function resolveProjectRoot(cwd = process.cwd()): string {
  try {
    const result = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const projectRoot = result.trim();
    return normalizeDirectory(projectRoot || cwd);
  } catch (_error) {
    return normalizeDirectory(cwd);
  }
}

function normalizeSessionName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized === '' ? undefined : normalized;
}

const SAFE_DESCRIPTOR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Map a Pi session id to a stable, filename-safe descriptor id.
 *
 * The descriptor id is also the inbox/archive key, so the same session must
 * always map to the same id — across switches, resumes, reloads, and process
 * restarts — or queued notes get stranded in an unreachable inbox. Safe ids
 * pass through unchanged; anything else is hashed deterministically. Returns
 * undefined when no usable id is available (callers fall back to a random
 * UUID).
 */
export function descriptorSessionId(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (SAFE_DESCRIPTOR_ID.test(trimmed)) return trimmed;
  return createHash('sha256').update(trimmed).digest('hex');
}

const descriptorFileOperations: DescriptorFileOperations = {
  writeFile,
  rename,
  rm,
};

async function writeSessionDescriptorAtomically(
  descriptor: SessionDescriptor,
  storage: StoragePaths,
  operations: DescriptorFileOperations = descriptorFileOperations,
): Promise<void> {
  const descriptorPath = path.join(storage.sessionsDir, `${descriptor.sessionId}.json`);
  const tempPath = path.join(
    storage.sessionsDir,
    `.${descriptor.sessionId}.${process.pid}.${randomUUID()}.tmp`,
  );

  try {
    await operations.writeFile(tempPath, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
    await operations.rename(tempPath, descriptorPath);
  } catch (error) {
    await operations.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function createSessionDescriptor(
  options: CreateSessionDescriptorOptions = {},
): Promise<SessionDescriptor> {
  const home = options.home ?? os.homedir();
  const cwd = normalizeDirectory(options.cwd ?? process.cwd());
  const sessionId = options.sessionId ?? randomUUID();
  const startedAt = options.now ?? new Date().toISOString();
  const storage = storagePaths(home);

  await mkdir(storage.sessionsDir, { recursive: true });
  await mkdir(storage.inboxDir, { recursive: true });
  await mkdir(storage.archiveDir, { recursive: true });

  const inboxPath = path.join(storage.inboxDir, `${sessionId}.jsonl`);
  // No inbox file is created here: an empty inbox per session was the one thing
  // that accumulated forever (every started session left a zero-byte file that
  // nothing ever deleted). The Emacs client creates the inbox on the first send
  // (pi-feedback--append-bundle), and readInbox treats a missing file as empty.

  const sessionName = normalizeSessionName(options.sessionName);
  const descriptor: SessionDescriptor = {
    version: 1,
    sessionId,
    projectRoot: resolveProjectRoot(cwd),
    cwd,
    pid: process.pid,
    inboxPath,
    startedAt,
    ...(sessionName ? { sessionName } : {}),
  };

  await writeSessionDescriptorAtomically(descriptor, storage);

  return descriptor;
}

export async function updateSessionDescriptorName(
  descriptor: SessionDescriptor,
  value: unknown,
  storage: StoragePaths,
  operations: DescriptorFileOperations = descriptorFileOperations,
): Promise<SessionDescriptor> {
  const updated = { ...descriptor };
  const sessionName = normalizeSessionName(value);

  if (sessionName) {
    updated.sessionName = sessionName;
  } else {
    delete updated.sessionName;
  }

  await writeSessionDescriptorAtomically(updated, storage, operations);
  return updated;
}

export function quoteBlock(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

export function formatLocation(note: FeedbackNote): string {
  if (typeof note.location === 'string' && note.location.trim() !== '') {
    return note.location.trim();
  }

  if (note.startLine === note.endLine) {
    return `${note.file}:${note.startLine}`;
  }

  return `${note.file}:${note.startLine}-${note.endLine}`;
}

export function countNotes(bundles: FeedbackBundle[]): number {
  return bundles.reduce((total, bundle) => total + bundle.notes.length, 0);
}

export function buildFeedbackMessage(bundles: FeedbackBundle[]): string {
  const notes = bundles.flatMap((bundle) => bundle.notes);
  const noteCount = notes.length;
  const noteLabel = noteCount === 1 ? 'note' : 'notes';
  const sections = [
    `I captured Emacs review feedback for the current changes (${noteCount} ${noteLabel}). Please address this feedback before continuing.`,
  ];

  for (const [index, note] of notes.entries()) {
    sections.push(
      [
        `Feedback ${index + 1} (${formatLocation(note)}):`,
        '',
        'Quoted selection:',
        quoteBlock(note.quote),
        '',
        'Feedback:',
        note.feedback,
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}

export function parseInboxContent(content: string): ParsedInbox {
  const bundles: FeedbackBundle[] = [];
  const errors: InboxParseError[] = [];

  for (const [index, line] of content.split(/\r?\n/).entries()) {
    if (line.trim() === '') {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      errors.push({
        line: index + 1,
        content: line,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    if (isFeedbackBundle(parsed)) {
      bundles.push(parsed);
    } else {
      errors.push({
        line: index + 1,
        content: line,
        message: 'Invalid feedback bundle',
      });
    }
  }

  return { bundles, errors };
}

export async function readInbox(inboxPath: string): Promise<ParsedInbox> {
  let content: string;
  try {
    content = await readFile(inboxPath, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { bundles: [], errors: [] };
    }
    throw error;
  }

  return parseInboxContent(content);
}

export async function clearInbox(inboxPath: string): Promise<void> {
  await writeFile(inboxPath, '', 'utf8');
}

export async function archiveBundles(
  descriptor: SessionDescriptor,
  bundles: FeedbackBundle[],
  storage: StoragePaths,
): Promise<void> {
  const sessionArchiveDir = path.join(storage.archiveDir, descriptor.sessionId);
  await mkdir(sessionArchiveDir, { recursive: true });

  for (const bundle of bundles) {
    const archivePath = path.join(sessionArchiveDir, `${bundle.bundleId}.json`);
    await writeFile(archivePath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  }
}

export async function archiveBundlesAndClearInbox(
  descriptor: SessionDescriptor,
  bundles: FeedbackBundle[],
  storage: StoragePaths,
): Promise<void> {
  await archiveBundles(descriptor, bundles, storage);
  await clearInbox(descriptor.inboxPath);
}

/** Bundle ids already saved in this session's archive dir (missing dir = empty). */
export async function readArchivedBundleIds(
  descriptor: SessionDescriptor,
  storage: StoragePaths,
): Promise<Set<string>> {
  const sessionArchiveDir = path.join(storage.archiveDir, descriptor.sessionId);
  try {
    const entries = await readdir(sessionArchiveDir);
    return new Set(
      entries.filter((entry) => entry.endsWith('.json')).map((entry) => entry.slice(0, -'.json'.length)),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return new Set();
    throw error;
  }
}

/** Best-effort removal of archive files (used to roll back a failed send). */
export async function removeArchivedBundles(
  descriptor: SessionDescriptor,
  bundles: FeedbackBundle[],
  storage: StoragePaths,
): Promise<void> {
  const sessionArchiveDir = path.join(storage.archiveDir, descriptor.sessionId);
  for (const bundle of bundles) {
    await rm(path.join(sessionArchiveDir, `${bundle.bundleId}.json`), { force: true });
  }
}

export async function removeSessionDescriptor(
  descriptor: SessionDescriptor,
  storage: StoragePaths,
): Promise<void> {
  await rm(path.join(storage.sessionsDir, `${descriptor.sessionId}.json`), { force: true });
}

export function formatInboxSummary(parsed: ParsedInbox): string {
  const noteCount = countNotes(parsed.bundles);
  const noteLabel = noteCount === 1 ? 'note' : 'notes';
  const bundleLabel = parsed.bundles.length === 1 ? 'bundle' : 'bundles';
  const sections: string[] = [];

  if (noteCount === 0) {
    sections.push('No queued Emacs feedback.');
  } else {
    sections.push(
      `Queued Emacs feedback: ${noteCount} ${noteLabel} across ${parsed.bundles.length} ${bundleLabel}.`,
    );

    for (const bundle of parsed.bundles) {
      const lines = [
        `Bundle ${bundle.bundleId}`,
        `Sent: ${bundle.sentAt}`,
        `Project: ${bundle.projectRoot}`,
      ];

      for (const [index, note] of bundle.notes.entries()) {
        lines.push('');
        lines.push(`Feedback ${index + 1} (${formatLocation(note)}):`);
        lines.push('Quoted selection:');
        lines.push(quoteBlock(note.quote));
        lines.push('Feedback:');
        lines.push(note.feedback);
      }

      sections.push(lines.join('\n'));
    }
  }

  if (parsed.errors.length > 0) {
    sections.push(
      [
        'Malformed inbox lines were skipped:',
        ...parsed.errors.map(
          (error) => `Malformed line ${error.line}: ${error.message}\n${error.content}`,
        ),
      ].join('\n'),
    );
  }

  return sections.join('\n\n---\n\n');
}

/**
 * Retention: the filesystem side of `retention.ts`.
 *
 * The rule lives there; this is the part that walks `~/.pi/emacs-feedback`,
 * asks the OS which descriptors belong to processes that still exist, and
 * removes what the rule condemned. It runs at most once a day (see
 * `SWEEP_INTERVAL_MS` and the `.last-sweep` state file), in the background of
 * `session_start`, and on demand from `/emacs-feedback-cleanup`.
 */

/** How often a real sweep runs on its own; the manual command ignores it. */
export const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** A descriptor is a few hundred bytes; a larger file is not read for its pid. */
const MAX_DESCRIPTOR_BYTES = 64 * 1024;

/**
 * Self-rotating state file — one JSON object, rewritten by every real sweep, so
 * the once-a-day gate cannot itself accumulate. It is a dot file, which is also
 * how the sweep tells its own bookkeeping (and a writer's temp file) apart from
 * session residue.
 */
const SWEEP_STATE_FILE = '.last-sweep';

export type SweepEntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface SweepEntryStat {
  size: number;
  modifiedAt: number;
  kind: SweepEntryKind;
}

/**
 * The filesystem the sweep needs, injectable so a test can hand it a refusal or
 * a race: a file the rule condemned that `unlink` will not remove, a name
 * `readdir` would never really return, a pid that is live for the sake of the
 * scenario. Never make a real process signal here.
 */
export interface SweepFileOperations {
  readNames(dir: string): Promise<string[]>;
  /** `lstat`, never `stat`: a symlink must be reported as one and left alone. */
  stat(filePath: string): Promise<SweepEntryStat>;
  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, data: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
}

const sweepFileOperations: SweepFileOperations = {
  async readNames(dir) {
    return readdir(dir);
  },
  async stat(filePath) {
    const info = await lstat(filePath);
    const kind: SweepEntryKind = info.isSymbolicLink()
      ? 'symlink'
      : info.isFile()
        ? 'file'
        : info.isDirectory()
          ? 'directory'
          : 'other';
    return { size: info.size, modifiedAt: info.mtimeMs, kind };
  },
  async readFile(filePath) {
    return readFile(filePath, 'utf8');
  },
  async writeFile(filePath, data) {
    await writeFile(filePath, data, 'utf8');
  },
  async unlink(filePath) {
    await unlink(filePath);
  },
};

/**
 * Does `pid` name a process right now? `kill(pid, 0)` sends no signal: ESRCH
 * means there is no such process, EPERM means there is one belonging to someone
 * else, which counts as alive. Descriptors of a live Pi session are the whole
 * point of the pid field (see `pi-feedback--pid-live-p` on the Emacs side).
 */
export function isPidLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === 'EPERM';
  }
}

export interface SweepOptions {
  storage?: StoragePaths;
  /** Epoch milliseconds for "now", so a test (or a replay) sets the clock. */
  now?: number;
  /** Ignore the daily interval; this is what `/emacs-feedback-cleanup` does. */
  force?: boolean;
  /** Decide and report, delete nothing, rewrite no state. */
  dryRun?: boolean;
  pidLive?: (pid: number) => boolean;
  operations?: SweepFileOperations;
}

export interface SweepResult {
  /** False when the state file says a sweep already ran inside the interval. */
  ran: boolean;
  dryRun: boolean;
  /** The `now` this pass used, which is what the state file recorded. */
  ranAt: number;
  /** What the state file said before this pass, when there was one. */
  lastSweepAt: number | undefined;
  summary: SweepSummary;
  /** `readdir` names this module refuses to build a path from; empty in practice. */
  refused: string[];
  /** What the filesystem said no to after the rule said yes, and why. */
  errors: string[];
}

interface SweepCandidate {
  entry: SweepEntry;
  filePath: string;
}

function emptySweepSummary(): SweepSummary {
  return {
    deletedDescriptors: 0,
    deletedInboxes: 0,
    deletedBytes: 0,
    keptQueuedInboxes: 0,
    keptDescriptors: 0,
    keptOther: 0,
    archiveFiles: 0,
    archiveBytes: 0,
  };
}
function isMissing(error: unknown): boolean {
  return isNodeError(error) && error.code === 'ENOENT';
}

async function readLastSweepAt(
  operations: SweepFileOperations,
  statePath: string,
): Promise<number | undefined> {
  let text: string;
  try {
    text = await operations.readFile(statePath);
  } catch {
    return undefined; // Never swept, or the state file is unreadable: sweep.
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || typeof parsed.at !== 'number') return undefined;
    return Number.isFinite(parsed.at) && parsed.at >= 0 ? parsed.at : undefined;
  } catch {
    return undefined; // Garbage in the state file is not a reason to stop sweeping.
  }
}

/**
 * List one directory as rule inputs. The structural name check comes first and
 * reports: a name that could point outside the directory never has a path built
 * from it, which is the one way this sweep could damage something it was never
 * told about. Dot files after it, quietly — `.last-sweep` and a descriptor
 * writer's temp file are ours, not residue, and not worth a warning every sweep.
 */
async function collectCandidates(
  directory: SweepDirectory,
  dir: string,
  operations: SweepFileOperations,
  refused: string[],
  errors: string[],
): Promise<SweepCandidate[]> {
  const candidates: SweepCandidate[] = [];

  let names: string[];
  try {
    names = await operations.readNames(dir);
  } catch (error) {
    if (!isMissing(error)) errors.push(`${directory}: ${errorMessage(error)}`);
    return candidates; // A missing directory is the normal empty case.
  }

  for (const name of [...names].sort()) {
    if (!isPathSafeName(name)) {
      refused.push(`${directory}/${name}`);
      continue;
    }
    if (name.startsWith('.')) continue;

    const filePath = path.join(dir, name);
    let info: SweepEntryStat;
    try {
      info = await operations.stat(filePath);
    } catch (error) {
      if (!isMissing(error)) errors.push(`${directory}/${name}: ${errorMessage(error)}`);
      continue; // Raced away between readdir and stat.
    }

    if (info.kind === 'symlink') {
      candidates.push({
        entry: { directory, name, size: 0, modifiedAt: info.modifiedAt, isSymbolicLink: true },
        filePath,
      });
      continue;
    }
    // Directories are structure, not residue: the archive lives in one.
    if (info.kind !== 'file') continue;

    candidates.push({
      entry: { directory, name, size: info.size, modifiedAt: info.modifiedAt },
      filePath,
    });
  }

  return candidates;
}

/**
 * The `pid` of a descriptor, or nothing when the file cannot answer. A missing
 * pid makes the rule keep the file, which is the right way to fail: a descriptor
 * this module cannot read is not a descriptor it should delete.
 */
async function readDescriptorPid(
  candidate: SweepCandidate,
  operations: SweepFileOperations,
): Promise<number | undefined> {
  const { size } = candidate.entry;
  if (size <= 0 || size > MAX_DESCRIPTOR_BYTES) return undefined;

  let data: unknown;
  try {
    data = JSON.parse(await operations.readFile(candidate.filePath));
  } catch {
    return undefined;
  }

  if (!isRecord(data) || typeof data.pid !== 'number') return undefined;
  return Number.isInteger(data.pid) && data.pid > 0 ? data.pid : undefined;
}

/**
 * Archive contents for the report only — `archive/<sessionId>/<bundleId>.json`,
 * one level down. The sweep never deletes an archive file, but its size is the
 * one number that says when the archive needs a rule of its own.
 */
async function collectArchiveEntries(
  archiveDir: string,
  operations: SweepFileOperations,
  errors: string[],
): Promise<SweepEntry[]> {
  const entries: SweepEntry[] = [];

  let sessionIds: string[];
  try {
    sessionIds = await operations.readNames(archiveDir);
  } catch (error) {
    if (!isMissing(error)) errors.push(`archive: ${errorMessage(error)}`);
    return entries;
  }

  for (const sessionId of [...sessionIds].sort()) {
    if (!isSweepableName(sessionId)) continue;

    let bundleNames: string[];
    try {
      bundleNames = await operations.readNames(path.join(archiveDir, sessionId));
    } catch (error) {
      if (!isMissing(error)) errors.push(`archive/${sessionId}: ${errorMessage(error)}`);
      continue;
    }

    for (const bundleName of [...bundleNames].sort()) {
      if (!isSweepableName(bundleName)) continue;
      try {
        const info = await operations.stat(path.join(archiveDir, sessionId, bundleName));
        if (info.kind !== 'file') continue;
        entries.push({
          directory: 'archive',
          name: bundleName,
          size: info.size,
          modifiedAt: info.modifiedAt,
        });
      } catch (error) {
        if (!isMissing(error)) errors.push(`archive/${sessionId}/${bundleName}: ${errorMessage(error)}`);
      }
    }
  }

  return entries;
}

/**
 * One retention pass over `~/.pi/emacs-feedback`. Deletes nothing it has not
 * been told to keep (see `retention.ts`), and reports what it did.
 *
 * Never throws for a storage problem — a missing directory, an unreadable file
 * or a refused unlink lands in `errors`, because this runs in the background of
 * `session_start` and a broken storage tree must not fail the session. It can
 * still reject if the injected `operations` throws something unexpected, which
 * is why callers also catch.
 */
export async function sweepStaleStorage(options: SweepOptions = {}): Promise<SweepResult> {
  const storage = options.storage ?? storagePaths();
  const now = options.now ?? Date.now();
  const operations = options.operations ?? sweepFileOperations;
  const pidLive = options.pidLive ?? isPidLive;
  const dryRun = options.dryRun === true;
  const refused: string[] = [];
  const errors: string[] = [];

  const statePath = path.join(storage.baseDir, SWEEP_STATE_FILE);
  const lastSweepAt = await readLastSweepAt(operations, statePath);
  if (!dryRun && !options.force && lastSweepAt !== undefined && now - lastSweepAt < SWEEP_INTERVAL_MS) {
    return { ran: false, dryRun, ranAt: now, lastSweepAt, summary: emptySweepSummary(), refused, errors };
  }

  const [descriptors, inboxes, archive] = await Promise.all([
    collectCandidates('sessions', storage.sessionsDir, operations, refused, errors),
    collectCandidates('inbox', storage.inboxDir, operations, refused, errors),
    collectArchiveEntries(storage.archiveDir, operations, errors),
  ]);

  for (const candidate of descriptors) {
    candidate.entry.pid = await readDescriptorPid(candidate, operations);
  }

  const livePids = new Set<number>();
  for (const { entry } of descriptors) {
    const { pid } = entry;
    if (pid === undefined || livePids.has(pid)) continue;
    // A probe that cannot answer leaves the pid live, which keeps both files.
    let live = true;
    try {
      live = pidLive(pid);
    } catch {
      live = true;
    }
    if (live) livePids.add(pid);
  }

  const entries: SweepEntry[] = [
    ...descriptors.map((candidate) => candidate.entry),
    ...inboxes.map((candidate) => candidate.entry),
    ...archive,
  ];
  const decisions = decideSweep(entries, {
    now,
    livePids,
    descriptorGraceMs: DESCRIPTOR_GRACE_MS,
    inboxIdleMs: INBOX_IDLE_MS,
  });

  if (!dryRun) {
    for (const candidate of [...descriptors, ...inboxes]) {
      const key = entryKey(candidate.entry);
      if (decisions.get(key)?.action !== 'delete') continue;

      try {
        await operations.unlink(candidate.filePath);
      } catch (error) {
        if (isMissing(error)) continue; // A concurrent sweep already removed it.
        // The rule asked, the filesystem refused: report what is really on disk.
        decisions.set(key, { action: 'keep', reason: `not removed: ${errorMessage(error)}` });
        errors.push(`${candidate.entry.directory}/${candidate.entry.name}: ${errorMessage(error)}`);
      }
    }
  }

  const summary = summarizeSweep(entries, decisions);

  // Recorded whenever the pass had anything to judge. An empty or missing tree
  // has no cost to remember, and writing the first file in a directory that may
  // not exist would report a failure nobody can act on.
  if (!dryRun && entries.length > 0) {
    try {
      await operations.writeFile(
        statePath,
        `${JSON.stringify({ at: now, removed: summary.deletedDescriptors + summary.deletedInboxes })}\n`,
      );
    } catch (error) {
      // Without the state file the next session sweeps again, which is wasteful
      // but safe; saying so beats silently sweeping on every start.
      errors.push(`${SWEEP_STATE_FILE}: ${errorMessage(error)}`);
    }
  }

  return { ran: true, dryRun, ranAt: now, lastSweepAt, summary, refused, errors };
}

/** Bytes as one short token, so the report stays a line even at a gigabyte. */
export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;

  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** A timestamp the report can print without a locale or a timezone dependency. */
export function formatSweepTimestamp(at: number): string {
  const date = new Date(at);
  return Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 16).replace('T', ' ')
    : 'unknown';
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * The sweep as one line, for the notice at `session_start` and for
 * `/emacs-feedback-cleanup`. A dry run says "would", because that is all a dry
 * run did, and the kept counts explain what the rule chose not to touch.
 */
export function formatSweepReport(result: SweepResult): string {
  const { summary } = result;

  if (!result.ran) {
    return `Emacs feedback retention: last swept ${formatSweepTimestamp(
      result.lastSweepAt ?? result.ranAt,
    )} UTC; it runs once a day, or now with /emacs-feedback-cleanup.`;
  }

  const kept = result.dryRun ? 'keeps' : 'kept';
  const parts = [
    result.dryRun ? 'Emacs feedback retention (dry run): would remove' : 'Emacs feedback retention: removed',
    ` ${plural(summary.deletedDescriptors, 'stale descriptor')} and`,
    ` ${plural(summary.deletedInboxes, 'empty inbox', 'empty inboxes')} (${formatByteCount(summary.deletedBytes)});`,
    ` ${kept} ${plural(summary.keptDescriptors, 'descriptor')} (live session, grace, or unreadable pid),`,
    ` ${plural(summary.keptQueuedInboxes, 'inbox', 'inboxes')} with queued feedback,`,
    ` ${plural(summary.keptOther, 'recent entry', 'recent entries')};`,
    ` archive: ${plural(summary.archiveFiles, 'file')} (${formatByteCount(summary.archiveBytes)}).`,
  ].join('');

  const notes = [];
  if (result.errors.length > 0) {
    // Name the first failure: "3 problems" alone would hide that the storage
    // tree is unwritable, which is the thing a reader can act on.
    notes.push(`${plural(result.errors.length, 'problem')}: ${result.errors[0]}`);
  }
  if (result.refused.length > 0) {
    notes.push(`${plural(result.refused.length, 'name')} refused`);
  }
  if (result.lastSweepAt !== undefined) {
    notes.push(`previous sweep ${formatSweepTimestamp(result.lastSweepAt)} UTC`);
  }

  return notes.length > 0 ? `${parts} ${notes.join('; ')}.` : parts;
}

export async function refreshStatus(
  ctx: CommandContextLike,
  descriptor: SessionDescriptor,
  _storage: StoragePaths,
): Promise<void> {
  const parsed = await readInbox(descriptor.inboxPath);
  const noteCount = countNotes(parsed.bundles);
  ctx.ui?.setStatus?.(STATUS_KEY, noteCount > 0 ? `emacs feedback ${noteCount}` : undefined);
}

export function registerCommands(
  pi: PiLike,
  getDescriptor: () => SessionDescriptor | undefined,
  storage: StoragePaths,
): void {
  const withDescriptor = async (
    ctx: CommandContextLike,
    callback: (descriptor: SessionDescriptor) => Promise<void>,
  ) => {
    const descriptor = getDescriptor();
    if (!descriptor) {
      await notify(pi, ctx, 'No active Emacs feedback session descriptor', 'error');
      return;
    }

    await callback(descriptor);
  };

  pi.registerCommand('emacs-feedback-address', {
    description: 'Ask the assistant to address queued Emacs feedback',
    handler: async (_args, ctx) => {
      await withDescriptor(ctx, async (descriptor) => {
        let parsed: ParsedInbox;
        try {
          parsed = await readInbox(descriptor.inboxPath);
        } catch (error) {
          await notify(pi, ctx, `Failed to read Emacs feedback inbox: ${errorMessage(error)}`, 'error');
          return;
        }

        const noteCount = countNotes(parsed.bundles);
        const noteLabel = noteCount === 1 ? 'note' : 'notes';
        if (noteCount === 0) {
          await notify(pi, ctx, 'No queued Emacs feedback to address', 'info');
          await refreshStatus(ctx, descriptor, storage);
          return;
        }

        // Bundles already in the session archive are never re-sent: a crash
        // between send and the old post-send cleanup would otherwise deliver
        // the same notes again on the next /emacs-feedback-address.
        let archivedIds: Set<string>;
        try {
          archivedIds = await readArchivedBundleIds(descriptor, storage);
        } catch (error) {
          await notify(pi, ctx, `Failed to read the Emacs feedback archive: ${errorMessage(error)}`, 'error');
          await refreshStatus(ctx, descriptor, storage);
          return;
        }
        const freshBundles = parsed.bundles.filter((bundle) => !archivedIds.has(bundle.bundleId));
        if (freshBundles.length === 0) {
          // Everything is already archived (e.g. a crash after archive, before
          // the inbox clear): the notes are preserved in the archive; just
          // clean up the stale inbox.
          try {
            await clearInbox(descriptor.inboxPath);
          } catch {
            // The archive is the source of truth; the stale inbox retries next address.
          }
          await notify(
            pi,
            ctx,
            `${noteCount} Emacs feedback ${noteLabel} were already sent and archived; the inbox was cleaned up.`,
            'info',
          );
          await refreshStatus(ctx, descriptor, storage);
          return;
        }

        // Archive before sending so a crash cannot double-send. An
        // unwritable archive still sends (as before) but warns — the notes
        // then exist only in the sent message.
        let archiveError: unknown;
        try {
          await archiveBundles(descriptor, freshBundles, storage);
        } catch (error) {
          archiveError = error;
        }

        const message = buildFeedbackMessage(freshBundles);
        try {
          if (ctx.isIdle()) {
            pi.sendUserMessage(message);
          } else {
            pi.sendUserMessage(message, { deliverAs: 'followUp' });
          }
        } catch (error) {
          if (archiveError === undefined) {
            try {
              // Roll the write-ahead archive back so the next address retries
              // the send instead of silently skipping these bundles.
              await removeArchivedBundles(descriptor, freshBundles, storage);
            } catch {
              // Leave the archive copy in place; the next address will skip it.
            }
          }
          await notify(pi, ctx, `Failed to send Emacs feedback: ${errorMessage(error)}`, 'error');
          await refreshStatus(ctx, descriptor, storage);
          return;
        }

        if (parsed.errors.length > 0) {
          await notify(
            pi,
            ctx,
            'Malformed inbox lines were discarded while sending Emacs feedback',
            'warning',
          );
        }

        try {
          await clearInbox(descriptor.inboxPath);
        } catch (clearError) {
          await notify(
            pi,
            ctx,
            `Sent Emacs feedback, but clearing the inbox failed: ${errorMessage(clearError)}. Already-sent bundles are skipped on the next address.`,
            'error',
          );
        }

        if (archiveError !== undefined) {
          await notify(
            pi,
            ctx,
            `Sent Emacs feedback, but archiving failed: ${errorMessage(archiveError)}. The notes now exist only in the sent message.`,
            'error',
          );
        }

        await refreshStatus(ctx, descriptor, storage);
      });
    },
  });

  pi.registerCommand('emacs-feedback-list', {
    description: 'Show queued Emacs feedback notes',
    handler: async (_args, ctx) => {
      await withDescriptor(ctx, async (descriptor) => {
        let parsed: ParsedInbox;
        try {
          parsed = await readInbox(descriptor.inboxPath);
        } catch (error) {
          await notify(pi, ctx, `Failed to read Emacs feedback inbox: ${errorMessage(error)}`, 'error');
          return;
        }

        let content = formatInboxSummary(parsed);
        // One line about what the storage tree is holding, from a pass that
        // deletes nothing: the notes are the point of this command, so a
        // retention report that cannot be produced stays quiet.
        try {
          content = `${content}\n\n${formatSweepReport(await sweepStaleStorage({ storage, dryRun: true }))}`;
        } catch {
          // Reported by /emacs-feedback-cleanup, which is where the numbers matter.
        }

        await sendDisplayMessage(pi, ctx, 'emacs-feedback-list', content);
        await refreshStatus(ctx, descriptor, storage);
      });
    },
  });

  pi.registerCommand('emacs-feedback-clear', {
    description: 'Clear queued Emacs feedback after confirmation',
    handler: async (_args, ctx) => {
      await withDescriptor(ctx, async (descriptor) => {
        let parsed: ParsedInbox;
        try {
          parsed = await readInbox(descriptor.inboxPath);
        } catch (error) {
          await notify(pi, ctx, `Failed to read Emacs feedback inbox: ${errorMessage(error)}`, 'error');
          return;
        }

        const noteCount = countNotes(parsed.bundles);
        if (noteCount === 0 && parsed.errors.length === 0) {
          await notify(pi, ctx, 'No queued Emacs feedback to clear', 'info');
          await refreshStatus(ctx, descriptor, storage);
          return;
        }

        if (ctx.ui?.confirm) {
          const noteLabel = noteCount === 1 ? 'note' : 'notes';
          const malformedLabel = parsed.errors.length === 1 ? 'malformed line' : 'malformed lines';
          const ok = await ctx.ui.confirm(
            'Clear queued Emacs feedback?',
            `Discard ${noteCount} feedback ${noteLabel} and ${parsed.errors.length} ${malformedLabel}?`,
          );
          if (!ok) return;
        }

        try {
          await clearInbox(descriptor.inboxPath);
        } catch (error) {
          await notify(pi, ctx, `Failed to clear Emacs feedback inbox: ${errorMessage(error)}`, 'error');
          return;
        }

        await notify(pi, ctx, 'Cleared queued Emacs feedback', 'info');
        await refreshStatus(ctx, descriptor, storage);
      });
    },
  });

  pi.registerCommand('emacs-feedback-cleanup', {
    description: 'Remove leftover descriptors and empty inboxes from dead sessions',
    handler: async (_args, ctx) => {
      // Storage-wide, so it works with no descriptor: the residue this removes is
      // mostly from sessions that are not running any more.
      let result: SweepResult;
      try {
        result = await sweepStaleStorage({ storage, force: true });
      } catch (error) {
        await notify(pi, ctx, `Emacs feedback cleanup failed: ${errorMessage(error)}`, 'error');
        return;
      }

      await notify(
        pi,
        ctx,
        formatSweepReport(result),
        result.errors.length > 0 ? 'warning' : 'info',
      );

      const descriptor = getDescriptor();
      if (descriptor) await refreshStatus(ctx, descriptor, storage);
    },
  });

  pi.registerCommand('emacs-feedback-help', {
    description: 'Show Emacs feedback workflow help',
    handler: async (_args, ctx) => {
      await sendDisplayMessage(pi, ctx, 'emacs-feedback-help', emacsFeedbackHelpText());
    },
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidLineRange(startLine: unknown, endLine: unknown): boolean {
  return (
    Number.isInteger(startLine) &&
    Number.isInteger(endLine) &&
    (startLine as number) >= 1 &&
    (endLine as number) >= (startLine as number)
  );
}

export function isFeedbackNote(value: unknown): value is FeedbackNote {
  return (
    isRecord(value) &&
    Number.isInteger(value.id) &&
    typeof value.file === 'string' &&
    typeof value.absoluteFile === 'string' &&
    isValidLineRange(value.startLine, value.endLine) &&
    typeof value.quote === 'string' &&
    typeof value.feedback === 'string' &&
    typeof value.createdAt === 'string' &&
    (!('source' in value) || value.source === 'diff') &&
    (!('lineSide' in value) ||
      value.lineSide === 'new' ||
      value.lineSide === 'old' ||
      value.lineSide === 'mixed') &&
    (!('location' in value) || typeof value.location === 'string') &&
    (!('hunkHeader' in value) || typeof value.hunkHeader === 'string')
  );
}

export function isFeedbackBundle(value: unknown): value is FeedbackBundle {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.bundleId === 'string' &&
    typeof value.projectRoot === 'string' &&
    typeof value.sentAt === 'string' &&
    value.source === 'emacs' &&
    Array.isArray(value.notes) &&
    value.notes.every(isFeedbackNote)
  );
}

function emacsFeedbackHelpText(): string {
  return [
    'Emacs feedback workflow',
    '',
    '1. Review Pi-authored source changes in Emacs.',
    '2. Select source regions or Magit/diff lines, then run M-x pi-feedback-add.',
    '3. Repeat for every anchored review note.',
    '4. Run M-x pi-feedback-send to append a bundle to this Pi session inbox.',
    '5. In Pi, run /emacs-feedback-address to ask the assistant to address queued notes.',
    '',
    'Commands',
    '- /emacs-feedback-address: send queued Emacs feedback to the assistant.',
    '- /emacs-feedback-list: display queued notes, malformed inbox lines, and a retention report.',
    '- /emacs-feedback-clear: discard queued inbox content.',
    '- /emacs-feedback-cleanup: remove stale session descriptors and empty inboxes now.',
    '- /emacs-feedback-help: show this help.',
    '',
    'Storage',
    '- ~/.pi/emacs-feedback/inbox holds bundles that were sent but not addressed yet.',
    '- ~/.pi/emacs-feedback/archive holds every bundle that was sent to the assistant.',
    '- Descriptors of sessions whose process is gone, and inboxes that hold nothing, are swept',
    '  once a day. A bundle that was never addressed is never deleted, at any age.',
    '',
    'V1 uses local JSONL files under ~/.pi/emacs-feedback and does not auto-trigger assistant turns from Emacs.',
  ].join('\n');
}

async function notify(
  pi: PiLike,
  ctx: CommandContextLike,
  message: string,
  type: NotifyType = 'info',
): Promise<void> {
  if (ctx.ui?.notify) {
    ctx.ui.notify(message, type);
    return;
  }

  await sendDisplayMessage(pi, ctx, 'emacs-feedback-notice', message);
}

async function sendDisplayMessage(
  pi: PiLike,
  ctx: CommandContextLike,
  customType: string,
  content: string,
): Promise<void> {
  if (pi.sendMessage) {
    await pi.sendMessage({ customType, content, display: true });
    return;
  }

  ctx.ui?.notify?.(content);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

export function registerSessionLifecycle(
  pi: SessionLifecyclePiLike,
  storage: StoragePaths,
  createOptions: CreateSessionDescriptorOptions = {},
  operations: DescriptorFileOperations = descriptorFileOperations,
): () => SessionDescriptor | undefined {
  let descriptor: SessionDescriptor | undefined;
  let pendingNameUpdates = Promise.resolve();
  const getDescriptor = () => descriptor;
  const supportsSessionName = typeof pi.getSessionName === 'function';

  pi.on('session_start', async (_event: unknown, ctx: CommandContextLike) => {
    let sessionName: string | undefined;
    if (supportsSessionName) {
      try {
        sessionName = pi.getSessionName?.();
      } catch (_error) {
        // Session registration remains available when the optional getter fails.
      }
    }

    // Key the descriptor by Pi's stable session id so a session switch,
    // resume, or reload recreates it with the SAME id — and therefore the
    // SAME inbox path — keeping queued notes reachable when the user returns
    // to the session. Random-UUID fallback for runtimes without the getter.
    let stableSessionId: string | undefined;
    try {
      stableSessionId = descriptorSessionId(ctx.sessionManager?.getSessionId?.());
    } catch (_error) {
      // A stale context can throw; the random fallback keeps registration alive.
    }

    try {
      descriptor = await createSessionDescriptor({
        ...createOptions,
        sessionId: createOptions.sessionId ?? stableSessionId,
        sessionName,
      });
      await refreshStatus(ctx, descriptor, storage);
    } catch (error) {
      await notify(
        pi,
        ctx,
        `Failed to register Emacs feedback session: ${errorMessage(error)}`,
        'error',
      );
    }

    // The daily retention pass, off the critical path: it removes the residue of
    // sessions that died without session_shutdown (see sweepStaleStorage), and
    // nothing here waits for it. It reports only when it changed something or
    // could not, so an ordinary start stays silent.
    void sweepStaleStorage({ storage })
      .then((result) => {
        if (!result.ran) return;
        const removed = result.summary.deletedDescriptors + result.summary.deletedInboxes;
        if (removed === 0 && result.errors.length === 0) return;
        return notify(
          pi,
          ctx,
          formatSweepReport(result),
          result.errors.length > 0 ? 'warning' : 'info',
        );
      })
      .catch(() => undefined);
  });

  if (supportsSessionName) {
    pi.on('session_info_changed', (event: unknown, ctx: CommandContextLike) => {
      const sessionName = isRecord(event) ? event.name : undefined;
      // Pi may invoke event handlers concurrently, so preserve invocation order explicitly.
      pendingNameUpdates = pendingNameUpdates
        .then(async () => {
          const descriptorToUpdate = descriptor;
          if (!descriptorToUpdate) return;

          try {
            const updated = await updateSessionDescriptorName(
              descriptorToUpdate,
              sessionName,
              storage,
              operations,
            );
            if (descriptor === descriptorToUpdate) {
              descriptor = updated;
            }
          } catch (error) {
            await notify(
              pi,
              ctx,
              `Failed to update Emacs feedback session name: ${errorMessage(error)}`,
              'error',
            );
          }
        })
        .catch(() => undefined);
      return pendingNameUpdates;
    });
  }

  pi.on('session_shutdown', async () => {
    await pendingNameUpdates.catch(() => undefined);
    if (!descriptor) return;
    const descriptorToRemove = descriptor;
    descriptor = undefined;
    // Remove only the session descriptor on shutdown, so Emacs no longer
    // matches this (no longer active) session. Inbox JSONL files may hold
    // unaddressed Emacs feedback, so they are kept until address/clear
    // truncates them. The descriptor itself is disposable: the next
    // session_start for the same stable session id recreates it pointing at
    // the same inbox (see descriptorSessionId).
    await removeSessionDescriptor(descriptorToRemove, storage).catch(() => undefined);
  });

  return getDescriptor;
}

export default function emacsFeedback(pi: ExtensionAPI): void {
  const storage = storagePaths();
  const lifecyclePi = pi as unknown as SessionLifecyclePiLike;
  const getDescriptor = registerSessionLifecycle(lifecyclePi, storage);
  registerCommands(lifecyclePi, getDescriptor, storage);
}
