/**
 * Shared shell-command parsing: split a command line into segments at unquoted
 * operators, test whether a pattern occurs outside quotes, here-documents and
 * comments, and answer what bash would treat as code.
 *
 * Used by `co-authored-by-ai` (git commit trailer injection) and
 * `scan-guard` (which walks the same constructs to find `find`/`fd`
 * invocations), so the two cannot drift apart on what a here-document, a
 * comment or a quoted run *is*: they call the same `parseHeredocOpener`,
 * `consumeHeredocBodies`, `isCommentStart` and `skipQuoted`, and each decides
 * its own policy about what to do with a body it recognises.
 *
 * `splitShellCommand` and `containsUnquoted` are thin wrappers over a single
 * scanner, `scanShellCommand`, which returns the command separators **and** the
 * byte ranges bash would not read as code (quoted text, `#` comments, and
 * here-document bodies that are data rather than commands).
 *
 * What the scanner understands:
 *  - Quote characters `'` and `"` open opaque regions; backslash escapes the
 *    next character inside double quotes only.
 *  - `#` starts a comment to end of line where a word may begin — so `x#a` and
 *    `https://x/#anchor` stay one word, and a note after a command cannot
 *    become an argument.
 *  - `&&`, `||`, `|`, `;` and newline split commands when unquoted. A here-string
 *    (`<<<`) is not a pipe.
 *  - `<<TAG` / `<<-TAG` opens a here-document. Its body is data — it is fed on
 *    stdin and never reaches the parser — so the lines inside it are not
 *    commands. The tag may be quoted (`<<'EOF'`) or escaped (`<<\EOF`); `<<-`
 *    strips leading tabs from body lines and the terminator. Several
 *    here-documents can open on one line; their bodies are consumed in
 *    declaration order at the newline that ends that line.
 *  - Exception: when the same command hands stdin to a shell (`bash <<EOF`,
 *    `bash -s <<EOF`, `cat <<EOF | sh`), the body *is* commands, so scanning
 *    continues inside it and the body is not reported as non-code. An operand
 *    that is itself a script (`bash -c … script.sh`, `bash - <<'EOF'`) puts data
 *    back on stdin, so the body is data again.
 *  - A here-document with no matching terminator is treated as data to the end
 *    of input: failing safe means not injecting anything into a script that
 *    might get corrupted.
 *  - `$((1<<2))` and `((x<<=1))` are arithmetic shifts, not here-documents. The
 *    parentheses are counted outside the non-code regions, so a quoted `((` is
 *    data and cannot mask a real here-document.
 *
 * A here-document operator with no usable tag, or a backslash-quoted tag with
 * no closing quote, is treated as ordinary text (fail-safe: the command is not
 * recognised as one to modify).
 *
 * A third export, `appendOffset`, answers where text appended to a segment is
 * still read as code: before a trailing comment, because a comment runs to the
 * end of the line and anything after `#` is not an argument.
 */

/** Shells whose here-document body is commands, not data. */
const SHELL_NAME = String.raw`(?:\S*\/)?(?:bash|sh|zsh|dash|ksh)`;

/**
 * The command words before `<<` name a shell that reads commands from stdin:
 * optional `VAR=value` assignments, the shell, then only flags (`-s`, `-e`,
 * `-x`). A `-c` script or a script-file operand means stdin is data again.
 */
const SHELL_OWNER_RE = new RegExp(String.raw`^\s*(?:\w+=\S*\s+)*${SHELL_NAME}(?:\s+-(?!c\b)[A-Za-z]+)*\s*\d?$`);

/** The rest of the line pipes into a shell: `cat <<EOF | bash`. */
const PIPED_TO_SHELL_RE = new RegExp(String.raw`(?:^|[^|])\|\s*(?:\w+=\S*\s+)*${SHELL_NAME}(?:\s+-(?!c\b)[A-Za-z]+)*\s*(?:$|[;&|\n])`);

/**
 * One `<<TAG` operator, parsed from an opening line. Bash reads the bodies of
 * all the operators on a line after that line ends, in this order, so openers
 * are collected and consumed together.
 */
export interface HeredocOpener {
	/** The tag with its quoting removed — the line that ends the body equals this. */
	tag: string;
	/** `<<-` strips leading tabs from body lines and from the terminator. */
	stripTabs: boolean;
	/** Whether the body is commands a shell runs rather than data. */
	feedsShell: boolean;
	/** Index just past the tag, where the rest of the opening line continues. */
	afterTag: number;
}

