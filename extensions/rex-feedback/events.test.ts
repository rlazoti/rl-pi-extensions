import assert from "node:assert/strict";
import test from "node:test";
import { blobReadArgs, parseEventLine } from "./events.ts";

const OWN = "block:01a28678-f977-711d-9f27-64c33bf6ba0d";
const FOREIGN = "block:01a28631-bb13-7ead-bf7a-ea777c0b22e0";

/** Wrap like the live CLI does: session_event → block_event → named payload. */
function wrapped(blockId: string, name: string, payload: unknown): string {
	return JSON.stringify({
		type: "session_event",
		payload: {
			session_id: "session:01a28602",
			event: {
				type: "block_event",
				payload: { block_id: blockId, creator_name: "com.superlogical.terminal", name, payload },
			},
		},
	});
}

test("parseEventLine: own-block selection_copied with text is a selection", () => {
	const line = wrapped(OWN, "selection_copied", { text: "the selected words\nsecond line", bytes: 24 });
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection", text: "the selected words\nsecond line" });
});

test("parseEventLine: the Lua spelling of the name is accepted too", () => {
	const line = wrapped(OWN, "terminal.selection_copied", { text: "words" });
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection", text: "words" });
});

test("parseEventLine: a bare block_event (no session wrap) is accepted", () => {
	const line = JSON.stringify({
		type: "block_event",
		payload: { block_id: OWN, creator_name: "com.superlogical.terminal", name: "selection_copied", payload: { text: "x" } },
	});
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection", text: "x" });
});

test("parseEventLine: missing text with an id is a blob read", () => {
	const line = wrapped(OWN, "selection_copied", { id: 41, bytes: 400000 });
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection_blob", id: 41, bytes: 400000 });
});

test("parseEventLine: a blob event without bytes still names its id", () => {
	const line = wrapped(OWN, "selection_copied", { id: 7 });
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection_blob", id: 7, bytes: undefined });
});

test("parseEventLine: foreign-block selections are ignored", () => {
	const line = wrapped(FOREIGN, "selection_copied", { text: "not my pane" });
	assert.equal(parseEventLine(line, OWN), null);
});

test("parseEventLine: other own-block events are ignored", () => {
	assert.equal(parseEventLine(wrapped(OWN, "size_changed", { columns: 204, rows: 73 }), OWN), null);
	assert.equal(parseEventLine(wrapped(OWN, "title_changed", { title: "π" }), OWN), null);
});

test("parseEventLine: session-level events are ignored", () => {
	const line = JSON.stringify({
		type: "session_event",
		payload: { session_id: "session:01a28602", event: { type: "client_connected", payload: { client_id: "client:1" } } },
	});
	assert.equal(parseEventLine(line, OWN), null);
});

test("parseEventLine: malformed, empty and non-object lines return null — never throw", () => {
	for (const line of ["", "   ", "not json", "{", "[1,2]", '"a string"', "42", "null"]) {
		assert.equal(parseEventLine(line, OWN), null, `line ${JSON.stringify(line)} must parse to null`);
	}
});

test("parseEventLine: a selection with neither text nor a usable id is ignored", () => {
	assert.equal(parseEventLine(wrapped(OWN, "selection_copied", {}), OWN), null);
	assert.equal(parseEventLine(wrapped(OWN, "selection_copied", { text: null, id: 0 }), OWN), null);
	assert.equal(parseEventLine(wrapped(OWN, "selection_copied", { id: "7" }), OWN), null);
});

test("parseEventLine: an empty-string text is still a selection (the caller decides)", () => {
	const line = wrapped(OWN, "selection_copied", { text: "" });
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection", text: "" });
});

test("parseEventLine: unknown extra fields are ignored, not an error", () => {
	const line = wrapped(OWN, "selection_copied", { text: "keep", future_field: { deep: true } });
	assert.deepEqual(parseEventLine(line, OWN), { kind: "selection", text: "keep" });
});

test("blobReadArgs: first page names only the id; later pages add the byte offset", () => {
	assert.equal(blobReadArgs(7, 0), '{"id":7}');
	assert.equal(blobReadArgs(7, 49152), '{"id":7,"offset":49152}');
});
