/**
 * A generic, locked, JSON-array file store.
 *
 * The durable core behind `scheduled-tasks`: several Pi processes may point at
 * one file, so every mutation is a transaction — lock, re-read, apply, replace
 * atomically — mirroring the mechanics `extensions/todos/store.ts` and
 * `extensions/coordinator/store.ts` already prove in this repo. The store is
 * generic over `T`: it knows the file is a JSON array and nothing else; what
 * one record means is the injected `parse` function's call.
 *
 * The rules that keep a store from losing work:
 *
 * - **Re-read inside the lock.** The snapshot taken before locking is never
 *   written back; a change another writer committed while we queued is visible
 *   to `fn`. This is the property the concurrency tests exist for.
 * - **A file this build cannot read is preserved, not deleted.** A parse or
 *   validation failure renames the bytes aside to `<file>.corrupt-<timestamp>`
 *   and says where they went. A taken name takes the next free slot beside it
 *   — preserved files are records, never slots to overwrite.
 * - **A rejected transaction changes nothing on disk.** The write happens only
 *   after `fn` returns asking for it, so a throwing `fn` leaves the file
 *   byte-identical to the bytes read inside the lock.
 * - **Replacement is atomic.** Same-directory temp file, fsync, rename; a crash
 *   mid-write leaves the old file or the new one, never half of either.
 *
 * Everything is synchronous, matching `withLock` in `./lock.js`: mutation is
 * an atomic call, so two `mutate` calls in one process cannot interleave
 * either, and no in-process queue is needed.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

import { withLock } from "./lock.js";

/** Thrown by a `parse` function for bytes that are not a valid record set. */
export class StoreCorruptionError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "StoreCorruptionError";
	}
}

/** Options for {@link JsonArrayStore}. */
export interface JsonArrayStoreOptions<T> {
	/** JSON file holding the array. Its parent directory is created on demand. */
	filePath: string;
	/**
	 * Validate and type the parsed JSON. Must return the records array or
	 * throw — `StoreCorruptionError` is the intended error — when `data` is
	 * not a usable array of `T`. The store treats any throw as corruption:
	 * the file is preserved aside rather than overwritten.
	 */
	parse: (data: unknown) => T[];
}

/** The result of {@link JsonArrayStore.load}. */
export interface LoadedRecords<T> {
	/** The records on disk; empty for a missing or preserved-aside file. */
	records: T[];
	/** Set when unreadable bytes were renamed aside; where they went. */
	preservedTo?: string;
}

/** The return of a {@link JsonArrayStore.mutate} callback. */
export interface MutationOutcome<R> {
	/** What `mutate` returns to its caller. */
	result: R;
	/** Whether the (possibly mutated) records replace the file. */
	write: boolean;
}

/**
 * First free path at or beside `base`: `base` itself when unused, else
 * `base-2`, `base-3`, … Exported because "never overwrite a preserved record"
 * is a rule worth testing on its own, with the filesystem stubbed out.
 */
export function nextFreeSlot(base: string, exists: (path: string) => boolean = existsSync): string {
	if (!exists(base)) return base;
	for (let slot = 2; ; slot++) {
		const candidate = `${base}-${slot}`;
		if (!exists(candidate)) return candidate;
	}
}

/** The store's refuse-a-directory error; the directory and its contents stay. */
class StoreDirectoryError extends Error {
	readonly filePath: string;

	constructor(filePath: string, options?: ErrorOptions) {
		super(`Store path is a directory, not a file: ${filePath}`, options);
		this.name = "StoreDirectoryError";
		this.filePath = filePath;
	}
}

function isNotFoundError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/**
 * Move `source` to a free `<base>.corrupt-<now>` slot without ever
 * overwriting what is already there. `link` + `unlink` is a same-directory
 * move that fails EEXIST instead of replacing, so two processes preserving
 * bytes in the same millisecond each land in their own slot; filesystems
 * without hard links fall back to a checked rename.
 */
