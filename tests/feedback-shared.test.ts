// Two components, one command vocabulary. This file keeps it that way.
//
// Why this exists: `tmux-feedback` and `rex-feedback` both answer to
// /feedback-capture, /feedback-send, /feedback-list, /feedback-clear and
// /feedback- help, and the queue behind them — note shape, snapshot
// reconstruction, option formatting, the bundled message — was written once.
// Measured on Pi 1.10.0 (`dist/core/extensions/runner.js`,
// `resolveRegisteredCommands`): when two extensions register the same name,
// every occurrence is suffixed (`feedback-send:1`, `feedback-send:2`) and the
// bare name reaches nobody. A duplicated registration is therefore not "last
// one wins" — it is "both invisible". The pair must stay mutually exclusive by
// guard, and the queue rules must not drift into two copies (the divergence
// that `tests/shared-parser.test.ts` documents for the shell parser).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { activeHost } from "../extensions/rex-feedback/implementation.ts";
import { shouldActivateTmuxFeedback } from "../extensions/tmux-feedback/implementation.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const source = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf-8");

/** The rules themselves. A reader defining one of these has grown a second queue. */
const RULES = [
	"isFeedbackNote",
	"cloneNotes",
	"normalizeSnapshot",
	"reconstructFeedbackState",
	"normalizeQuote",
	"singleLineSnippet",
	"quoteBlock",
	"notesMatch",
	"formatNoteOption",
	"noteActionTitle",
	"buildFeedbackMessage",
];

/** The two readers. `feedback-core.ts` is the module they must not duplicate. */
const READERS = ["extensions/tmux-feedback/implementation.ts", "extensions/rex-feedback/implementation.ts"];

/** The shared vocabulary; a component that drops one silently loses a command. */
const SHARED_COMMANDS = ["feedback-capture", "feedback-send", "feedback-list", "feedback-clear", "feedback-help"];

describe("feedback-core is the only queue", () => {
	for (const rel of READERS) {
		it(`${rel} asks the shared module for the queue rules`, () => {
			assert.match(
				source(rel),
				/from "\.\.\/feedback-core\.js"/,
				`${rel} must import the shared rules from ../feedback-core.js. A private queue drifts silently in both directions — see the header of this file.`,
			);
		});

		it(`${rel} does not re-implement a rule`, () => {
			const src = source(rel);
			const redefined = RULES.filter((name) => new RegExp(`(function|const|let|class)\\s+${name}\\b`).test(src));
			assert.deepEqual(redefined, [], `${rel} redefines shared rules locally: ${redefined.join(", ")}`);
		});

		it(`${rel} registers the shared /feedback-* vocabulary`, () => {
			const src = source(rel);
			for (const command of SHARED_COMMANDS) {
				assert.match(src, new RegExp(`registerCommand\\("${command}"`), `${rel} no longer registers /${command}`);
			}
		});
	}
});

describe("the host guards are mutually exclusive", () => {
	const envs: { label: string; env: Record<string, string | undefined> }[] = [
		{ label: "plain host", env: {} },
		{ label: "tmux host", env: { TMUX: "/tmp/tmux-501/default,1,0" } },
		{ label: "Rex pane", env: { REX_BLOCK: "block:01a28678" } },
		{ label: "tmux inside a Rex pane", env: { TMUX: "/tmp/t,1,0", REX_BLOCK: "block:01a28678" } },
	];

	for (const { label, env } of envs) {
		it(`${label}: exactly one component may own the /feedback-* names`, () => {
			const tmuxOwns = shouldActivateTmuxFeedback(env);
			const rexOwns = activeHost(env);
			assert.notEqual(tmuxOwns, rexOwns, `${label}: both guards said ${tmuxOwns ? "tmux-feedback" : rexOwns ? "rex-feedback" : "nobody"} — the bare command name needs exactly one owner`);
		});
	}

	it("an empty REX_BLOCK is not a Rex host for either guard", () => {
		const env = { REX_BLOCK: "" };
		assert.equal(activeHost(env), false);
		assert.equal(shouldActivateTmuxFeedback(env), true);
	});
});
