/**
 * co-authored-by-ai — attribute commits Pi creates.
 *
 * Patches a `git commit` bash command before it executes, appending
 * `--trailer "Co-authored-by: AI (Pi/<model>) <noreply@pi.dev>"`. Nothing else
 * is touched: the hook only ever sees tool calls the agent issues, so a human
 * commit made in another terminal can never be reached from here, and a
 * command that already carries *this extension's own* trailer is left alone —
 * its own, not merely something shaped like one (see `hasOurTrailer`).
 *
 * Ported from a standalone extension (~/.pi/agent/_extensions/co-authored-by-ai)
 * with three changes: two decided when it landed here, one after it failed
 * silently in use:
 *
 *  - **Graphite (`gt`) support is dropped.** `gt` is not installed on this
 *    machine, and it was the only path that rewrote a commit *message* —
 *    string surgery on a quoted `-m` argument, which is precisely how a
 *    message containing `$&` gets mangled by `String.replace` and how a
 *    `-am` cluster silently loses the trailer. With git alone the injection
 *    is "append a flag" and git itself parses the trailer.
 *  - **`git commit --amend --no-edit` is no longer skipped.** Upstream skipped
 *    it as "no message to attach to"; there is one — the reused message — and
 *    `git commit --amend --no-edit --trailer "<same trailer>"` is idempotent:
 *    measured on git 2.56.0, three amends of one commit leave exactly one
 *    trailer (interpret-trailer's default is `addIfDifferent`). Skipping it
 *    instead dropped attribution from the common commit-then-amend flow.
 *    Pinned by the real-git tests at the bottom of `implementation.test.ts`.
 *  - **The gate reads `git <global-options> commit`, not a `git commit`
 *    substring.** `git -c user.name=n -c user.email=e commit -m x` escaped the
 *    old adjacency regex entirely — no trailer, no warning — and commit
 *    `ba58f82` is the proof. The matcher now consumes the option grammar of
 *    git(1) (`-c`, `-C`, `--git-dir`, `--work-tree`, `--no-pager`, …), so an
 *    option that takes a separate argument cannot hand its value off as the
 *    subcommand, and `commit` only counts as a whole token: `git commit-tree`
 *    used to match `\bgit\s+commit\b` (the `-` is a word boundary), get the
 *    trailer, and die on `unknown option 'trailer'`. A command that reads as
 *    a real commit but matches nothing injectable is now a loud warning, not
 *    a silent return.
 *
 *  - **The "already has a trailer" guard matches only this extension's own
 *    trailer.** It used to be `/co-authored-by:/i` over the whole command
 *    string, and that is how the extension skipped twelve commits in a row
 *    without a word: the agent passed its own `--trailer "Co-authored-by: AI"`
 *    — no address, so not a trailer a host renders as co-authorship, and no
 *    model, the one thing this extension exists to record — and the guard read
 *    the lookalike as the real thing and stood down. A foreign
 *    `Co-authored-by:` is now added to rather than obeyed (git keeps both
 *    lines; measured on git 2.56.0), and only a line shaped exactly like what
 *    this file writes stops the injection.
 *
 * The flag also weakens a check git offers for free, which the two hooks here
 * exist to put back. `--trailer` *is* message content, so an empty message no
 * longer fails: measured on git 2.56.0, `-m ""`, `-m "   "`, `-m "$UNSET"` and
 * `-F -` with empty stdin all commit successfully with the trailer as the
 * entire message, where unpatched each one exits 1 with "Aborting commit due to
 * empty commit message". So:
 *
 *  - `hasOnlyEmptyMessageLiteral` refuses to patch a commit whose only message
 *    is a blank literal, leaving git's own failure intact and loud.
 *  - For the emptiness no tool call can see (`-m "$VAR"`, stdin), a
 *    `tool_result` hook reads HEAD back for the commits *this* hook patched and,
 *    when the message is nothing but our trailer, tells the agent in the result
 *    it is about to read and the human by notification. Since a lookalike no
 *    longer stops the patching, "nothing but our trailer" is read as "nothing
 *    but `Co-authored-by:` lines", ours or not: a commit whose message came in
 *    carrying a lookalike is now a commit this hook patched, and its message
 *    can be empty in exactly the way this check exists to catch.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { appendOffset, containsUnquoted, scanShellCommand, splitShellCommand } from "../shell-command.js";

/**
 * One shell word: unquoted runs, double-quoted text (backslash escapes as
 * bash honours them), or single-quoted text — and pieces butted together
 * (`-C"my dir"`) are still the one word bash passes. Separators (`&`, `|`,
 * `;`), redirection and substitution characters are excluded, so an unquoted
 * value can never carry a match across a command boundary; inside quotes,
 * bash hides those characters, so they may appear.
 */
