import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { splitShellCommand } from "../shell-command.js";

/**
 * Where did this session do its work?
 *
 * Pi's cwd never moves, so the answer has to be read back out of the tool
 * calls the session made. Pure: no filesystem, no git. The caller decides
 * which of these directories is really inside a worktree.
 */

/** A branch the session created or switched to, and where the command ran. */
export interface BranchIntent {
	branch: string;
	dir: string;
}

export interface Inference {
	/** Absolute directories, newest first, no duplicates. */
	dirs: string[];
	/** The most recent branch the session created or switched to. */
	branch: BranchIntent | undefined;
}

export type Signal =
	| { type: "dir"; dir: string }
	| { type: "branch"; branch: string; dir: string };

interface Word {
	value: string;
	/** False when the shell would expand it into something this reader cannot know. */
	literal: boolean;
}

function isIdentChar(c: string | undefined): boolean {
	return c !== undefined && /[A-Za-z0-9_]/.test(c);
}

/** `$HOME` / `${HOME}` at `i`, or nothing. Returns the length consumed. */
function homeVariableAt(text: string, i: number): number {
	if (text.startsWith("${HOME}", i)) return 7;
	if (text.startsWith("$HOME", i) && !isIdentChar(text[i + 5])) return 5;
	return 0;
}

/**
 * Split one command segment into words the way bash would, for the parts this
 * reader needs: quotes, backslashes, a comment, `~` and `$HOME`. Anything else
 * the shell would expand (`$VAR`, `` `…` ``, globs) marks the word non-literal.
 */
export function tokenize(segment: string, home: string): Word[] {
	const words: Word[] = [];
	let value = "";
	let started = false;
	let literal = true;
	const flush = () => {
		if (started) words.push({ value, literal });
		value = "";
		started = false;
		literal = true;
	};

	let i = 0;
	while (i < segment.length) {
		const c = segment[i] as string;
		if (/\s/.test(c)) {
			flush();
			i++;
			continue;
		}
		if (c === "#" && !started) break;
		if (c === "'") {
			const close = segment.indexOf("'", i + 1);
			const end = close === -1 ? segment.length : close;
			value += segment.slice(i + 1, end);
			started = true;
			i = end + 1;
			continue;
		}
		if (c === '"') {
			started = true;
			i++;
			while (i < segment.length && segment[i] !== '"') {
				const d = segment[i] as string;
				if (d === "\\" && i + 1 < segment.length && '"\\$`'.includes(segment[i + 1] as string)) {
					value += segment[i + 1];
					i += 2;
					continue;
				}
				if (d === "$") {
					const consumed = homeVariableAt(segment, i);
					if (consumed > 0) {
						value += home;
						i += consumed;
						continue;
					}
					literal = false;
				}
				if (d === "`") literal = false;
				value += d;
				i++;
			}
			i++;
			continue;
		}
		if (c === "\\") {
			if (i + 1 < segment.length) value += segment[i + 1];
			started = true;
			i += 2;
			continue;
		}
		if (c === "$") {
			const consumed = homeVariableAt(segment, i);
			if (consumed > 0) {
				value += home;
				started = true;
				i += consumed;
				continue;
			}
			literal = false;
		}
		if (c === "`" || c === "*" || c === "?" || c === "[") literal = false;
		if (c === "~" && !started) {
			const next = segment[i + 1];
			if (next === undefined || next === "/" || /\s/.test(next)) {
				value += home;
				started = true;
				i++;
				continue;
			}
		}
		value += c;
		started = true;
		i++;
	}
	flush();
	return words;
}

/** Words that only set up the real command: `(`, `sudo`, `FOO=bar`, … */
const PREFIX_WORDS = new Set(["!", "{", "then", "do", "else", "time", "command", "builtin", "exec", "nohup"]);

