import { scanShellCommand, splitShellCommand } from "../shell-command.js";

export interface RemoteWriteMatch {
	label: string;
	segment: string;
}

export const DEFAULT_GUARDED_COMMANDS: readonly string[] = [
	"git push",
	"gh pr create",
	"gh pr edit",
	"gh pr comment",
	"gh pr review",
	"gh pr merge",
	"gh pr close",
	"gh pr reopen",
	"gh pr ready",
	"gh pr draft",
	"gh issue create",
	"gh issue edit",
	"gh issue comment",
	"gh issue close",
	"gh issue reopen",
	"gh issue update",
];

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function baseName(word: string): string {
	const idx = word.lastIndexOf("/");
	return idx >= 0 ? word.slice(idx + 1) : word;
}

function unquoteWord(word: string): string {
	let out = "";
	let i = 0;
	while (i < word.length) {
		const ch = word[i]!;
		if (ch === "'") {
			const end = word.indexOf("'", i + 1);
			if (end < 0) {
				out += word.slice(i + 1);
				break;
			}
			out += word.slice(i + 1, end);
			i = end + 1;
		} else if (ch === '"') {
			i++;
			while (i < word.length && word[i] !== '"') {
				if (word[i] === "\\" && i + 1 < word.length) {
					out += word[i + 1];
					i += 2;
				} else {
					out += word[i];
					i++;
				}
			}
			if (i < word.length && word[i] === '"') i++;
		} else if (ch === "\\" && i + 1 < word.length) {
			out += word[i + 1];
			i += 2;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/**
 * Split one shell segment into words, stripping any trailing `#` comment and
 * skipping redirections. Quotes stay attached until `unquoteWord` decodes them.
 */
function tokenizeSegment(segment: string): string[] {
	const { quotedRanges: nonCode } = scanShellCommand(segment);
	const words: string[] = [];
	let i = 0;
	const n = segment.length;

	while (i < n) {
		while (i < n && (segment[i] === " " || segment[i] === "\t" || segment[i] === "\r")) i++;
		if (i >= n) break;

		if (segment[i] === "#") break;

		if (segment[i] === ">" || segment[i] === "<") {
			i++;
			if (i < n && (segment[i] === ">" || segment[i] === "&" || segment[i] === "<")) i++;
			while (i < n && (segment[i] === " " || segment[i] === "\t")) i++;
			while (i < n && segment[i] !== " " && segment[i] !== "\t" && segment[i] !== "\r") {
				const cov = nonCode.find(([s, e]) => i >= s && i < e);
				if (cov) i = cov[1];
				else i++;
			}
			continue;
		}

		const start = i;
		while (i < n) {
			const ch = segment[i]!;
			if (ch === " " || ch === "\t" || ch === "\r") break;
			if (ch === ">" || ch === "<") break;
			const cov = nonCode.find(([s, e]) => i >= s && i < e);
			if (cov) {
				i = cov[1];
				continue;
			}
			if (ch === "\\" && i + 1 < n) {
				i += 2;
				continue;
			}
			i++;
		}
		if (i > start) {
			words.push(unquoteWord(segment.slice(start, i)));
		}
	}

	return words;
}

/** Extract nested command strings inside `$(...)` outside non-code ranges. */
function extractCommandSubstitutions(cmd: string): string[] {
	const { quotedRanges: nonCode } = scanShellCommand(cmd);
	const nested: string[] = [];
	const inNonCode = (pos: number): boolean => nonCode.some(([s, e]) => pos >= s && pos < e);

	for (let i = 0; i < cmd.length - 1; i++) {
		if (cmd[i] === "$" && cmd[i + 1] === "(" && cmd[i + 2] !== "(" && !inNonCode(i)) {
			let depth = 1;
			let j = i + 2;
			while (j < cmd.length && depth > 0) {
				if (cmd[j] === "'" || cmd[j] === '"') {
					const q = cmd[j];
					j++;
					while (j < cmd.length && cmd[j] !== q) {
						if (q === '"' && cmd[j] === "\\" && j + 1 < cmd.length) j += 2;
						else j++;
					}
					if (j < cmd.length) j++;
					continue;
				}
				if (cmd[j] === "(") depth++;
				else if (cmd[j] === ")") depth--;
				j++;
			}
			if (depth === 0) {
				nested.push(cmd.slice(i + 2, j - 1));
			}
		}
	}
	return nested;
}

function stripLeadingWrappers(words: string[]): string[] {
	let idx = 0;
	while (idx < words.length) {
		const w = words[idx]!;
		if (ENV_ASSIGN_RE.test(w)) {
			idx++;
			continue;
		}
		const b = baseName(w);
		if (b === "command" || b === "nohup" || b === "sudo") {
			idx++;
			while (idx < words.length && words[idx]!.startsWith("-")) {
				idx++;
			}
			continue;
		}
		if (b === "env") {
			idx++;
			while (idx < words.length) {
				const cur = words[idx]!;
				if (cur === "-u" || cur === "--unset") {
					idx += 2;
				} else if (cur.startsWith("-") || ENV_ASSIGN_RE.test(cur)) {
					idx++;
				} else {
					break;
				}
			}
			continue;
		}
		if (b === "timeout") {
			idx++;
			while (idx < words.length && words[idx]!.startsWith("-")) idx++;
			if (idx < words.length) idx++;
			continue;
		}
		break;
	}
	return words.slice(idx);
}

function matchCommandPrefix(clean: string[], rawPrefix: string, segment: string): RemoteWriteMatch | null {
	const prefixWords = rawPrefix.trim().split(/\s+/).filter(Boolean);
	if (prefixWords.length === 0 || clean.length === 0) return null;
	if (baseName(clean[0]!) !== prefixWords[0]) return null;

	// Match remaining prefix words in order, skipping flags (`-x`, `--flag`, `--`)
	// and a single flag-value token (`-C ../repo`, `-R owner/repo`) when it does
	// not equal the expected subcommand word.
	let wordIdx = 1;
	for (let p = 1; p < prefixWords.length; p++) {
		const target = prefixWords[p]!;
		let found = false;
		while (wordIdx < clean.length) {
			const w = clean[wordIdx]!;
			wordIdx++;
			if (w === target) {
				found = true;
				break;
			}
			if (w === "--") continue;
			if (w.startsWith("-")) {
				if (
					!w.includes("=") &&
					wordIdx < clean.length &&
					!clean[wordIdx]!.startsWith("-") &&
					clean[wordIdx] !== target
				) {
					wordIdx++;
				}
				continue;
			}
			// Non-flag token did not match the expected subcommand word.
			return null;
		}
		if (!found) return null;
	}

	return {
		label: prefixWords.join(" "),
		segment,
	};
}

function classifyWords(
	words: string[],
	segment: string,
	guardedCommands: readonly string[],
): RemoteWriteMatch | null {
	const clean = stripLeadingWrappers(words);
	if (clean.length === 0) return null;

	for (const prefix of guardedCommands) {
		const hit = matchCommandPrefix(clean, prefix, segment);
		if (hit) return hit;
	}

	return null;
}

/**
 * Inspect a shell command against configured guarded command prefixes
 * (defaults to `DEFAULT_GUARDED_COMMANDS`). Pass `[]` to disable guarding.
 * Ignores quoted strings, comments, and here-document data bodies by reusing
 * `extensions/shell-command.ts`.
 */
export function classifyRemoteWrite(
	command: string,
	guardedCommands: readonly string[] = DEFAULT_GUARDED_COMMANDS,
): RemoteWriteMatch | null {
	if (!command || !command.trim() || guardedCommands.length === 0) return null;

	const parts = splitShellCommand(command);
	// splitShellCommand alternates [segment, separator, segment, ...]; opaque
	// here-document bodies sit inside the odd-indexed separators.
	for (let i = 0; i < parts.length; i += 2) {
		const trimmed = parts[i]!.trim();
		if (!trimmed) continue;
		const words = tokenizeSegment(trimmed);
		const direct = classifyWords(words, trimmed, guardedCommands);
		if (direct) return direct;

		for (const nested of extractCommandSubstitutions(trimmed)) {
			const nestedMatch = classifyRemoteWrite(nested, guardedCommands);
			if (nestedMatch) return nestedMatch;
		}
	}

	return null;
}