const WORD = String.raw`(?:[^\s"'&;|<>()]+|"(?:[^"\\]|\\.)*"|'[^']*')`;

/**
 * Global options that take a value, written as their own token (`-c`, `-C`,
 * `--git-dir`, `--work-tree`, `--namespace`, `--config-env`, `--super-prefix`;
 * git(1) SYNOPSIS). The walker consumes the following token as the value,
 * which is what keeps `-c commit.gpgsign=false` from offering its value as
 * the subcommand. An attached value (`-cK=V`, `--git-dir=<d>`) is the same
 * option written in one token; `--exec-path[=<d>]` takes its value by
 * attachment only — git's parser never reads a separate token for it — so a
 * bare `--exec-path` is a flag.
 */
const VALUE_OPTION_RE = /^(?:-(?:c|C)|--(?:git-dir|work-tree|namespace|config-env|super-prefix))$/;
const ATTACHED_VALUE_RE = /^(?:-(?:c|C)=(?![=])|-(?:c|C)[^=]|--(?:git-dir|work-tree|namespace|config-env|super-prefix|exec-path)=)/;

/** Global options that take no value (git(1) SYNOPSIS). */
const FLAG_OPTION_RE =
	/^--(?:no-pager|paginate|bare|html-path|man-path|info-path|exec-path|version|help|no-replace-objects|no-optional-locks|no-advice|end-of-options)$|^-[phv]$/;

/**
 * `git`, its global options, and the `commit` subcommand, walked token by
 * token. A regex over the whole option run was the first attempt and it
 * catastrophic-backtracked: the corpus command `git -C <path> status` (no
 * `commit` anywhere after it) made the option loop's `WORD+` re-split the
 * long path character by character, tens of seconds per call (corpus record
 * 3068, measured). A sticky step consumes one strictly-longer prefix per
 * step, so a miss costs linearly like a hit.
 *
 * The lookahead is what `git commit-tree` needs: `\b` matches before a `-`,
 * so the old boundary regex patched `commit-tree` too, and git rejected the
 * flag (`unknown option 'trailer'`, exit 129 — measured). Here `commit-tree`
 * is one whole token that simply is not `commit`.
 *
 * Merge commits are exempt from attribution here: `git merge` has no
 * `--trailer` to append, and attribution lives on content commits
 * (Rodrigo's ruling, 2026-12-29). The walker names only the `commit`
 * subcommand, so the exemption is the rule, not an exception to maintain.
 */
/**
 * A `git` token that begins an option walk: the word `git` with a space
 * after it. The lookahead keeps `github` out; `commit-tree` needs no
 * lookahead here because the walker compares whole tokens (see
 * `walkGitOptions`).
 */
const GIT_WORD_LOOKAHEAD = "(?=[ \\t])";
const TOKEN_RE = new RegExp(`[ \\t]+|${WORD}`, "y");

export interface GitCommitMatch {
	/** Start of the `git` token. */
	start: number;
	/** End of the `commit` subcommand token — where a flag may follow. */
	subEnd: number;
}

/** One shell word or one run of spaces, matched sticky from `at`. */
function step(re: RegExp, text: string, at: number): { tok: string; end: number } | null {
	re.lastIndex = at;
	const m = re.exec(text);
	return m === null ? null : { tok: m[0], end: re.lastIndex };
}

/**
 * Walk git's global options from just past the `git` token, looking for the
 * `commit` subcommand. Each step consumes one whole shell word (or gap), so
 * a miss costs linearly — a regex over the whole option run was the first
 * attempt and it catastrophic-backtracked on `git -C <long path> status`,
 * the option loop's `WORD+` re-splitting the path character by character
 * (tens of seconds per call on corpus record 3068, measured).
 *
 * A quoted word classifies as nothing: bash would strip the quotes, but a
 * whole quoted `"commit"` beside an unquoted `git` is overwhelmingly prose
 * (`echo git -c x "commit"`), and quoted option names are rarer still.
 *
 * Merge commits are exempt from attribution here: `git merge` has no
 * `--trailer` to append, and attribution lives on content commits
 * (Rodrigo's ruling, 2026-12-29). The walker names only the `commit`
 * subcommand, so the exemption is the rule, not an exception to maintain.
 */
