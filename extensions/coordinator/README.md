# coordinator

Project coordinator extension for Pi inside tmux or Rex. Removes manual copy-paste between a coordinator session and its child sessions while keeping you in control of scope and remote writes.

Project files live in `~/.pi/coordinator/<project>/` so multiple coordinators can run at once from the same working directory without crossing mailboxes.

## Commands (human only)

| Command | Effect |
|---|---|
| `/coord` | Opens the two-tab Coordinator TUI popup (`Children` and `Settings`). In a normal session, lets you start a coordinator project (`Enter`/`i`) or edit settings (`Tab`). |
| `/coord settings` | Opens the popup directly on the `Settings` tab (`~/.pi/agent/coordinator.json`). |
| `/coord init <name>` | Creates or attaches `~/.pi/coordinator/<name>/` and makes this session its coordinator. Asks before replacing another coordinator. |
| `/coord list` | Shows all children (running, waiting, queued, offline, closed), rounds, worktree, and waiting mail, without starting a model turn. |
| `/coord open <name>` | Reopens an offline or closed child (split pane or new window per `launchMode`) with `pi --session <file>` and restores its role. Asks before reopening a closed child, and offers a fresh start if Pi closed before turn 1 wrote a session file. |
| `/coord close <name...>` / `/coord close --all` | Ends one or more children, closes their tmux panes or rex blocks/sessions (tmux layouts rebalance; rex has no layout command), frees their slots, and removes coordinator-created worktrees that are clean with no unpushed or unmerged detached commits (asks before force-removing dirty or unmerged ones; never deletes external worktrees you created yourself, `read_only` worktrees, or primary repo checkouts). Keeps session `.jsonl` files and STATE/REPORT files. |
| `/coord cleanup` | Sweeps worktrees of already-closed children using the same safety rules (useful after integrating detached child commits or merging a PR). |
| `/coord pause` / `/coord resume` | Stops or restarts delivery and queue promotion for the project. |
| `/coord rounds <name> <n>` | Sets the child's correction round budget (1 to 20). |
| `/coord level <name> ask\|bounded` | Sets the child's autonomy level. |

## Tools