function stripPrefix(words: Word[]): Word[] {
	const out = [...words];
	while (out.length > 0) {
		const first = out[0] as Word;
		if (first.value.startsWith("(")) {
			const rest = first.value.replace(/^\(+/, "");
			if (rest === "") out.shift();
			else out[0] = { ...first, value: rest };
			continue;
		}
		if (PREFIX_WORDS.has(first.value) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first.value)) {
			out.shift();
			continue;
		}
		break;
	}
	return out;
}

function at(base: string, word: Word): string | undefined {
	if (!word.literal || word.value === "" || word.value.includes("\0")) return undefined;
	return resolve(base, word.value);
}

/** Git global options that take a separate value. */
const GIT_VALUE_OPTIONS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
/** `git worktree add` options that take a separate value. */
const WORKTREE_ADD_VALUE_OPTIONS = new Set(["-b", "-B", "--reason"]);

function gitSignals(args: Word[], base: string, out: Signal[]): void {
	let gitBase = base;
	let moved = false;
	let i = 0;
	for (; i < args.length; i++) {
		const word = args[i] as Word;
		if (word.value === "-C") {
			const next = args[i + 1];
			const dir = next ? at(gitBase, next) : undefined;
			if (!dir) return;
			gitBase = dir;
			moved = true;
			i++;
			continue;
		}
		if (word.value.startsWith("--work-tree=")) {
			const dir = at(gitBase, { ...word, value: word.value.slice("--work-tree=".length) });
			if (!dir) return;
			gitBase = dir;
			moved = true;
			continue;
		}
		if (GIT_VALUE_OPTIONS.has(word.value)) {
			i++;
			continue;
		}
		if (word.value.startsWith("-")) continue;
		break;
	}
	if (moved) out.push({ type: "dir", dir: gitBase });

	const sub = args[i]?.value;
	const rest = args.slice(i + 1);
	if (sub === "worktree" && rest[0]?.value === "add") {
		let branch: string | undefined;
		const positional: Word[] = [];
		for (let j = 1; j < rest.length; j++) {
			const word = rest[j] as Word;
			if (WORKTREE_ADD_VALUE_OPTIONS.has(word.value)) {
				if (word.value !== "--reason" && rest[j + 1]?.literal) branch = rest[j + 1]?.value;
				j++;
				continue;
			}
			if (word.value === "--") continue;
			if (word.value.startsWith("-")) continue;
			positional.push(word);
		}
		const dir = positional[0] ? at(gitBase, positional[0]) : undefined;
		if (!dir) return;
		out.push({ type: "dir", dir });
		if (branch) out.push({ type: "branch", branch, dir: gitBase });
		return;
	}

	if (sub === "checkout" || sub === "switch") {
		const create = sub === "checkout" ? ["-b", "-B"] : ["-c", "-C", "--create", "--force-create"];
		for (let j = 0; j < rest.length; j++) {
			const word = rest[j] as Word;
			if (create.includes(word.value)) {
				const next = rest[j + 1];
				if (next?.literal && next.value !== "" && !next.value.startsWith("-")) {
					out.push({ type: "branch", branch: next.value, dir: gitBase });
				}
				return;
			}
			const inline = create.filter((flag) => flag.startsWith("--")).find((flag) => word.value.startsWith(`${flag}=`));
			if (inline) {
				const value = word.value.slice(inline.length + 1);
				if (word.literal && value !== "") out.push({ type: "branch", branch: value, dir: gitBase });
				return;
			}
		}
		// `git switch <branch>` only ever names a branch; `git checkout <x>` may
		// name a file, a tag or a commit, so it says nothing about intent.
		if (sub === "switch") {
			if (rest.some((word) => word.value === "-d" || word.value === "--detach")) return;
			const target = rest.find((word) => !word.value.startsWith("-"));
			if (target?.literal && target.value !== "") out.push({ type: "branch", branch: target.value, dir: gitBase });
		}
	}
}

/**
 * The signals in one bash command, in the order the shell would run them.
 * Each bash call starts in Pi's cwd, so `cd` only moves the rest of that
 * same command.
 */
