/**
 * The generic locked store, tested against a real filesystem and real
 * concurrent processes — the way `extensions/todos/store.test.ts` and
 * `extensions/coordinator/store.test.ts` prove their stores, because a lock
 * that only met one thread never met anything.
 *
 * Each case is a rule the scheduled-tasks engine (and the next store to
 * reuse this) will lean on: a missing file is an empty store, not an error;
 * bytes this build cannot read are moved aside and reported, and a second
 * bad pass never overwrites the first preserved copy; every `mutate` re-reads
 * inside the lock, so a write that landed while we queued is visible to `fn`
 * — the concurrency test below goes red the moment that re-read is moved out
 * of the lock; a transaction that says `write: false` or throws changes not
 * one byte; and a directory standing where the store belongs is refused,
 * untouched.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

import { JsonArrayStore, StoreCorruptionError, nextFreeSlot } from "./store.ts";

const dirs: string[] = [];
beforeEach(() => {
	dirs.push(mkdtempSync(join(tmpdir(), "st-store-")));
});
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const dir = () => dirs[dirs.length - 1]!;
const at = (name: string) => join(dir(), name);

/** Store module as a URL a spawned plain-node helper can import. */
const storeModuleHref = new URL("./store.ts", import.meta.url).href;
/**
 * Helpers run bare node; this repo's resolve hook maps the store's
 * jiti-style `./lock.js` to `./lock.ts`, so spawn with the same `--import`
 * the suite itself uses.
 */
const registerHref = new URL("../../test-support/register.mjs", import.meta.url).href;

interface Rec {
	tag: string;
	seq: number;
}

const parseRecords = (data: unknown): Rec[] => {
	if (!Array.isArray(data)) throw new StoreCorruptionError("store must hold a JSON array");
	return data as Rec[];
};

const newStore = (name = "records.json") => new JsonArrayStore<Rec>({ filePath: at(name), parse: parseRecords });

function read(path: string): string {
	return readFileSync(path, "utf8");
}

function corruptFiles(): string[] {
	return readdirSync(dir()).filter((entry) => entry.includes(".corrupt-"));
}

describe("reading", () => {
	it("treats a missing file as an empty store and creates nothing", () => {
		const store = newStore();
		const loaded = store.load();
		assert.deepEqual(loaded.records, []);
		assert.equal(loaded.preservedTo, undefined);
		assert.equal(existsSync(store.filePath), false, "a read does not create the file");
	});

	it("creates its parent directory on demand", () => {
		const filePath = join(dir(), "nested", "deep", "records.json");
		const store = new JsonArrayStore<Rec>({ filePath, parse: parseRecords });
		assert.equal(store.filePath, filePath);
		store.mutate(() => ({ result: undefined, write: false }));
		assert.equal(existsSync(join(dir(), "nested", "deep")), true);
	});

	it("round-trips what it wrote: a second instance reads the first one's records", () => {
		const filePath = at("records.json");
		const first = new JsonArrayStore<Rec>({ filePath, parse: parseRecords });
		first.mutate((records) => {
			records.push({ tag: "a", seq: 1 });
			return { result: undefined, write: true };
		});

		const second = new JsonArrayStore<Rec>({ filePath, parse: parseRecords });
		assert.deepEqual(second.load().records, [{ tag: "a", seq: 1 }]);
	});

	it("writes exactly the records fn left behind", () => {
		const store = newStore();
		const written = store.mutate((records) => {
			records.push({ tag: "x", seq: 0 }, { tag: "y", seq: 1 });
			return { result: records.length, write: true };
		});
		assert.equal(written, 2);
		assert.deepEqual(JSON.parse(read(store.filePath)), [
			{ tag: "x", seq: 0 },
			{ tag: "y", seq: 1 },
		]);
		assert.equal(existsSync(`${store.filePath}.lock`), false, "mutate released its lock");
	});
});

describe("corrupt bytes", () => {
	it("preserves unparsable JSON aside and reports where", () => {
		const store = newStore();
		const original = "{ this is not json, but it is somebody's notes";
		writeFileSync(store.filePath, original, "utf8");

		const loaded = store.load();
		assert.deepEqual(loaded.records, [], "the reader gets empty records, never the bad bytes");
		assert.ok(loaded.preservedTo, "and says where the bytes went");
		assert.equal(read(loaded.preservedTo!), original);
		assert.equal(existsSync(store.filePath), false, "the corrupt file is not left where the next write would land");
		assert.equal(corruptFiles().length, 1);
	});

	it("preserves valid JSON whose shape parse rejects", () => {
		const store = newStore();
		const original = JSON.stringify({ hello: "valid json, wrong shape" });
		writeFileSync(store.filePath, original, "utf8");

		const loaded = store.load();
		assert.deepEqual(loaded.records, []);
		assert.ok(loaded.preservedTo);
		assert.equal(read(loaded.preservedTo!), original);
	});

	it("never overwrites a preserved record: the second bad pass takes the next free slot", () => {
		const store = newStore();
		writeFileSync(store.filePath, "first bad bytes", "utf8");
		const first = store.load();
		writeFileSync(store.filePath, "second bad bytes", "utf8");
		const second = store.load();

		assert.ok(first.preservedTo && second.preservedTo);
		assert.notEqual(first.preservedTo, second.preservedTo, "two distinct preserved files");
		const contents = new Set(corruptFiles().map((entry) => read(join(dir(), entry))));
		assert.deepEqual(contents, new Set(["first bad bytes", "second bad bytes"]), "both rounds' bytes survive");
	});

	it("counts free slots beside a taken name without touching the disk", () => {
		const taken = new Set(["/s.json.corrupt-100", "/s.json.corrupt-100-2"]);
		assert.equal(nextFreeSlot("/s.json", () => false), "/s.json");
		assert.equal(nextFreeSlot("/s.json.corrupt-100", (p) => taken.has(p)), "/s.json.corrupt-100-3");
	});
});

