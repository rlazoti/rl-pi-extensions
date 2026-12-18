/**
 * feedback-core — the queue rules shared by the two /feedback-* components
 * (`tmux-feedback`, `rex-feedback`).
 *
 * Why this exists: the queue — note shape, snapshot reconstruction, option
 * formatting, the bundled message — was written once inside `tmux-feedback`.
 * A second reader with the same workflow is exactly the shape that drifted
 * silently before (`extensions/shell-command.ts`, guarded by
 * `tests/shared-parser.test.ts`): two copies, each correct about what it was
 * built to notice, wrong about the rest. So the rules live here, both
 * components call them, and `tests/feedback-shared.test.ts` refuses a local
 * redefinition.
 *
 * What stays per-component: the capture source (tmux buffer vs Rex
 * selection/clipboard), the custom-entry type, the status key, and every
 * string the component says about itself.
 */

export interface FeedbackNote {
	id: number;
	quote: string;
	feedback: string;
	createdAt: string;
}

export interface FeedbackState {
	notes: FeedbackNote[];
	nextId: number;
}

export const MAX_QUOTE_TITLE_CHARS = 72;
export const MAX_NOTE_FEEDBACK_SNIPPET_CHARS = 40;
export const MAX_NOTE_QUOTE_SNIPPET_CHARS = 48;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function isFeedbackNote(value: unknown): value is FeedbackNote {
	return (
		isRecord(value) &&
		typeof value.id === "number" &&
		Number.isInteger(value.id) &&
		value.id > 0 &&
		typeof value.quote === "string" &&
		typeof value.feedback === "string" &&
		typeof value.createdAt === "string"
	);
}

export function cloneNotes(notes: readonly FeedbackNote[]): FeedbackNote[] {
	return notes.map((note) => ({ ...note }));
}

function normalizeSnapshot(data: unknown): FeedbackState | undefined {
	if (!isRecord(data) || data.action !== "snapshot" || !Array.isArray(data.notes)) return undefined;

	const notes: FeedbackNote[] = [];
	const seenIds = new Set<number>();

	for (const value of data.notes) {
		if (!isFeedbackNote(value) || seenIds.has(value.id)) continue;
		seenIds.add(value.id);
		notes.push({ ...value });
	}

	const highestId = notes.reduce((max, note) => Math.max(max, note.id), 0);
	const requestedNextId =
		typeof data.nextId === "number" && Number.isInteger(data.nextId) && data.nextId > 0 ? data.nextId : 1;

	return {
		notes,
		nextId: Math.max(requestedNextId, highestId + 1),
	};
}

/** Rebuild the queue from the session branch. Only entries of `customType` count; the last valid snapshot wins. */
export function reconstructFeedbackState(branch: readonly unknown[], customType: string): FeedbackState {
	let state: FeedbackState = { notes: [], nextId: 1 };

	for (const entry of branch) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== customType) continue;
		const snapshot = normalizeSnapshot(entry.data);
		if (snapshot) state = snapshot;
	}

	return state;
}

export function normalizeQuote(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

export function singleLineSnippet(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function quoteBlock(text: string): string {
	return text
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");
}

export function notesMatch(left: FeedbackNote, right: FeedbackNote): boolean {
	return (
		left.id === right.id &&
		left.quote === right.quote &&
		left.feedback === right.feedback &&
		left.createdAt === right.createdAt
	);
}

export function formatNoteOption(note: FeedbackNote): string {
	const feedback = truncate(singleLineSnippet(note.feedback), MAX_NOTE_FEEDBACK_SNIPPET_CHARS);
	const quote = truncate(singleLineSnippet(note.quote), MAX_NOTE_QUOTE_SNIPPET_CHARS);
	return `#${note.id} · ${feedback} — “${quote}”`;
}

/** `appLabel` is how the component names itself in a picker title ("Tmux", "Rex"). */
export function noteActionTitle(appLabel: string, note: FeedbackNote): string {
	return `${appLabel} feedback #${note.id}: ${truncate(singleLineSnippet(note.quote), MAX_QUOTE_TITLE_CHARS)}`;
}

/** `sourceLabel` names where the selection came from ("tmux scrollback", "Rex scrollback"). */
export function buildFeedbackMessage(notes: readonly FeedbackNote[], sourceLabel: string): string {
	const noteLabel = notes.length === 1 ? "note" : "notes";
	const lines: string[] = [
		`I captured inline feedback from ${sourceLabel} (${notes.length} ${noteLabel}). Please address this feedback before continuing.`,
		"",
	];

	notes.forEach((note, index) => {
		lines.push(`Feedback ${index + 1} (note #${note.id}):`);
		lines.push("");
		lines.push("Quoted selection:");
		lines.push(quoteBlock(note.quote));
		lines.push("");
		lines.push("Feedback:");
		lines.push(note.feedback.trim());
		lines.push("");
	});

	return lines.join("\n").trimEnd();
}