export function signalsFromCommand(command: string, cwd: string, home: string = homedir()): Signal[] {
	const out: Signal[] = [];
	let base = cwd;
	const parts = splitShellCommand(command);
	for (let p = 0; p < parts.length; p += 2) {
		const words = stripPrefix(tokenize(parts[p] as string, home));
		const name = words[0]?.value;
		if (name === "cd" || name === "pushd") {
			const target = words.slice(1).find((word) => word.value !== "--" && !/^-[LPe@]+$/.test(word.value));
			if (!target || target.value === "-") continue;
			const dir = at(base, target);
			if (!dir) continue;
			base = dir;
			out.push({ type: "dir", dir });
			continue;
		}
		if (name === "git") gitSignals(words.slice(1), base, out);
	}
	return out;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function pathFromArgs(args: unknown, cwd: string, home: string): string | undefined {
	const raw = asRecord(args)?.path;
	if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) return undefined;
	let path = raw.replace(/^@/, "");
	if (path.startsWith("file://")) {
		try {
			path = fileURLToPath(path);
		} catch {
			return undefined;
		}
	}
	if (path === "~") path = home;
	else if (path.startsWith("~/")) path = resolve(home, path.slice(2));
	return dirname(isAbsolute(path) ? path : resolve(cwd, path));
}

function commandFromArgs(args: unknown): string | undefined {
	const command = asRecord(args)?.command;
	return typeof command === "string" ? command : undefined;
}

function isEdit(name: unknown): boolean {
	return name === "edit" || name === "write";
}

function signalsFromCall(name: string, args: unknown, ok: boolean, cwd: string, home: string): Signal[] {
	// A failed edit changed nothing. A failed bash call usually still ran: a
	// red test suite after `cd ../wt &&` is exactly the work to inspect.
	if (isEdit(name)) {
		if (!ok) return [];
		const dir = pathFromArgs(args, cwd, home);
		return dir ? [{ type: "dir", dir }] : [];
	}
	if (name === "bash") {
		const command = commandFromArgs(args);
		return command ? signalsFromCommand(command, cwd, home) : [];
	}
	return [];
}

/** Every signal in the session branch, oldest first. */
export function signalsFromEntries(entries: readonly SessionEntry[], cwd: string, home: string = homedir()): Signal[] {
	const out: Signal[] = [];
	const pending = new Map<string, { name: string; args: unknown }>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			pending.clear();
			for (const part of message.content) {
				if (part.type === "toolCall") pending.set(part.id, { name: part.name, args: part.arguments });
			}
		} else if (message.role === "toolResult") {
			const call = pending.get(message.toolCallId);
			pending.delete(message.toolCallId);
			if (call && call.name === message.toolName) {
				out.push(...signalsFromCall(call.name, call.args, !message.isError, cwd, home));
			}
			// Calls a tool made while it ran (codemode), recorded on its result.
			for (const nested of message.nestedCalls?.calls ?? []) {
				out.push(...signalsFromCall(nested.name, nested.arguments, nested.status === "ok", cwd, home));
			}
		}
	}
	return out;
}

/** Fold signals (oldest first) into newest-first directories and the latest branch intent. */
export function summarize(signals: readonly Signal[]): Inference {
	const dirs: string[] = [];
	const seen = new Set<string>();
	let branch: BranchIntent | undefined;
	for (let i = signals.length - 1; i >= 0; i--) {
		const signal = signals[i] as Signal;
		if (signal.type === "branch") {
			branch ??= { branch: signal.branch, dir: signal.dir };
			continue;
		}
		if (!seen.has(signal.dir)) {
			seen.add(signal.dir);
			dirs.push(signal.dir);
		}
	}
	return { dirs, branch };
}

export function inferWorkspace(entries: readonly SessionEntry[], cwd: string, home: string = homedir()): Inference {
	return summarize(signalsFromEntries(entries, cwd, home));
}
