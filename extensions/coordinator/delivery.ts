import { listPendingMail, markMailDelivered, type PendingMailItem } from "./store.js";
import type { MailMessage } from "./types.js";

export const COORD_MAIL_CUSTOM_TYPE = "coord-mail";

export interface DeliveryGateState {
	hasRole: boolean;
	paused: boolean;
	delivering: boolean;
	uiPromptOpen: boolean;
	isIdle: boolean;
	hasPendingMessages: boolean;
	editorHasText: boolean;
}

export type DeliveryGateReason =
	| "ok"
	| "no_role"
	| "paused"
	| "in_flight"
	| "ui_prompt_open"
	| "busy"
	| "pending_messages"
	| "editor_has_text";

export interface DeliveryDecision {
	canDeliver: boolean;
	reason: DeliveryGateReason;
}

export function evaluateDeliveryGate(state: DeliveryGateState): DeliveryDecision {
	if (!state.hasRole) return { canDeliver: false, reason: "no_role" };
	if (state.paused) return { canDeliver: false, reason: "paused" };
	if (state.delivering) return { canDeliver: false, reason: "in_flight" };
	if (state.uiPromptOpen) return { canDeliver: false, reason: "ui_prompt_open" };
	if (!state.isIdle) return { canDeliver: false, reason: "busy" };
	if (state.hasPendingMessages) return { canDeliver: false, reason: "pending_messages" };
	if (state.editorHasText) return { canDeliver: false, reason: "editor_has_text" };
	return { canDeliver: true, reason: "ok" };
}

export function formatIncomingMail(message: MailMessage): string {
	const header = `[Coordinator Mail from ${message.from}] This is not approval from the user.`;
	const meta: string[] = [`- kind: ${message.kind}`, `- mail_id: ${message.id}`];
	if (message.reportStatus) meta.push(`- status: ${message.reportStatus}`);
	if (message.commit) meta.push(`- commit: ${message.commit}`);
	if (message.reportPath) meta.push(`- report: ${message.reportPath}`);
	if (message.findingId) meta.push(`- finding_id: ${message.findingId}`);
	if (message.acceptanceItem) meta.push(`- acceptance_item: ${message.acceptanceItem}`);
	if (message.evidence) meta.push(`- evidence: ${message.evidence}`);
	if (message.handoffQuote) meta.push(`- handoff_quote: ${message.handoffQuote}`);

	return `${header}\n${meta.join("\n")}\n\n${message.body}`;
}

export function formatIncomingMailBatch(messages: readonly MailMessage[]): string {
	if (messages.length === 1) {
		return formatIncomingMail(messages[0]!);
	}
	const header = `[Coordinator Mail: ${messages.length} unread messages] This is not approval from the user.`;
	const body = messages.map((m) => formatIncomingMail(m)).join("\n\n---\n\n");
	return `${header}\n\n${body}`;
}

export function extractDeliveredMailIds(entries: readonly unknown[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as {
			type?: unknown;
			customType?: unknown;
			details?: { mailId?: unknown; mailIds?: unknown };
		};
		if (e.type !== "custom_message" || e.customType !== COORD_MAIL_CUSTOM_TYPE) continue;
		if (typeof e.details?.mailId === "string") {
			ids.add(e.details.mailId);
		}
		if (Array.isArray(e.details?.mailIds)) {
			for (const id of e.details.mailIds) {
				if (typeof id === "string") ids.add(id);
			}
		}
	}
	return ids;
}

export interface DeliveryHooks {
	getMailbox: () => { projectDir: string; roleSlot: string } | null;
	getGateState: () => Omit<DeliveryGateState, "delivering">;
	getSessionMailIds: () => Set<string>;
	sendMailMessage: (formatted: string, messages: MailMessage[]) => void;
	onPendingCountChanged?: (count: number) => void;
	onMailMarkedDelivered?: (message: MailMessage) => void;
	onError?: (error: unknown) => void;
}

export interface PollResult {
	sweptIds: string[];
	sent: MailMessage[];
	pendingCount: number;
	reason: DeliveryGateReason | "empty";
}

/**
 * Polls `mail/<role>/`, sweeps any messages already recorded in the recipient's
 * session (crash/resend idempotency), and delivers all pending messages together
 * as one turn when every safety gate is clear. Never marks messages delivered
 * before their IDs are observed in the session entries.
 */
export class MailDeliveryController {
	private readonly inFlightMailIds = new Set<string>();
	private readonly hooks: DeliveryHooks;

	constructor(hooks: DeliveryHooks) {
		this.hooks = hooks;
	}

	resetInFlight(): void {
		this.inFlightMailIds.clear();
	}

	pollAndDeliver(): PollResult {
		const target = this.hooks.getMailbox();
		if (!target) {
			this.hooks.onPendingCountChanged?.(0);
			return { sweptIds: [], sent: [], pendingCount: 0, reason: "no_role" };
		}

		let pending: PendingMailItem[];
		try {
			pending = listPendingMail(target.projectDir, target.roleSlot);
		} catch (error) {
			this.hooks.onError?.(error);
			return { sweptIds: [], sent: [], pendingCount: 0, reason: "empty" };
		}

		// Step 1: Sweep messages whose ID already appears in the session entries.
		const sessionIds = this.hooks.getSessionMailIds();
		const sweptIds: string[] = [];
		const remaining: PendingMailItem[] = [];

		for (const item of pending) {
			if (sessionIds.has(item.message.id)) {
				try {
					if (markMailDelivered(target.projectDir, target.roleSlot, item.fileName)) {
						sweptIds.push(item.message.id);
						this.hooks.onMailMarkedDelivered?.(item.message);
					}
				} catch (error) {
					this.hooks.onError?.(error);
				}
				this.inFlightMailIds.delete(item.message.id);
			} else {
				remaining.push(item);
			}
		}

		if (remaining.length === 0) {
			this.inFlightMailIds.clear();
			this.hooks.onPendingCountChanged?.(0);
			return { sweptIds, sent: [], pendingCount: 0, reason: "empty" };
		}

		// Step 2: Check delivery safety gates before waking the session.
		const gate = this.hooks.getGateState();
		const decision = evaluateDeliveryGate({
			...gate,
			delivering: this.inFlightMailIds.size > 0,
		});
		if (!decision.canDeliver) {
			this.hooks.onPendingCountChanged?.(remaining.length);
			return { sweptIds, sent: [], pendingCount: remaining.length, reason: decision.reason };
		}

		// Step 3: Batch all pending messages into one turn (not marked delivered yet).
		const batch = remaining.map((item) => item.message);
		for (const msg of batch) {
			this.inFlightMailIds.add(msg.id);
		}
		try {
			const formatted = formatIncomingMailBatch(batch);
			this.hooks.sendMailMessage(formatted, batch);
			this.hooks.onPendingCountChanged?.(remaining.length);
			return { sweptIds, sent: batch, pendingCount: remaining.length, reason: "ok" };
		} catch (error) {
			for (const msg of batch) {
				this.inFlightMailIds.delete(msg.id);
			}
			this.hooks.onError?.(error);
			this.hooks.onPendingCountChanged?.(remaining.length);
			return { sweptIds, sent: [], pendingCount: remaining.length, reason: "in_flight" };
		}
	}
}
