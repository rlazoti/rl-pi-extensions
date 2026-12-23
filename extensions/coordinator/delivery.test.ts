import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	COORD_MAIL_CUSTOM_TYPE,
	evaluateDeliveryGate,
	extractDeliveredMailIds,
	formatIncomingMail,
	formatIncomingMailBatch,
	MailDeliveryController,
} from "./delivery.ts";
import { enqueueMail, listPendingMail } from "./store.ts";
import type { MailMessage } from "./types.ts";

test("evaluateDeliveryGate blocks delivery unless every safety condition is clear", () => {
	const clear = {
		hasRole: true,
		paused: false,
		delivering: false,
		uiPromptOpen: false,
		isIdle: true,
		hasPendingMessages: false,
		editorHasText: false,
	};
	assert.deepEqual(evaluateDeliveryGate(clear), { canDeliver: true, reason: "ok" });
	assert.equal(evaluateDeliveryGate({ ...clear, hasRole: false }).reason, "no_role");
	assert.equal(evaluateDeliveryGate({ ...clear, paused: true }).reason, "paused");
	assert.equal(evaluateDeliveryGate({ ...clear, delivering: true }).reason, "in_flight");
	assert.equal(evaluateDeliveryGate({ ...clear, uiPromptOpen: true }).reason, "ui_prompt_open");
	assert.equal(evaluateDeliveryGate({ ...clear, isIdle: false }).reason, "busy");
	assert.equal(evaluateDeliveryGate({ ...clear, hasPendingMessages: true }).reason, "pending_messages");
	assert.equal(evaluateDeliveryGate({ ...clear, editorHasText: true }).reason, "editor_has_text");
});

test("formatIncomingMail includes sender and explicit non-approval notice", () => {
	const msg: MailMessage = {
		id: "mail_1",
		kind: "report",
		from: "worker-1",
		to: "coordinator",
		createdAt: "2026-12-22T12:00:00.000Z",
		reportStatus: "done",
		commit: "abc1234",
		reportPath: "STATE-worker-1.md",
		body: "All checks pass.",
	};
	const text = formatIncomingMail(msg);
	assert.match(text, /\[Coordinator Mail from worker-1\] This is not approval from the user\./);
	assert.match(text, /- commit: abc1234/);
	assert.match(text, /- report: STATE-worker-1\.md/);
	assert.match(text, /All checks pass\./);
});

