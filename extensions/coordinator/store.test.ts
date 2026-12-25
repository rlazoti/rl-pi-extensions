import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	appendLog,
	CoordinatorStoreCorruptionError,
	countRunningChildren,
	createEmptyProjectState,
	enqueueMail,
	findConflictingWorktreeChild,
	getProjectPaths,
	hashFileSha256,
	listPendingMail,
	markMailDelivered,
	mutateProjectState,
	readProjectState,
	selectNextForSlot,
	withFileLock,
} from "./store.ts";
import type { ChildRecord, ProjectState } from "./types.ts";

function makeTempDir(prefix = "coord-store-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeChild(overrides: Partial<ChildRecord> & { name: string }): ChildRecord {
	const now = "2026-12-22T12:00:00.000Z";
	return {
		handoffPath: `/tmp/${overrides.name}.md`,
		handoffSha256: "abc",
		worktreePath: `/tmp/wt-${overrides.name}`,
		readOnly: false,
		baseSha: "0123456789abcdef0123456789abcdef01234567",
		level: "ask",
		maxRounds: 3,
		roundsUsed: 0,
		autoMessagesUsed: 0,
		seenFindingIds: [],
		status: "queued",
		sessionId: null,
		sessionFile: null,
		tmuxPaneId: null,
		tmuxWindowId: null,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

test("mutateProjectState creates, updates, and persists atomically", () => {
	const root = makeTempDir();
	try {
		const projDir = join(root, "proj-a");
		assert.equal(readProjectState(projDir), null);

		mutateProjectState(projDir, "proj-a", (state) => {
			state.children.w1 = makeChild({ name: "w1", status: "running" });
			return { state, result: undefined };
		});

		const loaded = readProjectState(projDir);
		assert.ok(loaded);
		assert.equal(loaded.projectName, "proj-a");
		assert.equal(loaded.children.w1?.status, "running");
		assert.equal(countRunningChildren(loaded), 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("stallFlaggedAt is an optional field that round-trips through the store untouched", () => {
	const root = makeTempDir();
	try {
		const projDir = join(root, "proj-stall");
		// Absent: an old record keeps no phantom field.
		mutateProjectState(projDir, "proj-stall", (state) => {
			state.children.w1 = makeChild({ name: "w1", status: "running" });
			return { state, result: undefined };
		});
		assert.equal("stallFlaggedAt" in (readProjectState(projDir)?.children.w1 ?? {}), false);

		// Present: a plain ISO string survives write, lock, re-read, and clone.
		mutateProjectState(projDir, "proj-stall", (state) => {
			const c = state.children.w1!;
			c.stallFlaggedAt = "2026-12-22T12:10:00.000Z";
			return { state, result: undefined };
		});
		assert.equal(readProjectState(projDir)?.children.w1?.stallFlaggedAt, "2026-12-22T12:10:00.000Z");
		const raw = readFileSync(join(projDir, ".coord", "project.json"), "utf8");
		assert.match(raw, /"stallFlaggedAt": "2026-12-22T12:10:00\.000Z"/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("corrupt project.json is preserved aside and throws CoordinatorStoreCorruptionError", () => {
	const root = makeTempDir();
	try {
		const projDir = join(root, "proj-corrupt");
		const paths = getProjectPaths(projDir);
		mkdirSync(paths.coordDir, { recursive: true });
		writeFileSync(paths.projectFile, "{ broken json", "utf8");

		let caught: unknown;
		try {
			readProjectState(projDir);
		} catch (err) {
			caught = err;
		}
		assert.ok(caught instanceof CoordinatorStoreCorruptionError);
		assert.equal(existsSync(paths.projectFile), false);
		assert.equal(readFileSync(caught.preservedPath, "utf8"), "{ broken json");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("withFileLock breaks a stale lock left by a dead pid", () => {
	const root = makeTempDir();
	try {
		const target = join(root, "project.json");
		const lockPath = `${target}.lock`;
		writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() }), "utf8");

		let ran = false;
		withFileLock(target, () => {
			ran = true;
		});
		assert.equal(ran, true);
		assert.equal(existsSync(lockPath), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("concurrent cross-process writers on project.json lose zero updates", async () => {
	const root = makeTempDir();
	try {
		const projDir = join(root, "concurrent");
		const script = join(root, "writer.mjs");
		const storeModule = join(process.cwd(), "extensions/coordinator/store.ts");
		writeFileSync(
			script,
			`
			import { mutateProjectState } from ${JSON.stringify(storeModule)};
			const projDir = process.argv[2];
			const tag = process.argv[3];
			for (let i = 0; i < 8; i++) {
				mutateProjectState(projDir, "concurrent", (state) => {
					const key = tag + "-" + i;
					state.children[key] = {
						name: key,
						handoffPath: "/tmp/h.md",
						handoffSha256: "x",
						worktreePath: "/tmp/w-" + key,
						readOnly: true,
						baseSha: "0".repeat(40),
						level: "ask",
						maxRounds: 3,
						roundsUsed: 0,
						autoMessagesUsed: 0,
						seenFindingIds: [],
						status: "queued",
						sessionId: null,
						sessionFile: null,
						tmuxPaneId: null,
						tmuxWindowId: null,
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
					};
					return { state, result: undefined };
				});
			}
			`,
			"utf8",
		);

		const runWorker = (tag: string) =>
			new Promise<void>((resolvePromise, reject) => {
				const child = spawn(process.execPath, [script, projDir, tag], { stdio: "inherit" });
				child.on("exit", (code) => {
					if (code === 0) resolvePromise();
					else reject(new Error(`worker ${tag} exited ${code}`));
				});
			});

		await Promise.all([runWorker("a"), runWorker("b"), runWorker("c")]);
		const finalState = readProjectState(projDir);
		assert.ok(finalState);
		assert.equal(Object.keys(finalState.children).length, 24);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("mailbox enqueue, list, and markMailDelivered move messages cleanly", () => {
	const root = makeTempDir();
	try {
		const projDir = join(root, "mail-proj");
		const m1 = enqueueMail(projDir, { kind: "report", from: "w1", to: "coordinator", body: "done 1" });
		const m2 = enqueueMail(projDir, { kind: "report", from: "w2", to: "coordinator", body: "done 2" });

		const pending = listPendingMail(projDir, "coordinator");
		assert.equal(pending.length, 2);
		assert.deepEqual(
			pending.map((p) => p.message.id),
			[m1.id, m2.id],
		);

		assert.equal(markMailDelivered(projDir, "coordinator", pending[0]!.fileName), true);
		assert.equal(markMailDelivered(projDir, "coordinator", pending[0]!.fileName), false);

		const after = listPendingMail(projDir, "coordinator");
		assert.equal(after.length, 1);
		assert.equal(after[0]!.message.id, m2.id);

		const deliveredFiles = readdirSync(join(getProjectPaths(projDir).mailDir, "coordinator", "delivered"));
		assert.equal(deliveredFiles.length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("appendLog writes valid JSONL lines and hashFileSha256 hashes content", () => {
	const root = makeTempDir();
	try {
		const projDir = join(root, "log-proj");
		const sample = join(root, "handoff.md");
		writeFileSync(sample, "hello handoff\n", "utf8");
		const h1 = hashFileSha256(sample);
		assert.equal(h1.length, 64);
		writeFileSync(sample, "changed handoff\n", "utf8");
		assert.notEqual(hashFileSha256(sample), h1);

		appendLog(projDir, { event: "child_started", actor: "coordinator", child: "w1" });
		appendLog(projDir, { event: "child_reported", actor: "w1", child: "w1" });
		const lines = readFileSync(getProjectPaths(projDir).logFile, "utf8").trim().split("\n");
		assert.equal(lines.length, 2);
		assert.equal(JSON.parse(lines[0]!).event, "child_started");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("findConflictingWorktreeChild blocks shared worktree when either child edits, allows read-only pair", () => {
	const state: ProjectState = createEmptyProjectState("p", "/tmp/p");
	state.children.rw = makeChild({ name: "rw", worktreePath: "/tmp/wt1", readOnly: false, status: "running" });
	state.children.ro = makeChild({ name: "ro", worktreePath: "/tmp/wt2", readOnly: true, status: "running" });
	state.children.closed = makeChild({ name: "closed", worktreePath: "/tmp/wt3", readOnly: false, status: "closed" });

	assert.equal(findConflictingWorktreeChild(state, "/tmp/wt1", false)?.name, "rw");
	assert.equal(findConflictingWorktreeChild(state, "/tmp/wt1", true)?.name, "rw");
	assert.equal(findConflictingWorktreeChild(state, "/tmp/wt2", true), null);
	assert.equal(findConflictingWorktreeChild(state, "/tmp/wt2", false)?.name, "ro");
	assert.equal(findConflictingWorktreeChild(state, "/tmp/wt3", false), null);
});

test("selectNextForSlot respects maxRunningChildren, pause, mail priority, and FIFO queue order", () => {
	const state: ProjectState = createEmptyProjectState("p", "/tmp/p");
	state.children.r1 = makeChild({ name: "r1", status: "running" });
	state.children.r2 = makeChild({ name: "r2", status: "running" });
	state.children.q1 = makeChild({ name: "q1", status: "queued", createdAt: "2026-12-22T10:00:00.000Z" });
	state.children.q2 = makeChild({ name: "q2", status: "queued", createdAt: "2026-12-22T09:00:00.000Z" });
	state.children.w1 = makeChild({ name: "w1", status: "done", updatedAt: "2026-12-22T11:00:00.000Z" });

	// At capacity (2/2): nobody selected
	assert.equal(selectNextForSlot(state, 2, new Map([["w1", 1]])), null);

	// Capacity 3, paused: nobody selected
	state.paused = true;
	assert.equal(selectNextForSlot(state, 3, new Map([["w1", 1]])), null);
	state.paused = false;

	// Capacity 3, w1 has pending mail: mail beats queued
	const pickMail = selectNextForSlot(state, 3, new Map([["w1", 1]]));
	assert.equal(pickMail?.kind, "mail");
	assert.equal(pickMail?.child.name, "w1");

	// Capacity 3, no pending mail: oldest queued (q2) wins
	const pickQueued = selectNextForSlot(state, 3, new Map());
	assert.equal(pickQueued?.kind, "queued");
	assert.equal(pickQueued?.child.name, "q2");
});