function preserveAside(filePath: string): string {
	const target = nextFreeSlot(`${filePath}.corrupt-${Date.now()}`);
	try {
		linkSync(filePath, target);
		unlinkSync(filePath);
		return target;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EEXIST" || code === "ENOENT") {
			// Someone raced us into the slot (or the file vanished with the
			// lock held): re-pick and try the move again.
			return preserveAside(filePath);
		}
		// No hard links here; rename is the only move left. The free-slot
		// check above already ran, so the race window is a checked guess.
		renameSync(filePath, target);
		return target;
	}
}

/**
 * A JSON array on disk, read and mutated under `withLock`.
 *
 * `parse` is the only knowledge of the record shape; the file, the lock, and
 * the transaction mechanics are the same for every `T`.
 */
export class JsonArrayStore<T> {
	/** The JSON file this store owns. */
	readonly filePath: string;
	/** The lock path guarding it, by convention `<filePath>.lock`. */
	readonly lockPath: string;

	private readonly parse: (data: unknown) => T[];

	constructor(opts: JsonArrayStoreOptions<T>) {
		this.filePath = opts.filePath;
		this.lockPath = `${opts.filePath}.lock`;
		this.parse = opts.parse;
		mkdirSync(dirname(this.filePath), { recursive: true });
		// Fail early, before anything can be written, when a human put a
		// directory where the store belongs.
		if (this.isDirectory()) throw new StoreDirectoryError(this.filePath);
	}

	private isDirectory(): boolean {
		try {
			return lstatSync(this.filePath).isDirectory();
		} catch (error) {
			if (isNotFoundError(error)) return false;
			throw error;
		}
	}

	/**
	 * Read the current records. A missing file is an empty store. Bytes that
	 * cannot be parsed or that `parse` rejects are renamed aside to a
	 * `<file>.corrupt-<timestamp>` slot and reported through `preservedTo`;
	 * the reader gets empty records, never the bad bytes as records. A
	 * corruption that cannot be moved aside is thrown rather than papered
	 * over, because the next write would otherwise destroy it.
	 */
	load(): LoadedRecords<T> {
		if (this.isDirectory()) throw new StoreDirectoryError(this.filePath);
		let text: string;
		try {
			text = readFileSync(this.filePath, "utf8");
		} catch (error) {
			if (isNotFoundError(error)) return { records: [] };
			throw error;
		}
		try {
			return { records: this.parse(JSON.parse(text) as unknown) };
		} catch (cause) {
			const preservedTo = preserveAside(this.filePath);
			return { records: [], preservedTo };
		}
	}

	/** Replace the file atomically: same-dir temp, fsync, rename, dir fsync. */
	private save(records: T[]): void {
		const temporaryPath = join(
			dirname(this.filePath),
			`.${this.filePath.split("/").pop() ?? "store"}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
		);
		const payload = JSON.stringify(records, null, 2);
		const fd = openSync(temporaryPath, "wx");
		try {
			writeFileSync(fd, payload, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temporaryPath, this.filePath);
		try {
			const dirFd = openSync(dirname(this.filePath), "r");
			try {
				fsyncSync(dirFd);
			} finally {
				closeSync(dirFd);
			}
		} catch {
			// Directory fsync is unavailable on some platforms; the rename is
			// already atomic.
		}
	}

	/**
	 * Run one transaction: take the lock, re-read (the pre-lock state is never
	 * trusted), apply `fn`, and replace the file only when `fn` asks for it.
	 *
	 * `fn` receives the freshly read records and may mutate them in place.
	 * When `fn` throws, nothing is written — the file on disk stays
	 * byte-identical to the bytes read inside the lock — and the error
	 * propagates. If the file turned corrupt while unguarded, `fn` starts
	 * from empty records after the bytes were preserved aside.
	 */
	mutate<R>(fn: (records: T[]) => MutationOutcome<R>): R {
		return withLock(this.lockPath, () => {
			const { records } = this.load();
			const { result, write } = fn(records);
			if (write) this.save(records);
			return result;
		});
	}
}
