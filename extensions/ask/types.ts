export interface OptionData {
	label: string;
	value: string;
	description?: string;
	recommended?: boolean;
}

export interface QuestionData {
	id: string;
	question: string;
	label: string;
	context?: string;
	multi?: boolean;
	options?: OptionData[];
}

export interface AnswerData {
	label?: string;
	value: string;
	description?: string;
	note?: string;
	custom?: boolean;
}

/**
 * What the questionnaire returns, and what the tool result is built from.
 *
 * Two kinds of note, neither of which is an answer: `note` is the user's note for
 * the whole ask — one text applying to every question — and `questionNotes` is keyed
 * by question id for notes attached to a single question without picking an option.
 * They are absent rather than empty, so a questionnaire with no notes serialises
 * exactly as it did before notes existed.
 */
export interface AskResult {
	answers: Record<string, AnswerData[]>;
	skipped: string[];
	unanswered: string[];
	note?: string;
	questionNotes?: Record<string, string>;
}

import type { AskConfig } from "./config.js";

type RawOption = string | (Omit<OptionData, "value"> & { value?: string });

export function normalizeOptions(raw: RawOption[] | undefined, questionId = "(unspecified)"): OptionData[] | undefined {
	if (!raw || raw.length === 0) return undefined;
	const seen = new Map<string, number>();
	return raw.map((o, index) => {
		const option = typeof o === "string" ? { label: o, value: o } : { ...o, value: o.value ?? o.label };
		const first = seen.get(option.value);
		if (first !== undefined) {
			throw new Error(`Question ${JSON.stringify(questionId)}: options ${first + 1} and ${index + 1} share a value. Give them distinct explicit values or distinct labels when omitting values.`);
		}
		seen.set(option.value, index);
		return option;
	});
}

/**
 * Default id for a question that has none: lowercase, trim, each run of
 * non-alphanumeric characters collapsed to one "-", leading and trailing "-"
 * stripped. So label "Pick a model" becomes "pick-a-model".
 */
export function slugFromLabel(label: string): string {
	return label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/**
 * The id a question will be keyed by. A present, non-empty id passes through
 * unchanged; anything else takes the slug of the label. A label with no
 * alphanumeric character yields an empty slug, which cannot key a result, so
 * it fails here with the label named.
 */
function resolveId(raw: any): string {
	if (typeof raw.id === "string" && raw.id.trim().length > 0) return raw.id;
	const slug = slugFromLabel(typeof raw.label === "string" ? raw.label : "");
	if (!slug) {
		throw new Error(`The label ${JSON.stringify(raw.label)} produces an empty id. Give the question an explicit id.`);
	}
	return slug;
}

export function normalizeQuestion(raw: any, config: AskConfig): QuestionData {
	const id = resolveId(raw);
	const q: QuestionData = {
		id,
		question: raw.question,
		label: raw.label,
		context: raw.context,
		options: normalizeOptions(raw.options, id),
	};
	if (raw.multi === false && config.enableSingleSelect) {
		q.multi = false;
	}
	if (!q.options && !config.enableFreeForm) {
		q.options = [{ label: "(no options)", value: "" }];
	}
	return q;
}

/**
 * Normalise every question, then reject duplicate final ids. Explicit ids count
 * for the check too, so an explicit "choice" colliding with a derived one fails
 * the same way. The error names the duplicated labels: silently suffixing would
 * key the result under a name nobody asked for.
 */
export function normalizeQuestions(raw: any, config: AskConfig): QuestionData[] {
	const arr = Array.isArray(raw) ? raw : [raw];
	const questions = arr.map((q: any) => normalizeQuestion(q, config));
	const seen = new Map<string, string[]>();
	for (const q of questions) {
		const labels = seen.get(q.id);
		if (labels) labels.push(q.label);
		else seen.set(q.id, [q.label]);
	}
	for (const [id, labels] of seen) {
		if (labels.length > 1) {
			const names = labels.map((l) => JSON.stringify(l)).join(" and ");
			throw new Error(`Questions ${names} share the id ${JSON.stringify(id)}. Give each question a distinct id.`);
		}
	}
	return questions;
}