- `child_start` (coordinator): starts one child or a batch (`children: [...]`) with **one** confirmation dialog from you (skipped when `confirmChildStarts: false`; see [Child-start confirmation](#child-start-confirmation-confirmchildstarts)). Omitting `worktree_path` auto-creates a detached git worktree at `~/.pi/coordinator/<project>/worktrees/<name>` from the current repo. Launches up to `maxRunningChildren` immediately and queues the rest.
- `child_send` (coordinator): sends a `correction`, `answer`, or `change` to a child.
  - For `bounded` children: `correction` (with unique `finding_id`, `acceptance_item`, and `evidence`, within `maxRounds`, and unchanged handoff) and `answer` (with a verbatim `handoff_quote` found in the handoff) send automatically, up to `maxAutomaticMessages`.
  - Always confirms with you: `ask`-level children, `change`, repeated `finding_id`, modified handoff, missing evidence/quote, or hitting `maxAutomaticMessages`.
  - Refuses at `roundsUsed >= maxRounds` and tells the coordinator to summarize for you (grant more with `/coord rounds <name> <n>`).
- `child_list` (coordinator): inspects children, queue, and waiting mail.
- `child_report` (child): sends `progress`, `done`, `blocked`, or `question` back to the coordinator mailbox. `done`, `blocked`, and `question` free the child's running slot.

## Settings (`~/.pi/agent/coordinator.json`)

| Setting | Default | Meaning |
|---|---|---|
| `maxRunningChildren` | `3` | Maximum children working at the same time per project |
| `correctionRounds` | `3` | Default correction round budget per child |
| `maxAutomaticMessages` | `10` | Total automatic message cap per child |
| `stallAfterMs` | `840000` | Quiet time (live pane, no recorded activity) that tags a running child ` stalled`. Display and log only — never a transition. `0` turns the rule off. See [Stall tagging](#stall-tagging-stallafterms) |
| `launchMode` | `"split"` | `"split"` opens children as panes in the coordinator window (`main-vertical` layout, keeping one workstream per window); `"window"` opens each child in a detached tmux window or a fresh rex session |
| `terminal` | `"auto"` | Which terminal runs children: `"auto"` follows the coordinator's own host (`TMUX` wins, else `REX_BLOCK`); `"tmux"` or `"rex"` forces one. No host means launches refuse, naming both |
| `rexBinary` | `""` (PATH lookup) | Path to the `rex` CLI when it is not on `PATH` (macOS app-bundle fallback applies) |
| `baseDir` | `~/.pi/coordinator` | Base folder for projects (`PI_COORDINATOR_DIR` overrides) |
| `guardedCommands` | `git push`, `gh pr` writes, `gh issue` writes | Full list of CLI command prefixes that require user confirmation before running. Edit via `/coord settings` to add your own CLIs, remove defaults, or clear the list (`[]`) to turn the guard off |
| `confirmChildStarts` | `true` | `false` makes `child_start` launch children without the confirmation dialog. Editable in the JSON file and on the `Confirm child starts` row in `/coord settings` (`←`/`→`, `Enter`/`Space` toggle it). See [Child-start confirmation](#child-start-confirmation-confirmchildstarts) |

Invalid values fall back to defaults with a warning.

## Child-start confirmation (`confirmChildStarts`)

By default `child_start` opens one confirmation dialog listing the children before any launch. Set
`confirmChildStarts` to `false` to launch without that dialog; the coordinator starts children on its
own. The setting is editable in `coordinator.json` and on the `Confirm child starts` row in the
`/coord settings` panel (arrow keys, `Enter`/`Space` cycle `true → false`).

- **Status bar:** when off, the status line shows `coord:<name> <n>/<max> auto…` — the `auto` tag is a
  standing reminder that launches skip confirmation.
- **Audit trail:** each auto-started child logs a `child_approved` entry with actor
  `coordinator-auto` and `details.autoConfirmed: true`, so auto launches stay distinguishable from
  user-approved ones in the project log.

Limits:

- **Auto is not headless.** A session with no UI (`!hasUI`) still refuses to start children; auto mode
  only skips the dialog, it does not launch where there is no interactive session.
- **You are still told.** One `info` notification fires per launch naming the children that started.
- **Invalid values warn and keep `true`.** A non-boolean `confirmChildStarts` falls back to the safe
  default (confirmation on) with a warning, never to `false`.

## Terminal backends (`terminal`)

`auto` reads the coordinator's own environment. A non-empty `TMUX` picks tmux — even when the
terminal also sits inside Rex, because children follow the pane the session lives in. Otherwise a
non-empty `REX_BLOCK` picks rex. An explicit `terminal` value always wins. With neither host,
`child_start` and `/coord open` refuse and name both hosts.

Rex launches (`terminal` resolved to `rex`, CLI found via `rexBinary` or PATH):

- `launchMode: "window"` — `rex new <project>:<child> --cwd <worktree> --env K=V… --json -- /bin/sh -c <launch>`.
  The child gets its own rex session; teardown `rex kill`s that session.
- `launchMode: "split"` — `rex run -b $REX_BLOCK --split=right --focus=false --cwd <worktree> …` adds a
  block beside the coordinator's own block without stealing focus. The block shares the
  coordinator's session, so teardown closes the block only — a split child is never torn down with
  a session kill, which would take the coordinator with it.
- The child's role travels as `--env` flags (`PI_COORD_ROLE`, `PI_COORD_PROJECT`,
  `PI_COORD_PROJECT_NAME`, `PI_COORD_CHILD`); the launch command itself is the same
  `env -u` hygiene string the tmux path uses.

Rex limits: closing does not rebalance any layout (there is no layout command; the tmux path is
unchanged); `--env` values persist with the rex terminal across app restore; rex needs the Rex app
reachable, named by `rexBinary` when `rex` is not on `PATH`; and a `split` launch without
`REX_BLOCK` (forcing `terminal: "rex"` from a tmux or plain terminal) falls back to one window
launch per child with a warning naming the fallback — it never anchors on a block that is not the
coordinator's.

The rex block id, window id, and session id are stored on the child record (fields
`tmuxPaneId`, `tmuxWindowId`, `rexSessionId`); split children store no session id on purpose.

## Liveness probes (`probeTmuxPanes`, `probeRexBlocks`)

One exec answers for every child at once. `probeTmuxPanes` runs one
`tmux list-panes -a -F "#{pane_id}"`; `probeRexBlocks` runs one
`rex block ls [-s <session>] --json`. Each returns a tri-state `ProbeResult`:

- `{ ok: true; ids }` — the host answered, and exactly these panes/blocks are alive. An id
  missing from `ids` is authoritatively **absent**. An empty `ids` (rex `{"blocks":[]}`,
  tmux empty output) is a real "nothing here", not a failure.
- `{ ok: false }` — **unknown**: the runner threw for any reason (timeout, missing binary,
  nonzero exit, signal), or the rex reply was not a blocks list (non-JSON, or a document that
  names no `blocks` array). Unknown is never evidence of absence.

Probe execs are capped at `PROBE_TIMEOUT_MS` (1500 ms) so a wedged server stalls the
coordinator for 1.5 s, not the runner's 30 s default; launch, close, and git execs keep their
own timeouts. `isTmuxPaneAlive` / `isRexBlockAlive` answer on top of the primitives and keep
their old boolean contract — unknown reads as "not alive" there; callers that must tell
offline apart from unprobed use the probe result directly.

### What the coordinator does with a verdict (`probe-cycle.ts`)

The reconcile pass, the promotion pass, and the status table share ONE batched
snapshot per consumer cycle — a map child-name → `Probe` built once and passed
between them. The call counts follow from the backends:

- **tmux:** one `list-panes` answers every child, in any mix of windows.
- **rex split:** children share the coordinator's session — one `block ls`, no `-s`.
- **rex window:** one `block ls` per *distinct* `rexSessionId` — the worst case for
  K children with their own sessions is K calls per cycle, never K × passes.

The tri-state is consumed at every decision point:

| Verdict | Reconcile (running child) | Promotion candidate (waiting/done/blocked with mail) | Table token |
|---|---|---|---|
| `alive` | stays running | promoted back to `running` (its pane still answers) | ` live` |
| `absent` | → `offline`, `child_marked_offline` logged | marked `offline`, not promoted | ` pane-off` |
| `unknown` | **stays running — nothing is written** | **skipped this cycle, retried next** | ` probe?` |

A fresh `queued` launch consults no probe — it has no pane to check yet.

`unknown` never writes project state and never logs an offline event; a wedged tmux
server or a missing rex CLI says nothing, so it moves nothing. A candidate skipped
for `unknown` needs no rescue: every later cycle (tick, `child_list`, tool calls)
re-runs promotion on its own snapshot, so the child is picked up as soon as a probe
answers. A fake that supplies only `isTmuxPaneAlive` / `isRexBlockAlive` keeps the
old two-valued semantics: the batched op derives from the boolean, so `false` stays
an authoritative absence there (see `probeMapFromSingleIdAnswer`).

## Stall tagging (`stallAfterMs`)

A child whose pane is alive but which has recorded nothing for `stallAfterMs` is *stalled*:
probably waiting on a prompt nobody answers. The tag is **advisory display only**. It never
changes `ChildRecord.status`, never sends mail, and never interrupts a child. The coordinator
cannot tell a stall from slow-but-working work, so nothing downstream may read ` stalled` as a
transition.

- **Rule (`stall.ts`, pure):** a child is evaluated only while `running` with an `alive` pane
  in the cycle's probe snapshot; `absent`/`unknown` panes belong to reconcile, never to the tag.
  Activity is the max of three candidates — `ChildRecord.updatedAt`, the session file's mtime
  (a stat failure just omits that candidate), and the newest `.coord/log.jsonl` entry naming
  the child. `child_stall_flagged` entries are excluded: the coordinator's own flag is not the
  child's activity, and counting it would postpone the episode it records. Quiet time above
  the threshold decides; nothing throws over a missing file or a garbage line.
- **Episodes:** on a new stall episode the coordinator writes `child.stallFlaggedAt` (that
  field only — `updatedAt` is the activity signal, so the flag write must not touch it) and
  appends exactly one `child_stall_flagged` log event. Newer activity than the flag starts a
  new episode, which earns its own event. Steady-state cycles write nothing.
- **Display:** the stall pass rides the existing reconcile tick with the **same** probe snapshot
  — no extra probe exec — and feeds the status line ` s:<n>` tag (present only while some child
  is tagged, same style as `q:<n>`), the text child table's appended ` stalled` token
  (`- w1 | running live stalled | …`, distinct from ` live` / ` pane-off` / ` probe?`), and the
  panel's `stalled` PANE value. The tag appears at the latest one poll cycle (≈2 s) after the
  stall starts and drops the moment recorded activity is newer than the flag.
- **Off and inert:** `stallAfterMs: 0` never consults the rule — no stats, no log scan, no
  flags, no tags, no events. Without a terminal host (no tmux, no rex) the whole feature is
  inert: the tag is for live panes and the liveness snapshot only exists with a host.
- **Threshold default:** `840000` ms (14 min) ≈ twice the measured median child report cadence;
  the measurement, its caveats, and a refresh command are in
  [`docs/cadence-measurement.md`](docs/cadence-measurement.md). Edit in the JSON file or on the
  `Stall threshold` row in `/coord settings` (steps by 60000 ms).

## Safety and limits

- **Fork safety:** `/fork` and `/clone` copy entries into a session with a new ID. The extension checks `saved.sessionId === currentSessionId`, so forks never inherit a coordinator or child role.
- **Idle-only delivery:** incoming mail waits while you are typing in the editor, while a dialog is open, or while the session is busy. Pending messages batch into one turn and are marked delivered only after their IDs appear in the recipient's session entries.
- **Remote-write guard:** active in coordinator and child sessions only. Uses `extensions/shell-command.ts` to match bash commands against `guardedCommands` (pre-populated with `git push`, `gh pr` writes, and `gh issue` writes, and fully editable in `/coord settings`), asking you to confirm the exact command (blocks without UI). Clear `guardedCommands` (`[]`) to turn it off. This prevents mistakes; it is not a security barrier, and `AGENTS.md` rules still apply.
- **Backend split:** all tmux and git worktree launch code lives in `launcher.ts`; the rex CLI lives in `rex-launcher.ts`. `implementation.ts` resolves one backend per launch (a `TerminalOps` object), so queue, mail, policy, and store logic are shared and the tmux path keeps its exact argv.
- **Detached-lane patch equivalence:** a detached worktree HEAD is safe when the exact commit is reachable from a branch ref, **or** when `git cherry` shows every detached patch already applied on the main repository's current branch. The coordinator merges lanes with `git cherry-pick -n` plus a fresh commit, which lands identical content under a different SHA; those lanes read as landed. A cherry-pick that changed content still blocks, reported as `N detached commit(s) with no patch-equivalent on <branch>`. If the check cannot run (main repo itself detached, or a failing `git cherry`), the inspection fails closed with the conservative "not on any branch" reason.

## Bundled skill

This extension bundles the `project-coordinator` skill and its templates under `skills/project-coordinator/` and registers them through Pi's `resources_discover` hook. Installing `rl-pi-extensions` and enabling `coordinator` brings the skill on every machine; disabling `coordinator` unloads it.

The stall-threshold evidence lives in [docs/cadence-measurement.md](docs/cadence-measurement.md): measured child activity gaps behind the derived `stallAfterMs` default, reproducible with `scripts/measure-cadence.mjs`.
