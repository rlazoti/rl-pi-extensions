/**
 * rex-feedback / events — the pure half of the capture source: how a
 * `rex events --json` line is read.
 *
 * Shape (verified against a live Rex 1.0.1, API revision 31, 2026-12-17, and
 * https://www.superlogical.com/rex/docs/reference/events.md): a terminal event
 * arrives wrapped twice — `session_event` carries `payload.event`, a
 * `block_event`, whose `payload` carries `block_id`, `name` and the event's own
 * fields. Selection fields are `text`, `id`, `bytes`; `text` is absent when the
 * selection is too large, and `blob_read` with `id` then reads it.
 *
 * Live finding this file encodes: `terminal.selection_copied` did not fire for
 * any mouse copy on this machine (drag and double-click, Copy-on-selection on,
 * the copy itself confirmed on the clipboard; both the CLI stream and a
 * server-side `rex.on` handler stayed silent while other events flowed). The
 * parser is therefore opportunistic — it turns the event into a quote when a
 * future Rex sends it — and the clipboard is the primary capture path. See
 * README.md "Live measurement".
 */

export type RexCaptureEvent =
	| { kind: "selection"; text: string }
	| { kind: "selection_blob"; id: number; bytes?: number }
	| null;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Unwrap `session_event → block_event` (and a bare `block_event`) to the block event's payload. */
function unwrapBlockEvent(obj: unknown): Record<string, unknown> | null {
	if (!isRecord(obj)) return null;
	if (obj.type === "block_event" && isRecord(obj.payload)) return obj.payload;
	if (obj.type === "session_event" && isRecord(obj.payload) && isRecord(obj.payload.event)) {
		const event = obj.payload.event;
		if (event.type === "block_event" && isRecord(event.payload)) return event.payload;
	}
	return null;
}

/**
 * One JSONL line in, at most one capture event out. Returns null — "not ours,
 * not readable, not a selection" — for foreign blocks, other event names,
 * malformed JSON, and selections that carry neither text nor a blob id. The
 * caller must be able to feed this garbage lines without dying.
 */
export function parseEventLine(line: string, ownBlockId: string): RexCaptureEvent {
	const trimmed = line.trim();
	if (!trimmed) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}

	const blockEvent = unwrapBlockEvent(parsed);
	if (!blockEvent) return null;
	if (blockEvent.block_id !== ownBlockId) return null;
	// The CLI names a terminal event bare ("selection_copied"); Lua spells it
	// with the creator. Accept both so a shape change does not read as "no
	// selection happened".
	if (blockEvent.name !== "selection_copied" && blockEvent.name !== "terminal.selection_copied") {
		return null;
	}

	const payload = isRecord(blockEvent.payload) ? blockEvent.payload : {};
	if (typeof payload.text === "string") return { kind: "selection", text: payload.text };
	if (typeof payload.id === "number" && Number.isInteger(payload.id) && payload.id > 0) {
		return {
			kind: "selection_blob",
			id: payload.id,
			bytes: typeof payload.bytes === "number" ? payload.bytes : undefined,
		};
	}
	return null;
}

/** Body of a `blob_read` request for one selection id (arguments are a JSON object, `rex block call` style). */
export function blobReadArgs(id: number, offset: number): string {
	return JSON.stringify(offset > 0 ? { id, offset } : { id });
}