/** What a caller knows when the parser is asked about `<<` at an index. */
export interface HeredocContext {
	/** Where the current command's text begins — the shell test reads its words. */
	lineStart: number;
	/**
	 * Non-code regions found so far, ascending and disjoint. A `((` inside one is
	 * data, not an open arithmetic expression, so `env A='((' tee f <<EOF` is
	 * still a here-document.
	 */
	nonCode: Array<[number, number]>;
}

/**
 * Count non-overlapping occurrences of `needle` in `cmd[start..end)` outside
 * every non-code region. Scanning is single-pass, so a quote still open at `end`
 * cannot exist here: every quoted run in the prefix is already recorded.
 */
export function countOutside(cmd: string, nonCode: Array<[number, number]>, start: number, end: number, needle: string): number {
	let count = 0;
	let k = start;
	while (k < end) {
		const covered = nonCode.find(([qs, qe]) => k >= qs && k < qe);
		if (covered) {
			k = covered[1];
			continue;
		}
		if (cmd.startsWith(needle, k)) {
			count++;
			k += needle.length;
		}
		else k++;
	}
	return count;
}

/**
 * Whether an unquoted `#` at `i` starts a comment. Bash treats `#` as a comment
 * delimiter only where a word can begin — at the start of the input or after
 * whitespace or a control operator — so `x#a` and `file://x#a` stay one word.
 */