describe("mutate is a transaction", () => {
	it("re-reads inside the lock: a write that landed after our pre-lock read is visible to fn", () => {
		const store = newStore();
		store.mutate((records) => {
			records.push({ tag: "mine", seq: 1 });
			return { result: undefined, write: true };
		});

		// The pre-lock read, then an external writer moves the file, then the
		// transaction — if mutate wrote a snapshot instead of re-reading, fn
		// would see (and silently drop) only the first read.
		const before = store.load();
		assert.deepEqual(before.records, [{ tag: "mine", seq: 1 }]);
		writeFileSync(store.filePath, JSON.stringify([{ tag: "mine", seq: 1 }, { tag: "external", seq: 2 }]), "utf8");

		const seen = store.mutate((records) => ({ result: structuredClone(records), write: false }));
		assert.deepEqual(seen, [
			{ tag: "mine", seq: 1 },
			{ tag: "external", seq: 2 },
		]);
	});

	it("write:false leaves the file byte-identical", () => {
		const store = newStore();
		store.mutate((records) => {
			records.push({ tag: "kept", seq: 1 });
			return { result: undefined, write: true };
		});
		const bytesBefore = read(store.filePath);

		const result = store.mutate((records) => {
			records.push({ tag: "discarded", seq: 99 });
			return { result: records.length, write: false };
		});
		assert.equal(result, 2, "fn's result is still returned");
		assert.equal(read(store.filePath), bytesBefore, "write:false wrote nothing");
	});

	it("a throwing fn leaves the file byte-identical and the error propagates", () => {
		const store = newStore();
		store.mutate((records) => {
			records.push({ tag: "good", seq: 1 });
			return { result: undefined, write: true };
		});
		const bytesBefore = read(store.filePath);

		assert.throws(
			() =>
				store.mutate((records) => {
					records.push({ tag: "bad", seq: 2 });
					records.length = 0;
					throw new Error("rule rejected the write");
				}),
			/rule rejected the write/,
		);
		assert.equal(read(store.filePath), bytesBefore, "a rejected transaction is not half in the file");
		assert.equal(existsSync(`${store.filePath}.lock`), false, "and it released the lock anyway");
	});

	it("preserves corrupt bytes found inside the lock before fn starts from empty", () => {
		const store = newStore();
		writeFileSync(store.filePath, "not json at all", "utf8");

		const result = store.mutate((records) => {
			records.push({ tag: "fresh", seq: 1 });
			return { result: records.length, write: true };
		});
		assert.equal(result, 1);
		assert.deepEqual(JSON.parse(read(store.filePath)), [{ tag: "fresh", seq: 1 }]);
		assert.equal(corruptFiles().length, 1, "the unreadable bytes were moved aside, not merged");
	});
});

describe("concurrent writers across processes", () => {
	it("lose zero writes: 3 processes x 8 mutations land all 24 records", async () => {
		const filePath = at("records.json");
		const helper = at("push.mjs");
		writeFileSync(
			helper,
			`
			import { JsonArrayStore, StoreCorruptionError } from ${JSON.stringify(storeModuleHref)};
			const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
			const [filePath, tag] = process.argv.slice(2);
			const store = new JsonArrayStore({ filePath, parse: (data) => {
				if (!Array.isArray(data)) throw new StoreCorruptionError("not an array");
				return data;
			} });
			for (let i = 0; i < 8; i++) {
				// Sleep inside the section: with the re-read moved before the
				// lock, every blocked writer's stale snapshot then overwrites
				// what it waited for, and this test goes red.
				store.mutate((records) => {
					sleep(3);
					records.push({ tag, seq: i });
					return { result: null, write: true };
				});
			}
			`,
			"utf8",
		);

		const runWriter = (tag: string) =>
			new Promise<void>((resolvePromise, rejectPromise) => {
				const child = spawn(process.execPath, ["--import", registerHref, helper, filePath, tag], { stdio: "inherit" });
				child.on("error", rejectPromise);
				child.on("exit", (code) => {
					if (code === 0) resolvePromise();
					else rejectPromise(new Error(`writer ${tag} exited ${code}`));
				});
			});

		await Promise.all([runWriter("a"), runWriter("b"), runWriter("c")]);

		const records = JSON.parse(read(filePath)) as Rec[];
		assert.equal(records.length, 24, "no writer's snapshot overwrote another's work");
		const keys = new Set(records.map((record) => `${record.tag}-${record.seq}`));
		assert.equal(keys.size, 24, "and each record is present exactly once");
	});
});

describe("a directory where the store belongs", () => {
	it("is refused without touching the directory or its contents", () => {
		const filePath = at("records.json");
		mkdirSync(filePath);
		writeFileSync(join(filePath, "precious.txt"), "not a record set", "utf8");
		const options = { filePath, parse: parseRecords };

		assert.throws(() => new JsonArrayStore<Rec>(options), /directory/);

		// Same refusal when the directory appears after construction.
		const store = new JsonArrayStore<Rec>({ filePath: at("later.json"), parse: parseRecords });
		mkdirSync(at("later.json"));
		assert.throws(() => store.load(), /directory/);
		assert.throws(() => store.mutate(() => ({ result: undefined, write: true })), /directory/);

		assert.equal(read(join(filePath, "precious.txt")), "not a record set", "the human's bytes stand");
		assert.equal(corruptFiles().length, 0, "a directory is never renamed aside — it is not our file");
	});
});