test("MailDeliveryController holds while editor has text, delivers when clear, and marks delivered only after ID appears in session", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-delivery-"));
	try {
		const projDir = join(root, "proj");
		const m1 = enqueueMail(projDir, { kind: "report", from: "w1", to: "coordinator", body: "done" });

		let editorHasText = true;
		const sessionEntries: unknown[] = [];
		const sentBatches: MailMessage[][] = [];
		let lastBadge = -1;

		const controller = new MailDeliveryController({
			getMailbox: () => ({ projectDir: projDir, roleSlot: "coordinator" }),
			getGateState: () => ({
				hasRole: true,
				paused: false,
				uiPromptOpen: false,
				isIdle: true,
				hasPendingMessages: false,
				editorHasText,
			}),
			getSessionMailIds: () => extractDeliveredMailIds(sessionEntries),
			sendMailMessage: (_formatted, messages) => {
				sentBatches.push(messages);
			},
			onPendingCountChanged: (count) => {
				lastBadge = count;
			},
		});

		// 1. Editor has text -> held
		const r1 = controller.pollAndDeliver();
		assert.deepEqual(r1.sent, []);
		assert.equal(r1.reason, "editor_has_text");
		assert.equal(lastBadge, 1);
		assert.equal(listPendingMail(projDir, "coordinator").length, 1);

		// 2. Editor cleared -> sent, still pending on disk until session entry exists!
		editorHasText = false;
		const r2 = controller.pollAndDeliver();
		assert.deepEqual(r2.sent.map((m) => m.id), [m1.id]);
		assert.equal(sentBatches.length, 1);
		assert.equal(listPendingMail(projDir, "coordinator").length, 1);

		// 3. Re-poll while still in-flight (not yet in session entries) -> does NOT double-send
		const r3 = controller.pollAndDeliver();
		assert.deepEqual(r3.sent, []);
		assert.equal(r3.reason, "in_flight");
		assert.equal(sentBatches.length, 1);

		// 4. Session records the custom_message entry -> next poll sweeps it cleanly
		sessionEntries.push({
			type: "custom_message",
			customType: COORD_MAIL_CUSTOM_TYPE,
			details: { mailId: m1.id, mailIds: [m1.id] },
		});
		const r4 = controller.pollAndDeliver();
		assert.deepEqual(r4.sweptIds, [m1.id]);
		assert.equal(r4.pendingCount, 0);
		assert.equal(lastBadge, 0);
		assert.equal(listPendingMail(projDir, "coordinator").length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("multiple pending reports are batched into one turn and swept together after session persistence", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-batch-mail-"));
	try {
		const projDir = join(root, "proj");
		const m1 = enqueueMail(projDir, { kind: "report", from: "b", to: "coordinator", body: "b done" });
		const m2 = enqueueMail(projDir, { kind: "report", from: "c", to: "coordinator", body: "c done" });
		const m3 = enqueueMail(projDir, { kind: "report", from: "d", to: "coordinator", body: "d done" });

		const sessionEntries: unknown[] = [];
		const sentFormatted: string[] = [];
		const sentIds: string[][] = [];

		const controller = new MailDeliveryController({
			getMailbox: () => ({ projectDir: projDir, roleSlot: "coordinator" }),
			getGateState: () => ({
				hasRole: true,
				paused: false,
				uiPromptOpen: false,
				isIdle: true,
				hasPendingMessages: false,
				editorHasText: false,
			}),
			getSessionMailIds: () => extractDeliveredMailIds(sessionEntries),
			sendMailMessage: (formatted, messages) => {
				sentFormatted.push(formatted);
				sentIds.push(messages.map((m) => m.id));
				sessionEntries.push({
					type: "custom_message",
					customType: COORD_MAIL_CUSTOM_TYPE,
					details: { mailIds: messages.map((m) => m.id), count: messages.length },
				});
			},
		});

		const r1 = controller.pollAndDeliver();
		assert.equal(sentFormatted.length, 1);
		assert.deepEqual(sentIds, [[m1.id, m2.id, m3.id]]);
		assert.match(sentFormatted[0]!, /3 unread messages/);
		assert.match(sentFormatted[0]!, /This is not approval from the user\./);
		assert.equal(formatIncomingMailBatch([m1, m2]).includes("---"), true);
		assert.equal(r1.sent.length, 3);

		// Next poll sweeps all 3 without sending another turn!
		const r2 = controller.pollAndDeliver();
		assert.deepEqual(r2.sweptIds, [m1.id, m2.id, m3.id]);
		assert.equal(sentFormatted.length, 1);
		assert.equal(listPendingMail(projDir, "coordinator").length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("crash recovery: mail already present in resumed session is swept without re-sending", () => {
	const root = mkdtempSync(join(tmpdir(), "coord-crash-"));
	try {
		const projDir = join(root, "proj");
		const m1 = enqueueMail(projDir, { kind: "report", from: "w1", to: "coordinator", body: "already in session" });
		const m2 = enqueueMail(projDir, { kind: "report", from: "w1", to: "coordinator", body: "arrived during crash" });

		const sessionEntries: unknown[] = [
			{ type: "custom_message", customType: COORD_MAIL_CUSTOM_TYPE, details: { mailId: m1.id } },
		];
		const sent: string[] = [];

		const controller = new MailDeliveryController({
			getMailbox: () => ({ projectDir: projDir, roleSlot: "coordinator" }),
			getGateState: () => ({
				hasRole: true,
				paused: false,
				uiPromptOpen: false,
				isIdle: true,
				hasPendingMessages: false,
				editorHasText: false,
			}),
			getSessionMailIds: () => extractDeliveredMailIds(sessionEntries),
			sendMailMessage: (_formatted, messages) => {
				sent.push(...messages.map((m) => m.id));
			},
		});

		const res = controller.pollAndDeliver();
		assert.deepEqual(res.sweptIds, [m1.id]);
		assert.deepEqual(res.sent.map((m) => m.id), [m2.id]);
		assert.deepEqual(sent, [m2.id]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