export function isCommentStart(cmd: string, i: number): boolean {
	return i === 0 || /[\s;&|(<]/.test(cmd[i - 1] ?? "");
}

/**
 * Skip the quoted run opening at `i` (`'…'` or `"…"`, with backslash escapes
 * inside double quotes as bash honours them). `closed` is false when the quote
 * never closes, in which case `end` is the end of the input.
 */
export function skipQuoted(cmd: string, i: number): { end: number; closed: boolean } {
	const quote = cmd[i] as '"' | "'";
	let k = i + 1;
	while (k < cmd.length) {
		if (quote === '"' && cmd[k] === "\\" && k + 1 < cmd.length) {
			k += 2;
			continue;
		}
		if (cmd[k] === quote) return { end: k + 1, closed: true };
		k++;
	}
	return { end: cmd.length, closed: false };
}

/**
 * Parse a here-document operator at `i` (`cmd[i..i+1] === "<<"`), or return null
 * when this is not one: a here-string `<<<`, the tail of one, or an arithmetic
 * shift. A tag that is missing, or quoted and never closed, is null too — the
 * text is then ordinary, which is the safe reading of a malformed command.
 */
export function parseHeredocOpener(cmd: string, i: number, ctx: HeredocContext): HeredocOpener | null {
	if (cmd[i + 2] === "<") return null; // here-string `<<<`
	if (i > 0 && cmd[i - 1] === "<") return null;
	// `$((1<<2))` and `((x<<=1))` are arithmetic shifts, not here-documents.
	if (countOutside(cmd, ctx.nonCode, ctx.lineStart, i, "((") > countOutside(cmd, ctx.nonCode, ctx.lineStart, i, "))")) return null;

	let j = i + 2;
	const stripTabs = cmd[j] === "-";
	if (stripTabs) j++;
	while (cmd[j] === " " || cmd[j] === "\t") j++;

	let tag = "";
	while (j < cmd.length && !/[\s;&|<>()]/.test(cmd[j])) {
		const c = cmd[j];
		if (c === "'" || c === '"') {
			const close = cmd.indexOf(c, j + 1);
			if (close < 0) return null;
			tag += cmd.slice(j + 1, close);
			j = close + 1;
		} else if (c === "\\" && j + 1 < cmd.length) {
			tag += cmd[j + 1];
			j += 2;
		} else {
			tag += c;
			j++;
		}
	}
	if (tag === "") return null;

	const lineEnd = cmd.indexOf("\n", j);
	const restOfLine = cmd.slice(j, lineEnd < 0 ? cmd.length : lineEnd);
	const feedsShell = SHELL_OWNER_RE.test(cmd.slice(ctx.lineStart, i)) || PIPED_TO_SHELL_RE.test(restOfLine);
	return { tag, stripTabs, feedsShell, afterTag: j };
}

export interface HeredocBodies {
	/** The newline that follows the last terminator line, or the end of the command. */
	end: number;
	/**
	 * `[start, end)` for each body that is data, in bash's order, each covering the
	 * body lines *and* their terminator line — neither is code — and stopping before
	 * the newline that ends the terminator.
	 */
	bodies: Array<[number, number]>;
	/** False when a body never found its terminator — bash reads to end of input. */
	terminated: boolean;
	/** False when the bodies are commands a shell runs, so nothing was skipped. */
	opaque: boolean;
}

/**
 * Consume the bodies of `openers`, starting at the newline `nl` that ended their
 * opening line. `shellFedAsData` decides the one question the two callers answer
 * differently: co-authored-by-ai reads a shell-fed body as commands
 * (`false`, so nothing is skipped and `opaque` comes back false), while a caller
 * that only needs to know where code stops may treat every body as data
 * (`true`). A body whose terminator never arrives is reported `terminated:
 * false` and runs to the end of the input.
 */
export function consumeHeredocBodies(cmd: string, nl: number, openers: HeredocOpener[], policy: { shellFedAsData: boolean }): HeredocBodies {
	if (openers.length === 0) return { end: nl, bodies: [], terminated: true, opaque: true };
	if (!policy.shellFedAsData && openers.some((h) => h.feedsShell)) {
		return { end: nl + 1, bodies: [], terminated: true, opaque: false };
	}
	const bodies: Array<[number, number]> = [];
	let pos = nl + 1;
	for (const h of openers) {
		const bodyStart = pos;
		let end = cmd.length;
		let found = false;
		while (pos <= cmd.length) {
			const lineEnd = cmd.indexOf("\n", pos);
			const stop = lineEnd < 0 ? cmd.length : lineEnd;
			const line = cmd.slice(pos, stop);
			if ((h.stripTabs ? line.replace(/^\t+/, "") : line) === h.tag) {
				end = stop;
				pos = stop + 1;
				found = true;
				break;
			}
			if (lineEnd < 0) {
				// Unterminated: bash reads to end of input, and so do we.
				end = cmd.length;
				pos = cmd.length + 1;
				break;
			}
			pos = lineEnd + 1;
		}
		if (end > bodyStart) bodies.push([bodyStart, end]);
		// A terminator on the very last line, with no newline after it, is still a
		// terminator: `found` is what distinguishes it from running off the end.
		if (!found) return { end: cmd.length, bodies, terminated: false, opaque: true };
	}
	return { end: pos - 1, bodies, terminated: true, opaque: true };
}

export interface ShellScan {
	/** [start, end) of each separator, whitespace and opaque here-document bodies included. */
	separators: Array<[number, number]>;
	/** [start, end) of each region bash would not read as code: quoted text and opaque here-document bodies. */
	quotedRanges: Array<[number, number]>;
}

/**
 * Walk `cmd` once and report its separators and its non-code regions.
 *
 * Separators: `&&`, `||`, `|`, `;` and newline, each widened over the
 * whitespace around it (matching the original `\s*(op)\s*` regex). An opaque
 * here-document body, with its terminator line, is folded into the newline
 * separator that precedes it, so it lands between two segments and is never
 * read as one. The newline itself stays the separator: a comment or a body
 * never swallows the line break that ends it.
 */
export function scanShellCommand(cmd: string): ShellScan {
	const separators: Array<[number, number]> = [];
	const quotedRanges: Array<[number, number]> = [];
	const isWs = (c: string | undefined) => c !== undefined && /\s/.test(c);

	let segStart = 0;
	let pending: HeredocOpener[] = [];

	/**
	 * Called at an unquoted newline while here-documents are pending: records the
	 * bodies that are data and returns where scanning resumes. For bodies a shell
	 * runs it records nothing and says `opaque: false`, so scanning resumes at
	 * the first body line.
	 */
	const consumeBodies = (nl: number): { end: number; opaque: boolean } => {
		const openers = pending;
		pending = [];
		const result = consumeHeredocBodies(cmd, nl, openers, { shellFedAsData: false });
		quotedRanges.push(...result.bodies);
		return { end: result.end, opaque: result.opaque };
	};

	/** Widen a separator forward over whitespace, consuming any here-document body it crosses. */
	const extendForward = (from: number): number => {
		let j = from;
		while (j < cmd.length && isWs(cmd[j])) {
			if (cmd[j] === "\n" && pending.length > 0) {
				const { end, opaque } = consumeBodies(j);
				j = end;
				if (!opaque) break; // shell-fed: the body is commands, stop widening here
				continue;
			}
			j++;
		}
		return j;
	};

	/** Parse a here-document operator at `i`; returns the index after the tag, or -1. */
	const parseHeredoc = (i: number): number => {
		const opener = parseHeredocOpener(cmd, i, { lineStart: segStart, nonCode: quotedRanges });
		if (!opener) return -1;
		pending.push(opener);
		return opener.afterTag;
	};

	let i = 0;
	while (i < cmd.length) {
		const ch = cmd[i];

		if (ch === '"' || ch === "'") {
			// Opaque to the closing quote, and recorded as a non-code region so
			// nothing inside it counts as unquoted. An unterminated quote covers the
			// rest of the input: bash would error, so this must not act on it.
			const { end, closed } = skipQuoted(cmd, i);
			quotedRanges.push([i, closed ? end : cmd.length]);
			i = end;
			continue;
		}

		if (ch === "#" && isCommentStart(cmd, i)) {
			// Opaque to end of line, recorded as a non-code region so nothing in a
			// comment counts as unquoted. The newline stays the separator, so a
			// pending here-document on this line is still consumed there.
			const nl = cmd.indexOf("\n", i);
			const end = nl < 0 ? cmd.length : nl;
			quotedRanges.push([i, end]);
			i = end;
			continue;
		}

		if (ch === "<" && cmd[i + 1] === "<") {
			const after = parseHeredoc(i);
			if (after > 0) {
				i = after;
				continue;
			}
			i += cmd[i + 2] === "<" ? 3 : 2;
			continue;
		}

		// Detect a separator operator at position i. `||` is checked before `|`
		// so a logical-or is never mistaken for two pipes.
		let opLen = 0;
		if ((ch === "&" && cmd[i + 1] === "&") || (ch === "|" && cmd[i + 1] === "|")) {
			opLen = 2;
		} else if (ch === ";" || ch === "\n" || ch === "|") {
			opLen = 1;
		}

		if (opLen > 0) {
			let sepStart = i;
			while (sepStart > segStart && isWs(cmd[sepStart - 1])) sepStart--;
			let sepEnd: number;
			if (ch === "\n" && pending.length > 0) {
				const { end, opaque } = consumeBodies(i);
				sepEnd = opaque ? extendForward(end) : end;
			} else {
				sepEnd = extendForward(i + opLen);
			}
			separators.push([sepStart, sepEnd]);
			segStart = sepEnd;
			i = sepEnd;
			continue;
		}

		i++;
	}

	return { separators, quotedRanges };
}

/**
 * Split a command string into alternating [segment, separator, segment, ...]
 * pieces, aware of shell quotes so that operators inside `"..."` or `'...'`
 * are not treated as command separators, and aware of here-documents so that
 * the lines of a body fed to a program are not treated as commands.
 *
 * Recognised separators: `&&`, `||`, `|`, `;`, and newline. Backslash escapes
 * inside double quotes are honoured (to match bash).
 *
 * Each separator captures surrounding whitespace (matching `\s*(op)\s*`),
 * so `parts.join("")` always reconstructs the original `cmd`, and the
 * first/last elements are always the surrounding segments (possibly empty).
 * An opaque here-document body sits inside the separator after the line that
 * opened it.
 */
export function splitShellCommand(cmd: string): string[] {
	const parts: string[] = [];
	let segStart = 0;
	for (const [start, end] of scanShellCommand(cmd).separators) {
		parts.push(cmd.slice(segStart, start));
		parts.push(cmd.slice(start, end));
		segStart = end;
	}
	parts.push(cmd.slice(segStart));
	return parts;
}

/**
 * Where text appended to `segment` is still something bash reads as code. A
 * trailing comment swallows everything to the end of its line, so an argument
 * added after it would be prose: `git commit -qm x # note` has to become
 * `git commit -qm x --trailer "…" # note`, not `… # note --trailer "…"`.
 * Returns `segment.length` when nothing trails the code.
 */
export function appendOffset(segment: string): number {
	const { quotedRanges } = scanShellCommand(segment);
	for (const [start, end] of quotedRanges) {
		if (segment[start] === "#" && segment.slice(end).trim() === "") return start;
	}
	return segment.length;
}

/**
 * Test whether `re` has at least one match in `text` that lies entirely
 * outside any quoted region or opaque here-document body. Uses the same
 * scanner as `splitShellCommand`.
 *
 * This is what keeps `node -e 'git commit …'`, `echo "git commit"` and a
 * script fed through `python3 - <<'EOF'` from being treated as commits: the
 * match has to be a token bash would run.
 */
export function containsUnquoted(text: string, re: RegExp): boolean {
	const { quotedRanges } = scanShellCommand(text);

	// Try successive matches; accept the first one that's entirely unquoted.
	const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
	for (let m = globalRe.exec(text); m !== null; m = globalRe.exec(text)) {
		const start = m.index;
		const end = start + m[0].length;
		const overlapsQuoted = quotedRanges.some(([qs, qe]) => start < qe && end > qs);
		if (!overlapsQuoted) return true;
		// Guard against zero-length matches hanging the loop.
		if (m[0].length === 0) globalRe.lastIndex++;
	}
	return false;
}
