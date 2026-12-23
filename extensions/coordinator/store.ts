import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
	ChildRecord,
	ChildStatus,
	LogEntry,
	MailMessage,
	ProjectState,
} from "./types.js";

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 15000;

export class CoordinatorStoreCorruptionError extends Error {
	readonly originalPath: string;
	readonly preservedPath: string;

	constructor(originalPath: string, preservedPath: string, options?: ErrorOptions) {
		super(`Coordinator store is corrupt; preserved at ${preservedPath}`, options);
		this.name = "CoordinatorStoreCorruptionError";
		this.originalPath = originalPath;
		this.preservedPath = preservedPath;
	}
}

export interface ProjectPaths {
	projectDir: string;
	coordDir: string;
	projectFile: string;
	mailDir: string;
	logFile: string;
}

export function getProjectPaths(projectDir: string): ProjectPaths {
	const root = resolve(projectDir);
	const coordDir = join(root, ".coord");
	return {
		projectDir: root,
		coordDir,
		projectFile: join(coordDir, "project.json"),
		mailDir: join(coordDir, "mail"),
		logFile: join(coordDir, "log.jsonl"),
	};
}

export function getMailboxDir(projectDir: string, roleSlot: string): string {
	return join(getProjectPaths(projectDir).mailDir, roleSlot);
}

function sleepSync(ms: number): void {
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, ms);
}

