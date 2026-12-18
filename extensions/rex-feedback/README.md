# rex-feedback

Inline feedback for [pi](https://github.com/earendil-works/pi-coding-agent) running inside [Rex](https://www.superlogical.com/rex) — select text in the scrollback, annotate it, send the bundle. The tmux-feedback workflow without tmux.

Queue, note editing, list, clear and the bundled send message are shared with [tmux-feedback](../tmux-feedback/) through `../feedback-core.ts`. Only the capture source differs.

## Requirements

- pi running inside Rex: the pane exports `REX_BLOCK`. Outside Rex the extension registers nothing.
- The `rex` CLI on `PATH` (bundled with the Rex app) for the event listener and `whoami`. Capture itself needs only `pbpaste`.
- Rex setting **Settings → Terminal → Selection → Copy on selection** enabled if you want drag-select to reach the clipboard. Double-click copies without it.

## Enable/Disable

Run `/rl-extensions` and toggle `rex-feedback`. Both tmux-feedback and rex-feedback may stay enabled in the picker: the host guard (`REX_BLOCK` present → rex owns `/feedback-*`; absent → tmux owns them) keeps exactly one active per pane. Changes apply after `/reload`.

## Workflow

1. **Read** — pi generates a long answer. Scroll up in Rex to review it.
2. **Select** — drag over the passage, or enter copy mode (**⇧⌘C**, `v`/`C-v` in the screen-grid prefix) and press `y` to yank and exit. Both put the text on the clipboard; the pointer stays at the bottom while you select, so there is no scroll jump.
3. **Capture** — press **Alt+F** or run `/feedback-capture`. An editor opens with the quoted selection.
4. **Annotate** — type your feedback and submit. Repeat for more notes.
5. **Manage (optional)** — `/feedback-list` selects a queued note to edit its feedback or remove it.
6. **Send** — `/feedback-send` delivers all remaining notes as one message. If the assistant is streaming, the bundle goes as a follow-up.

The status row shows `rex feedback N` while notes are queued.

## Commands

| Command | Description |
|---|---|
| `/feedback-capture` | Quote the latest Rex selection (event) or clipboard copy and queue feedback for it |
| `/feedback-send` | Send all queued feedback to the assistant |
| `/feedback-list` | Select a queued note to edit its feedback or remove it |
| `/feedback-clear` | Discard all queued feedback (with confirmation) |
| `/feedback-help` | Show workflow help and caveats |

Shortcut: **Alt+F** runs the same capture as `/feedback-capture`.

## How it works

Capture tries two sources, in this order:

1. **Event stream.** At `session_start` the extension checks `rex whoami --json` against `REX_BLOCK` and, when they agree, spawns `rex events -s <block> --json` and reads its JSONL stdout. A `terminal.selection_copied` event naming this block carries `text` (or `id` + `bytes` for oversized selections, which are read back through `rex block call … blob_read` pages until `eof`). The freshest event selection wins.
2. **Clipboard.** When no event has arrived, `/feedback-capture` reads `pbpaste`. Mouse copy-on-selection, copy-mode `y` and **⌘C** all write the clipboard, so this path covers every Rex copy gesture.

Feedback state persists in the pi session as `rex-feedback` custom entries; it survives restarts and tree navigation. The two components' queues are separate: a tmux snapshot is never read as a Rex one.

## Live measurement (Rex 1.0.1, API revision 31, 2026-12-17)

This is why the clipboard is the working path today, and the listener is opportunistic:

- **`terminal.selection_copied` does not fire.** With Copy-on-selection on, drag and double-click both put the text on the clipboard (confirmed via `pbpaste`), but neither the `rex events --json` stream nor a server-side `rex.on("terminal.selection_copied", …)` handler ever received the event — while other terminal events (`size_changed`, `title_changed`, `bell`, `directory_changed`, `client_connected`) flowed normally, including events for *other* blocks. The event may be broken, or reserved for agent-initiated `select_text`; the parser accepts it either way.
- **`REX_BLOCK` is set in every Rex pane** (the full block UUID, e.g. `block:01a28678-…`). It is the host guard.
- **The clipboard covers the gap**, which is what `docs/rex/03-Keyboard.md` itself prescribes (`copy-mode-save-selection`, "copies to the macOS clipboard").
- **A long-lived `rex events` connection can go silent** while its process and socket stay alive: a listener from session start received nothing for ~4 minutes, including a same-minute drag copy that did reach the clipboard. A fresh connection receives everything live (verified: block, session, and client events for actions taken the same second). The component therefore runs a watchdog: every 60 s it pings the stream with `rex client list` (the connect/disconnect pair of that probe is itself stream traffic), and a stream with no line for 150 s is killed and replaced. Process exit also restarts.
- **Session-internal API RPCs need the CLI**, not the MCP bridge (`rex.block.call` from inside a pane fails with `not_found`; `rex block call -b "$REX_BLOCK" …` succeeds) — used by the blob path only.

## Limits

- **Alt+F needs one Rex binding on non-US layouts.** The Option Key setting (Settings → Terminal) defaults to *automatic*: Option acts as Alt on US/ABC layouts and **types characters** on others — on the Canadian layout, ⌥F types `ƒ` and no `alt` event ever reaches pi (measured 2026-12-17; `rex send-key alt+f` does produce the `ESC f` that pi matches). Fix per-app: add `rex.bind("alt+f", "pane.send_key", { key = "alt+f" })` to `~/.config/rex/init.lua` and run `rex config reload` (this machine has it since 2026-12-17); or set Option Key to *sends Alt* globally, which also gives up typing accents inside Rex. `/feedback-capture` always works without either.
- **The clipboard is global.** Anything you copied last — from any app — becomes the quote. The editor title always shows what was captured before you type anything.
- **`REX_BLOCK` is not the only pane variable**: the listener checks `rex whoami` agrees before spawning; a dead server means clipboard-only capture, reported once at startup.
- **Blob path is capped** at 16 `blob_read` pages (15 MiB) so a stuck eof cannot loop forever.
- The extension requires pi's interactive mode (TUI). It does not work in print mode (`-p`).

## Tests

- `events.test.ts` — the parser as a table: wrapped/bare events, both name spellings, foreign blocks, malformed JSON, blob events with and without `bytes`.
- `implementation.test.ts` — capture order (event over clipboard, whitespace rules, blob paging with byte offsets), the queue/list/clear/send flows over a fake Pi, and the listener: malformed lines skipped, exit respawn, stale-stream restart, generation guard on the retired stream, watchdog teardown.
- `tests/feedback-core.test.ts` / `tests/feedback-shared.test.ts` — the shared queue and the guard-exclusivity architecture pin (see the repo AGENTS.md).

## License

[MIT](../../LICENSE)