function walkGitOptions(text: string, gitEnd: number, hidden: Array<[number, number]>): GitCommitMatch | null {
	const re = new RegExp(TOKEN_RE.source, "y");
	let at = gitEnd;
	for (;;) {
		const gap = step(re, text, at);
		if (!gap || !/^[ \t]+$/.test(gap.tok)) return null; // `git` with no argument slot
		const word = step(re, text, gap.end);
		if (!word) return null;
		if (word.tok === "commit" && !hidden.some(([qs, qe]) => gap.end < qe && word.end > qs)) {
			return { start: gitEnd, subEnd: word.end };
		}
		if (VALUE_OPTION_RE.test(word.tok)) {
			// Consume the value word after it — even when the value itself reads
			// `commit`: bash hands it to `-c`, not to git's subcommand slot.
			const valueGap = step(re, text, word.end);
			if (!valueGap || !/^[ \t]+$/.test(valueGap.tok)) return null;
			const value = step(re, text, valueGap.end);
			if (!value || /^[ \t]+$/.test(value.tok)) return null;
			at = value.end;
			continue;
		}
		if (ATTACHED_VALUE_RE.test(word.tok) || FLAG_OPTION_RE.test(word.tok)) {
			at = word.end;
			continue;
		}
		return null; // some other word: git reads it as the subcommand, and it is not commit
	}
}

/**
 * Find a `git commit` invocation in `text`: a `git` token followed by git's
 * global options and a whole `commit` token. The two command words must be
 * code bash would run — outside quotes, comments and here-document bodies —
 * while an option value between them may be a quoted argument, because an
 * argument is exactly what a quoted option value is.
 *
 * `git` itself must be an unquoted word too: `echo "git commit"` and
 * `rg 'git -c x commit'` are prose about a commit, and a patch there writes
 * a flag nobody runs.
 */
export function findGitCommit(text: string): GitCommitMatch | null {
	const { quotedRanges } = scanShellCommand(text);
	const gitWord = new RegExp(`\\bgit${GIT_WORD_LOOKAHEAD}`, "g");
	for (let m = gitWord.exec(text); m !== null; m = gitWord.exec(text)) {
		const start = m.index;
		const gitEnd = gitWord.lastIndex;
		if (quotedRanges.some(([qs, qe]) => start < qe && gitEnd > qs)) continue;
		const hit = walkGitOptions(text, gitEnd, quotedRanges);
		if (hit) return { start, subEnd: hit.subEnd };
	}
	return null;
}

/**
 * The gate: does this command invoke `git commit`? Bash folds
 * backslash-newline line continuations into one line before it reads any
 * word, so the folding happens first here; `git \<newline>commit -m x` is
 * one command. What remains of a continuation is the injection's problem,
 * and the tool_call hook warns loudly when it cannot solve it.
 */
export function containsGitCommit(cmd: string): boolean {
	return findGitCommit(cmd.replace(/\\\n/g, "")) !== null;
}

const FALLBACK_TRAILER = "Co-authored-by: AI (Pi) <noreply@pi.dev>";

/**
 * A `-m`/`--message` whose value is a quoted literal, attached (`-m"…"`) or
 * spaced (`-m "…"`). Only matches a leading `-m`, never a `-am` cluster, so an
 * unparseable cluster is treated as unknown rather than as an empty message.
 */
const MESSAGE_LITERAL_RE = /(?:^|\s)(?:-m|--message)\s*("(?:[^"\\]|\\.)*"|'[^']*')/g;

/** Flags that supply a message beside `-m`, so an empty `-m` is not the whole story. */
const OTHER_MESSAGE_SOURCE_RE = /(?:^|\s)(?:-F|--file|-C|-c|--reuse-message|--reedit-message|--fixup|--squash|--template)(?:\s|=|$)/;