function isProcessRunning(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/**
 * Cross-process lockfile using O_EXCL (`wx`) with dead-PID stale lock recovery.
 */
export function withFileLock<T>(
	targetPath: string,
	fn: () => T,
	options: { timeoutMs?: number; staleMs?: number; retryMs?: number } = {},
): T {
	const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
	const staleMs = options.staleMs ?? STALE_LOCK_MS;
	const retryMs = options.retryMs ?? LOCK_RETRY_MS;
	const lockPath = `${targetPath}.lock`;
	mkdirSync(dirname(targetPath), { recursive: true });

	const deadline = Date.now() + timeoutMs;
	let acquired = false;

	while (!acquired) {
		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			acquired = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
				throw error;
			}

			let stole = false;
			try {
				const raw = readFileSync(lockPath, "utf8");
				let ownerPid: number | null = null;
				try {
					const parsed = JSON.parse(raw) as { pid?: unknown };
					if (typeof parsed.pid === "number") ownerPid = parsed.pid;
				} catch {
					const asNum = Number.parseInt(raw.trim(), 10);
					if (Number.isInteger(asNum)) ownerPid = asNum;
				}
				const stat = statSync(lockPath);
				const expired = Date.now() - stat.mtimeMs > staleMs;
				if ((ownerPid !== null && !isProcessRunning(ownerPid)) || expired) {
					unlinkSync(lockPath);
					stole = true;
				}
			} catch (inspectError) {
				if ((inspectError as NodeJS.ErrnoException)?.code === "ENOENT") {
					stole = true;
				}
			}

			if (stole) continue;
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for lock: ${lockPath}`);
			}
			sleepSync(retryMs);
		}
	}

	try {
		return fn();
	} finally {
		try {
			unlinkSync(lockPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
				throw error;
			}
		}
	}
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	const fd = openSync(tmpPath, "wx");
	try {
		writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmpPath, filePath);
}

export function hashFileSha256(filePath: string): string {
	const bytes = readFileSync(filePath);
	return createHash("sha256").update(bytes).digest("hex");
}

export function createEmptyProjectState(projectName: string, projectDir: string, now = new Date().toISOString()): ProjectState {
	return {
		version: 1,
		projectName,
		projectDir: resolve(projectDir),
		paused: false,
		coordinator: null,
		children: {},
		createdAt: now,
		updatedAt: now,
	};
}

function isValidProjectState(raw: unknown): raw is ProjectState {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const obj = raw as Record<string, unknown>;
	return (
		obj.version === 1 &&
		typeof obj.projectName === "string" &&
		typeof obj.projectDir === "string" &&
		typeof obj.paused === "boolean" &&
		typeof obj.children === "object" &&
		obj.children !== null &&
		!Array.isArray(obj.children)
	);
}

function preserveCorruptFile(filePath: string): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const dest = `${filePath}.corrupt-${stamp}-${randomBytes(3).toString("hex")}`;
	renameSync(filePath, dest);
	return dest;
}

export function readProjectState(projectDir: string): ProjectState | null {
	const { projectFile } = getProjectPaths(projectDir);
	let raw: string;
	try {
		raw = readFileSync(projectFile, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return null;
		}
		throw error;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const preserved = preserveCorruptFile(projectFile);
		throw new CoordinatorStoreCorruptionError(projectFile, preserved, { cause: error });
	}

	if (!isValidProjectState(parsed)) {
		const preserved = preserveCorruptFile(projectFile);
		throw new CoordinatorStoreCorruptionError(projectFile, preserved);
	}
	return parsed;
}

export function mutateProjectState<T>(
	projectDir: string,
	projectName: string,
	mutator: (state: ProjectState) => { state: ProjectState; result: T },
): T {
	const paths = getProjectPaths(projectDir);
	return withFileLock(paths.projectFile, () => {
		const existing = readProjectState(paths.projectDir) ?? createEmptyProjectState(projectName, paths.projectDir);
		const { state: next, result } = mutator(structuredClone(existing));
		next.updatedAt = new Date().toISOString();
		writeJsonAtomic(paths.projectFile, next);
		return result;
	});
}

export function appendLog(projectDir: string, entry: Omit<LogEntry, "ts"> & { ts?: string }): LogEntry {
	const { logFile } = getProjectPaths(projectDir);
	const full: LogEntry = {
		ts: entry.ts ?? new Date().toISOString(),
		event: entry.event,
		actor: entry.actor,
		...(entry.child ? { child: entry.child } : {}),
		...(entry.mailId ? { mailId: entry.mailId } : {}),
		...(entry.details ? { details: entry.details } : {}),
	};
	withFileLock(logFile, () => {
		mkdirSync(dirname(logFile), { recursive: true });
		appendFileSync(logFile, `${JSON.stringify(full)}\n`, "utf8");
	});
	return full;
}

export function generateMailId(): string {
	return `mail_${Date.now()}_${randomBytes(4).toString("hex")}`;
}

export function enqueueMail(
	projectDir: string,
	message: Omit<MailMessage, "id" | "createdAt"> & { id?: string; createdAt?: string },
): MailMessage {
	const full: MailMessage = {
		...message,
		id: message.id ?? generateMailId(),
		createdAt: message.createdAt ?? new Date().toISOString(),
	};
	const boxDir = getMailboxDir(projectDir, full.to);
	mkdirSync(boxDir, { recursive: true });
	const stamp = String(Date.now()).padStart(15, "0");
	const fileName = `${stamp}-${full.id}.json`;
	writeJsonAtomic(join(boxDir, fileName), full);
	return full;
}

export interface PendingMailItem {
	fileName: string;
	filePath: string;
	message: MailMessage;
}

export function listPendingMail(projectDir: string, roleSlot: string): PendingMailItem[] {
	const boxDir = getMailboxDir(projectDir, roleSlot);
	if (!existsSync(boxDir)) return [];

	const items: PendingMailItem[] = [];
	const names = readdirSync(boxDir)
		.filter((f) => f.endsWith(".json") && !f.includes(".tmp."))
		.sort();

	for (const fileName of names) {
		const filePath = join(boxDir, fileName);
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as MailMessage;
			if (parsed && typeof parsed.id === "string" && typeof parsed.body === "string") {
				items.push({ fileName, filePath, message: parsed });
			}
		} catch {
			// Skip unreadable or partial mail files; do not delete them.
		}
	}
	return items;
}

export function markMailDelivered(projectDir: string, roleSlot: string, fileName: string): boolean {
	const boxDir = getMailboxDir(projectDir, roleSlot);
	const src = join(boxDir, fileName);
	if (!existsSync(src)) return false;
	const doneDir = join(boxDir, "delivered");
	mkdirSync(doneDir, { recursive: true });
	try {
		renameSync(src, join(doneDir, fileName));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

// --- Pure scheduling & conflict rules ---

export function isActiveStatus(status: ChildStatus): boolean {
	return status !== "closed" && status !== "failed";
}

export function countRunningChildren(state: ProjectState): number {
	return Object.values(state.children).filter((c) => c.status === "running").length;
}

export function countQueuedChildren(state: ProjectState): number {
	return Object.values(state.children).filter((c) => c.status === "queued").length;
}

/**
 * Two active children cannot share a worktree if either one edits files.
 * Read-only children may share the same worktree.
 */
export function findConflictingWorktreeChild(
	state: ProjectState,
	worktreePath: string,
	readOnly: boolean,
	excludeChildName?: string,
): ChildRecord | null {
	const target = resolve(worktreePath);
	for (const child of Object.values(state.children)) {
		if (excludeChildName && child.name === excludeChildName) continue;
		if (!isActiveStatus(child.status)) continue;
		if (resolve(child.worktreePath) !== target) continue;
		if (!readOnly || !child.readOnly) {
			return child;
		}
	}
	return null;
}

export interface SlotCandidate {
	kind: "mail" | "queued";
	child: ChildRecord;
}

/**
 * Pick the next child to receive a free running slot:
 * 1. Children that are waiting/done/blocked with pending mail waiting for them (oldest pending mail first).
 * 2. Otherwise, the oldest approved queued child (by createdAt).
 */
export function selectNextForSlot(
	state: ProjectState,
	maxRunningChildren: number,
	pendingMailCountByChild: ReadonlyMap<string, number>,
): SlotCandidate | null {
	if (state.paused) return null;
	if (countRunningChildren(state) >= maxRunningChildren) return null;

	const waitingWithMail = Object.values(state.children)
		.filter(
			(c) =>
				(c.status === "waiting" || c.status === "done" || c.status === "blocked") &&
				(pendingMailCountByChild.get(c.name) ?? 0) > 0,
		)
		.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.name.localeCompare(b.name));

	if (waitingWithMail.length > 0) {
		return { kind: "mail", child: waitingWithMail[0]! };
	}

	const queued = Object.values(state.children)
		.filter((c) => c.status === "queued")
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));

	if (queued.length > 0) {
		return { kind: "queued", child: queued[0]! };
	}

	return null;
}
