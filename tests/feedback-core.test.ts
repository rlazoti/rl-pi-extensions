// feedback-core is the queue both /feedback-* components share. The component
// suites (tmux-feedback, rex-feedback) exercise it through their factories;
// this file pins what only the shared module can show: the parameters that
// keep the two components distinct over one rule set.
import assert from "node:assert/strict";
import test from "node:test";
import {
	buildFeedbackMessage,
	formatNoteOption,
	isFeedbackNote,
	noteActionTitle,
	normalizeQuote,
	reconstructFeedbackState,
	truncate,
	type FeedbackNote,
} from "../extensions/feedback-core.ts";

function makeNote(overrides: Partial<FeedbackNote> = {}): FeedbackNote {
	return {
		id: 1,
		quote: "the selected line",
		feedback: "please fix this",
		createdAt: "2026-12-17T00:00:00.000Z",
		...overrides,
	};
}

function snapshotEntry(notes: FeedbackNote[], nextId: number, customType: string) {
	return { type: "custom", customType, data: { action: "snapshot", notes, nextId } };
}

test("reconstructFeedbackState: each customType reads only its own snapshots", () => {
	const rexNote = makeNote({ id: 3, feedback: "rex work" });
	const tmuxNote = makeNote({ id: 9, feedback: "tmux work" });
	const branch = [
		snapshotEntry([tmuxNote], 10, "tmux-feedback"),
		snapshotEntry([rexNote], 4, "rex-feedback"),
	];
	assert.deepEqual(
		reconstructFeedbackState(branch, "rex-feedback").notes.map((n) => n.id),
		[3],
	);
	assert.deepEqual(
		reconstructFeedbackState(branch, "tmux-feedback").notes.map((n) => n.id),
		[9],
	);
});

test("reconstructFeedbackState: an unknown customType reads an empty queue, never junk", () => {
	const branch = [snapshotEntry([makeNote()], 2, "rex-feedback")];
	assert.deepEqual(reconstructFeedbackState(branch, "some-other"), { notes: [], nextId: 1 });
});

test("buildFeedbackMessage: the source label is the only difference between the two headers", () => {
	const notes = [makeNote()];
	assert.ok(buildFeedbackMessage(notes, "tmux scrollback").startsWith("I captured inline feedback from tmux scrollback (1 note)."));
	assert.ok(buildFeedbackMessage(notes, "Rex scrollback").startsWith("I captured inline feedback from Rex scrollback (1 note)."));
});

test("buildFeedbackMessage: quotes stay block-quoted and feedback is trimmed", () => {
	const message = buildFeedbackMessage([makeNote({ quote: "a\nb", feedback: "  padded\n" })], "Rex scrollback");
	assert.ok(message.includes("> a\n> b"));
	assert.ok(message.endsWith("padded"));
});

test("noteActionTitle: each component names itself in the picker", () => {
	assert.ok(noteActionTitle("Tmux", makeNote()).startsWith("Tmux feedback #1:"));
	assert.ok(noteActionTitle("Rex", makeNote()).startsWith("Rex feedback #1:"));
});

test("formatNoteOption: one line with feedback before quote", () => {
	const option = formatNoteOption(makeNote({ feedback: "fix\nthis", quote: "quoted\nwords" }));
	assert.equal(option, "#1 · fix this — “quoted words”");
});

test("normalizeQuote: CRLF becomes LF, outer whitespace goes", () => {
	assert.equal(normalizeQuote(" a\r\nb\r\n "), "a\nb");
});

test("truncate: at most maxChars, ellipsis marks the cut", () => {
	assert.equal(truncate("short", 10), "short");
	assert.equal(truncate("abcdefghij", 5), "abcd…");
	assert.equal(truncate("abcdefghij", 5).length, 5);
});

test("isFeedbackNote: only integer ids above zero and three strings", () => {
	assert.equal(isFeedbackNote(makeNote()), true);
	assert.equal(isFeedbackNote(makeNote({ id: 0 })), false);
	assert.equal(isFeedbackNote(makeNote({ id: 1.5 })), false);
	assert.equal(isFeedbackNote(makeNote({ createdAt: 42 as unknown as string })), false);
	assert.equal(isFeedbackNote(null), false);
});