/** The shape of a trailer this extension writes, whatever model it named. */
const OUR_TRAILER_SOURCE = String.raw`\s*co-authored-by:\s*ai\s*\(pi(?:\/[^)]*)?\)\s*<noreply@pi\.dev>\s*`;

/** Our trailer, the whole value of it and nothing else. */
const OUR_TRAILER_RE = new RegExp(`^${OUR_TRAILER_SOURCE}$`, "i");

/**
 * Our trailer as a whole line of a message the command carries with it: a
 * here-document body, or a `-m` whose newlines are real.
 *
 * Anchored to the line on purpose. A sentence that merely quotes the trailer
 * — "it writes Co-authored-by: AI (Pi/model) <noreply@pi.dev> for you" — is
 * what a commit *about this extension* says, and a sentence is not a trailer.
 * The optional quote marks are the closing `"` or `'` of the argument the line
 * sits inside; `git commit -m "subject\n\n…"` with a literal backslash-n is
 * one line and does not match, which is right — git would not read a trailer
 * out of it either, so there is nothing there to avoid duplicating. The
 * trailing whitespace class is written escaped: a template literal turns an
 * unescaped backslash-s into the letter s, which silently stops matching a
 * space after the closing quote — the test for that case is the only thing that
 * notices.
 */
const OUR_TRAILER_LINE_RE = new RegExp(`^["']?${OUR_TRAILER_SOURCE}["']?\\s*$`, "im");

/** A `--trailer` argument and its value, quoted either way or left bare. */
const TRAILER_FLAG_RE = /--trailer\s*=?\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g;

/** Any `Co-authored-by:` line, ours or somebody else's — see `messageIsOnlyTrailer`. */
const ANY_CO_AUTHOR_RE = /^\s*co-authored-by:.*$/i;

/**
 * Build a Co-authored-by trailer.
 *
 * With model:     `Co-authored-by: AI (Pi/Claude Sonnet 4) <noreply@pi.dev>`
 * Without model:  `Co-authored-by: AI (Pi) <noreply@pi.dev>`
 *
 * The `Co-authored-by: AI` prefix is the stable part: it is what tooling greps
 * for in git history. The parenthetical carries the tool+model detail.
 */
export function buildTrailer(model?: { name: string; provider: string }): string {
	if (!model) return FALLBACK_TRAILER;
	return `Co-authored-by: AI (Pi/${model.name}) <noreply@pi.dev>`;
}

