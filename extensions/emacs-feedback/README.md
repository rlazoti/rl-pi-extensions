# emacs-feedback

Source-region and Magit diff-line feedback from [Emacs](https://www.gnu.org/software/emacs/) for terminal Pi sessions.

Review Pi-authored source changes in Emacs, attach notes to selected source regions or Magit diff lines, send them to the matching Pi session, and ask Pi to address them.

## Requirements

- [Pi](https://github.com/earendil-works/pi-coding-agent) coding agent
- [Emacs](https://www.gnu.org/software/emacs/) 27.1 or newer

## Install

This extension is part of the [rl-pi-extensions](..) monorepo. Install the whole package:

```bash
pi install ./rl-pi-extensions
```

Load the Emacs client (included in this package):

```elisp
(add-to-list 'load-path "/path/to/rl-pi-extensions/extensions/emacs-feedback/emacs")
(require 'pi-feedback)
```

## Enable/Disable

Run `/rl-extensions` to toggle this extension on/off. Changes apply after `/reload`.

## Workflow

1. **Start** a terminal Pi session in the project you want Pi to change.
2. **Ask Pi** to make code changes.
3. **Review** the changes in Emacs (source buffers, Magit status/diff, or commit diffs).
4. **Select** a source region or exact diff lines to comment on.
5. **Run** `M-x pi-feedback-add` and enter your feedback note.
6. **Repeat** for all review notes.
7. **Send** with `M-x pi-feedback-send` to append a bundle to the matching Pi session inbox.
8. **Inspect** with `/emacs-feedback-list` in Pi.
9. **Address** with `/emacs-feedback-address` to ask Pi to fix the feedback.

## Commands

| Command | Description |
|---|---|
| `/emacs-feedback-address` | Send queued inbox feedback to the assistant and clear the inbox. Bundles are archived **before** sending and skipped when already archived, so a crash can never make notes be sent twice; a failed send rolls the archive back so the next run retries |
| `/emacs-feedback-list` | Show queued inbox feedback and any malformed inbox lines, then what the retention pass would remove (a dry run — it deletes nothing) |
| `/emacs-feedback-clear` | Discard queued inbox feedback (with confirmation) |
| `/emacs-feedback-cleanup` | Run the retention pass now instead of waiting for the daily one, and report what it removed |
| `/emacs-feedback-help` | Show setup, workflow, storage paths, and caveats |

## Storage

Uses local filesystem storage under `~/.pi/emacs-feedback/`:

```
~/.pi/emacs-feedback/
├── .last-sweep  # When the retention pass last ran, and how much it removed
├── sessions/    # Live Pi session descriptors
├── inbox/       # Per-session JSONL inboxes (Emacs appends feedback)
└── archive/     # Bundles archived by /emacs-feedback-address (before sending)
```

Descriptors are keyed by the **stable Pi session id** (`ctx.sessionManager.getSessionId()`, sanitized), not a random value per activation. Switching away from a session, resuming it, reloading, or restarting Pi re-creates the descriptor pointing at the **same inbox file**, so queued feedback stays reachable until you address or clear it. (Runtimes without a session id fall back to a random UUID per activation.)

## Retention

A session that dies without `session_shutdown` — crash, `kill -9`, closed terminal —
leaves its descriptor and, because the inbox is registered on start, an empty inbox
behind. Those files used to accumulate forever. `session_start` now runs a retention
pass, at most once a day, in the background:

| Removed | Condition |
|---|---|
| `sessions/<key>.json` | no other live Pi session holds the same `pid`, and the file has been idle a week |
| `inbox/<key>.jsonl` | holds **zero** bytes, no descriptor claims it, and it has been idle a week |

Never removed: an inbox with **any** content — a bundle whose send failed stays
queued indefinitely, which is the whole point of the queue — the entire `archive/`,
the live session's own files, anything idle less than a week, and anything whose name
is not a managed session file. The pass deletes files: it never deletes a directory,
never follows a symlink, and reports a `readdir` name that could point outside the
storage directory instead of building a path from it.

*Idle* is the file's own mtime, so an inbox Emacs has appended to is recent and kept
— the pass cannot race a feedback send it has not seen. A descriptor that is
unreadable, or names a pid no OS could have handed out, is not a live session: it is
kept for the week and then removed, since `sessions/` holds nothing else.

`/emacs-feedback-cleanup` runs the same pass immediately; `/emacs-feedback-list`
ends with its dry-run numbers. Measured on a tree that had accumulated 466 residue
files in three weeks: `would remove 21 stale descriptors and 445 empty inboxes
(7.7 KB); keeps 2 descriptors …, 0 inboxes with queued feedback` — nothing of yours
in that count, which is the property the rule is built around.

## Session Matching

Pi and Emacs match sessions by normalized project context:
- Pi records `projectRoot` (from `git rev-parse --show-toplevel`) and `cwd`
- Emacs uses `project-current` to find the project root
- A match occurs when `projectRoot` equals the Emacs project root, or `cwd` is inside it
- Stale descriptors (dead PID) are skipped automatically

## Caveats

- **Manual address**: Emacs does not auto-trigger Pi assistant turns. You must run `/emacs-feedback-address` manually.
- **Source regions only**: Works from real file-backed buffers. Scratch buffers and shell buffers are unsupported.
- **Diff line selection**: Magit/diff support requires selecting exact diff lines inside a single hunk — no whole-hunk fallback.
- **No commit hash feedback**: Open the commit and select changed diff lines instead.
- **Local filesystem only**: No cross-machine synchronization.
- **Retention is a week, not instant**: residue of a crashed session stays a week, and the daily pass runs on a session start — a machine that never starts a Pi session never sweeps. `/emacs-feedback-cleanup` forces it.
- **An inbox is deleted only when empty**: a session that queued feedback and was abandoned keeps its inbox until you address or clear it. Intended — nothing you might still want goes automatically.
- **Terminal sessions only**: No `pi-mono-ide` integration.

## License

[MIT](../../LICENSE)
