/**
 * One advisory cross-process file lock, generic over what it protects.
 *
 * The mechanics mirror `extensions/todos/store.ts` and
 * `extensions/coordinator/store.ts`, the two lock implementations this repo
 * already trusts, collapsed into one small reusable primitive:
 *
 * - **Create-exclusive acquire.** `O_CREAT | O_EXCL` (`wx`) makes acquisition a
 *   single atomic open; there is no check-then-create window to lose.
 * - **A crashed owner cannot wedge the file.** The lock carries the owner's pid;
 *   a pid the OS says is gone (`process.kill(pid, 0)` → `ESRCH`) is broken so
 *   the next writer proceeds.
 * - **A live owner is waited for, never robbed.** Retry with a bounded sleep
 *   loop up to `timeoutMs`, then throw `LockTimeoutError`. The timed-out lock
 *   stays on disk — it still belongs to its live owner.
 * - **Release always.** `finally` removes the lock even when `fn` throws.
 * - **No symlink following.** A lock path that is a symlink is refused
 *   (`LockSymlinkError`), so nobody can aim the lock — or its removal — at a
 *   file outside the store's directory.
 *
 * Synchronous on purpose: the files are tiny, the holder is short, and every
 * caller (Pi extension hooks, this repo's stores) is sync-friendly. The lock
 * is NOT reentrant — taking it twice in one process waits until its own
 * timeout — and the guarded region must not await.
 */

import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Retry cadence while a live owner holds the lock. */
const LOCK_RETRY_MS = 25;
/** Default wait for a live owner before giving up. */
const LOCK_TIMEOUT_MS = 5_000;

/** Thrown when the lock stays held by a live process past the timeout. */
export class LockTimeoutError extends Error {
	readonly lockPath: string;

	constructor(lockPath: string, timeoutMs: number, options?: ErrorOptions) {
		super(`Timed out after ${timeoutMs} ms waiting for lock: ${lockPath}`, options);
		this.name = "LockTimeoutError";
		this.lockPath = lockPath;
	}
}

/** Thrown when the lock path is a symlink; the symlink and its target are left alone. */
export class LockSymlinkError extends Error {
	readonly lockPath: string;

	constructor(lockPath: string, options?: ErrorOptions) {
		super(`Refusing to lock through a symlink: ${lockPath}`, options);
		this.name = "LockSymlinkError";
		this.lockPath = lockPath;
	}
}

/** Block this thread without busy-waiting; the acquire loop is synchronous. */
function sleepSync(ms: number): void {
	const waitSlot = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(waitSlot, 0, 0, ms);
}

/**
 * Dead ⇔ the OS says no such process (`ESRCH`). `EPERM` means the pid exists
 * under another user, so it counts as alive: stealing another user's lock is
 * not this primitive's call to make.
 */
function isPidDead(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/**
 * Read the owner pid from a lock file. Both shapes this repo writes are
 * accepted: JSON `{ "pid": …, "createdAt": … }` (coordinator) and a bare pid
 * (todos). Anything else returns null — an unparseable pid is treated as a
 * live owner and waited on, never stolen, because a half-written pid is not
 * evidence that its writer died.
 */
function parseLockPid(contents: string): number | null {
	const trimmed = contents.trim();
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		// A bare pid string is valid JSON (a number), not just a shape error:
		// accept the number itself as well as the `{ pid }` object.
		if (typeof parsed === "number") return Number.isInteger(parsed) ? parsed : null;
		if (parsed && typeof parsed === "object") {
			const pid = (parsed as { pid?: unknown }).pid;
			return typeof pid === "number" ? pid : null;
		}
		return null;
	} catch {
		const asNumber = Number.parseInt(trimmed, 10);
		return Number.isInteger(asNumber) ? asNumber : null;
	}
}

/** True when `error` reports a symlink where we tried to open exclusively. */
function isSymlinkError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === "ELOOP";
}

/** True when `path` itself is a symlink (lstat: never follows the link). */
function isSymlinkPath(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * `O_NOFOLLOW` makes the exclusive open itself refuse a symlink. It is kept
 * as defence in depth only: measured on macOS, an `O_CREAT | O_EXCL` open
 * through `O_NOFOLLOW` reports **EEXIST** for a symlink, not ELOOP, so the
 * contended branch must lstat before it trusts anything — the pid read
 * follows links, and its ENOENT through a dangling link once powered an
 * endless steal-and-retry spin. The lstat check is the real gate; the
 * platforms this repo runs on (macOS, Linux) all define `O_NOFOLLOW`.
 */
const NOFOLLOW: number = constants.O_NOFOLLOW ?? 0;

/**
 * Run `fn` as the only holder of `lockPath`, then release.
 *
 * @param lockPath path of the lock file to own (conventionally `<target>.lock`).
 *   Its parent directory is created on demand.
 * @param fn work to run while holding the lock. Synchronous; must not await.
 * @param opts.timeoutMs how long to wait for a live owner (default 5000 ms).
 * @returns whatever `fn` returns.
 * @throws LockTimeoutError when a live owner still holds the lock at the
 *   deadline; LockSymlinkError when `lockPath` is a symlink. The lock is
 *   released in `finally`, so a throwing `fn` never leaves it behind.
 */
export function withLock<T>(lockPath: string, fn: () => T, opts: { timeoutMs?: number } = {}): T {
	const timeoutMs = opts.timeoutMs ?? LOCK_TIMEOUT_MS;
	mkdirSync(dirname(lockPath), { recursive: true });

	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let fd: number | undefined;
		try {
			fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW);
			writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			break;
		} catch (error) {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// The open failed before a usable fd; nothing to clean.
				}
			}
			if (isSymlinkError(error)) throw new LockSymlinkError(lockPath, { cause: error });
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;

			// On macOS a symlinked path arrives here as EEXIST, not ELOOP. Ask
			// lstat before touching the path again: the pid read below follows
			// links, and its target is nobody's lock file.
			if (isSymlinkPath(lockPath)) throw new LockSymlinkError(lockPath);

			// Contended. Break only on proof of death: a pid the OS says is
			// gone. An unparseable pid, or a read that fails for any reason
			// other than the file already being gone, keeps waiting — a
			// half-written lock is not evidence its writer died.
			try {
				const pid = parseLockPid(readFileSync(lockPath, "utf8"));
				if (pid !== null && isPidDead(pid)) unlinkSync(lockPath);
			} catch (readError) {
				if (isSymlinkError(readError)) throw new LockSymlinkError(lockPath, { cause: readError });
				// ENOENT: the lock vanished between the failed open and this
				// read — someone released. Anything else: treat as held.
			}
			// Retry — including after a break or a vanishing file — only while
			// the deadline still stands. Every loop path pays the deadline
			// check, so no condition, however pathological, outlives the
			// timeout.
			if (Date.now() >= deadline) throw new LockTimeoutError(lockPath, timeoutMs);
			sleepSync(LOCK_RETRY_MS);
		}
	}

	try {
		return fn();
	} finally {
		try {
			unlinkSync(lockPath);
		} catch (error) {
			// A lock removed underneath us is already released; anything else
			// is worth hearing about.
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
		}
	}
}