export default function (pi: ExtensionAPI) {
	/**
	 * Commits this extension patched, keyed by tool call id. The after-the-fact
	 * check only ever looks at HEAD for one of these, and a result for any other
	 * call is ignored — that is what keeps it from warning about a commit some
	 * other command made.
	 */
	const patched = new Map<string, { cwd: string; headBefore: string | null }>();

	pi.on("tool_call", async (event, ctx: ExtensionContext) => {
		if (!isToolCallEventType("bash", event)) return;

		const cmd = event.input.command;
		if (!cmd) return;
		if (hasOurTrailer(cmd)) return;
		if (!containsGitCommit(cmd)) return;

		// Refusing here is the cheap half of the fix. `--trailer` makes an empty
		// message commit (see `hasOnlyEmptyMessageLiteral`), so patching such a
		// command would trade git's loud "empty commit message" failure for a
		// quiet commit whose entire message is attribution. Left unpatched, git
		// rejects it exactly as it would have without this extension.
		if (hasOnlyEmptyMessageLiteral(cmd)) {
			ctx.ui.notify(
				"co-authored-by-ai: left this git commit unpatched — its -m message is empty, and --trailer would have made git accept an empty message",
				"warning",
			);
			return;
		}

		const trailer = buildTrailer(ctx.model ? { name: ctx.model.name, provider: ctx.model.provider } : undefined);
		const patchedCmd = injectGitTrailer(cmd, trailer);
		if (patchedCmd === cmd) {
			// The command reads as a git commit but nothing here could place a
			// trailer — in practice a line continuation joins pieces that
			// `splitShellCommand` cut apart, and a flag appended to either piece
			// lands mid-command. A miss must be loud: this commit is going out
			// without attribution unless someone says otherwise.
			ctx.ui.notify(
				"co-authored-by-ai: this command contains a git commit the extension could not add --trailer to, so the commit may lack attribution. Run the commit on one line, or pass --trailer yourself.",
				"warning",
			);
			return;
		}

		event.input.command = patchedCmd;

		// Remember HEAD as it stands now, so the after-the-fact check reads the
		// message of the commit this command made and not some older one.
		let headBefore: string | null = null;
		try {
			const head = await pi.exec("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: ctx.cwd, timeout: 2_000 });
			if (head.code === 0 && head.stdout.trim()) headBefore = head.stdout.trim();
		} catch {
			headBefore = null; // no exec, no baseline: the check degrades to "is this trailer-only commit new?"
		}

		// Aborted calls never reach tool_result; keep the map from growing forever.
		if (patched.size >= 32) patched.delete(patched.keys().next().value as string);
		patched.set(event.toolCallId, { cwd: ctx.cwd, headBefore });
	});

	pi.on("tool_result", async (event, ctx: ExtensionContext) => {
		const mine = patched.get(event.toolCallId);
		if (!mine) return; // not a commit this extension patched
		patched.delete(event.toolCallId);
		if (event.isError) return; // git refused the command: nothing was committed

		const EMPTY_MESSAGE_WARNING =
			"co-authored-by-ai: this commit's message is nothing but the Co-authored-by trailer. " +
			"The command supplied an empty message, which git would have rejected — it accepted it because this extension adds --trailer. " +
			'Repair with: git commit --amend -m "<subject>"';

		let out;
		try {
			out = await pi.exec("git", ["log", "-1", "--format=%H%n%B"], { cwd: mine.cwd, timeout: 2_000 });
		} catch {
			return; // no git, no answer: say nothing rather than warn on a guess
		}
		if (out.code !== 0) return;

		const newline = out.stdout.indexOf("\n");
		if (newline < 0) return;
		const headNow = out.stdout.slice(0, newline).trim();
		const body = out.stdout.slice(newline + 1);
		if (mine.headBefore !== null && headNow === mine.headBefore) return; // no new commit happened
		if (!messageIsOnlyTrailer(body)) return;

		// Both audiences: the human sees the notification, and the agent that
		// made the commit reads the warning in the very result it is about to act on.
		ctx.ui.notify(EMPTY_MESSAGE_WARNING, "error");
		return {
			content: [...event.content, { type: "text" as const, text: EMPTY_MESSAGE_WARNING }],
			structuredContent: event.structuredContent,
		};
	});
}

/**
 * True when the command supplies a message only through `-m`/`--message` and
 * every one of those literals is blank — `-m ""`, `-m ''`, `-m "   "`.
 *
 * This exists because `git commit --trailer` turns an empty message into a
 * commit whose whole message is the trailer, killing the "Aborting commit due
 * to empty commit message" exit 1 that git otherwise raises. Measured on git
 * 2.56.0, all four empty-message shapes are affected: `-m ""`, `-m "   "`,
 * `-m "$UNSET"`, and `-F -` with empty stdin. The statically visible ones are
 * caught here; the dynamic two cannot be seen from a tool call and are caught
 * afterwards instead.
 *
 * Returns false — "unknown", do not refuse — when there is no literal to read
 * (`-F -`, `-F file`, `--amend --no-edit`, an editor, `-m "$VAR"`, `-m $'…'`)
 * or when another message source is present alongside an empty literal.
 */
export function hasOnlyEmptyMessageLiteral(cmd: string): boolean {
	for (const segment of segmentList(cmd)) {
		const found = findGitCommit(segment);
		if (!found) continue;
		// Only what follows `git commit` counts: `-c` before it is a config option
		// (`git -c user.name=x commit`), after it means "reedit this commit's
		// message", which is a message source like -F.
		const after = segment.slice(found.subEnd);
		if (OTHER_MESSAGE_SOURCE_RE.test(after)) return false;
		const literals = [...after.matchAll(MESSAGE_LITERAL_RE)];
		if (literals.length > 0 && literals.every((m) => (m[1] ?? "").slice(1, -1).trim() === "")) return true;
	}
	return false;
}

/**
 * The command's segments that bash would run — the even indices of the
 * quote-aware `splitShellCommand` array, which puts separators between them.
 */
function segmentList(cmd: string): string[] {
	return splitShellCommand(cmd).filter((_, index) => index % 2 === 0);
}

/**
 * True when a commit message carries no content beyond `Co-authored-by:`
 * lines — the shape that means the author's message was empty.
 *
 * Any co-author line counts, not just this extension's own: a command that
 * arrived already carrying a lookalike trailer is patched now, so a message
 * whose every line is attribution is a hazard this hook helped create and
 * owes a warning for. `"Co-authored-by: AI"` as a whole message is the
 * accident; `"Co-authored-by: AI (GPT) <h@example.com>"` alone is the same
 * accident with somebody else's tool in it.
 */
export function messageIsOnlyTrailer(message: string): boolean {
	return message
		.split(/\n/)
		.every((line) => line.trim() === "" || ANY_CO_AUTHOR_RE.test(line));
}

/**
 * True when the command already carries *this extension's* trailer — the only
 * thing that makes the hook stand down.
 *
 * The guard used to be `/co-authored-by:/i`, any casing, anywhere in the
 * string, and that is what made it miss twelve commits in a row in silence:
 * the agent wrote its own `--trailer "Co-authored-by: AI"`, the guard saw the
 * words, and the commit that named neither a person nor a model went out
 * looking attributed. A lookalike is not the thing. So a foreign trailer —
 * `Co-authored-by: Human <h@example.com>`, `Co-authored-by: AI`, whatever — is
 * left in place and ours is added beside it, which is what git's own trailer
 * handling does with two different values: both lines survive, and both
 * contributions are true. Only a line matching what `buildTrailer` produces,
 * any model named in the parenthetical, says "already done, nothing to add".
 *
 * Two places count as carrying it: the value of a `--trailer` argument (what a
 * previous session would write after reading this extension's README), and a
 * line of the message text sitting in the command (what it writes after
 * reading the trailer format).
 */
export function hasOurTrailer(cmd: string): boolean {
	if (OUR_TRAILER_LINE_RE.test(cmd)) return true;
	for (const flag of cmd.matchAll(TRAILER_FLAG_RE)) {
		const value = (flag[1] ?? flag[2] ?? flag[3] ?? "").trim();
		if (OUR_TRAILER_RE.test(value)) return true;
	}
	return false;
}

// splitShellCommand and containsUnquoted now live in ../shell-command.ts,
// shared with scan-guard. Re-exported so existing importers — including the
// tests that pin their behaviour — keep resolving them from here.
export { containsUnquoted, splitShellCommand };

/**
 * Inject the `--trailer` flag into a git commit command.
 *
 * Uses `splitShellCommand` so that operators inside quoted messages (e.g.
 * `git commit -m "fix; thing"`) don't get mistaken for command separators,
 * and so that newline-separated commands (e.g. a `git commit` followed by
 * a cleanup `rm` on the next line) are treated as separate commands.
 *
 * The first matching segment is the one that gets the trailer — a commit
 * happens once per command, and appending it to a later segment would put
 * `--trailer` on whatever cleanup ran after it (`rm: --trailer: No such file
 * or directory`).
 *
 * It goes at `appendOffset`, not at the end of the segment: a trailing comment
 * runs to the end of its line, so `git commit -qm x # note` patched at the end
 * would leave the flag inside the comment, where git never sees it and nothing
 * reports the loss.
 *
 * A segment ending in a line-continuation backslash gets the flag *before*
 * the backslash: appended after it, the trailer would turn `commit \`+newline
 * into `commit \ `+space, where the backslash now escapes a space — git then
 * takes the literal space as a pathspec and the commit fails.
 */
export function injectGitTrailer(cmd: string, trailer: string): string {
	const parts = splitShellCommand(cmd);

	for (let i = 0; i < parts.length; i += 2) {
		if (findGitCommit(parts[i])) {
			const at = appendOffset(parts[i]);
			const head = parts[i].slice(0, at).trimEnd();
			const tail = parts[i].slice(at);
			const backslashes = head.match(/\\+$/);
			if (!tail && backslashes && backslashes[0].length % 2 === 1) {
				parts[i] = `${head.slice(0, -1).trimEnd()} --trailer "${trailer}" \\`;
			}
			else parts[i] = tail ? `${head} --trailer "${trailer}" ${tail}` : `${head} --trailer "${trailer}"`;
			return parts.join("");
		}
	}

	return parts.join("");
}
