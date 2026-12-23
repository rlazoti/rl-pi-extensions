# coordinator

Project coordinator extension for Pi inside tmux. Removes manual copy-paste between a coordinator session and its child sessions while keeping you in control of scope and remote writes.

Project files live in `~/.pi/coordinator/<project>/` so multiple coordinators can run at once from the same working directory without crossing mailboxes.

## Commands (human only)

| Command | Effect |
|---|---|
| `/coord` | Opens the two-tab Coordinator TUI popup (`Children` and `Settings`). In a normal session, lets you start a coordinator project (`Enter`/`i`) or edit settings (`Tab`). |
| `/coord settings` | Opens the popup directly on the `Settings` tab (`~/.pi/agent/coordinator.json`). |
| `/coord init <name>` | Creates or attaches `~/.pi/coordinator/<name>/` and makes this session its coordinator. Asks before replacing another coordinator. |
| `/coord list` | Shows all children (running, waiting, queued, offline, closed), rounds, worktree, and waiting mail, without starting a model turn. |
| `/coord open <name>` | Reopens an offline or closed child (split pane or new window per `launchMode`) with `pi --session <file>` and restores its role. Asks before reopening a closed child, and offers a fresh start if Pi closed before turn 1 wrote a session file. |
| `/coord close <name...>` / `/coord close --all` | Ends one or more children, closes their tmux pane(s), rebalances the split layout, frees their slots, and removes coordinator-created worktrees that are clean with no unpushed or unmerged detached commits (asks before force-removing dirty or unmerged ones; never deletes external worktrees you created yourself, `read_only` worktrees, or primary repo checkouts). Keeps session `.jsonl` files and STATE/REPORT files. |
| `/coord cleanup` | Sweeps worktrees of already-closed children using the same safety rules (useful after integrating detached child commits or merging a PR). |
| `/coord pause` / `/coord resume` | Stops or restarts delivery and queue promotion for the project. |
| `/coord rounds <name> <n>` | Sets the child's correction round budget (1 to 20). |
| `/coord level <name> ask\|bounded` | Sets the child's autonomy level. |

## Tools

- `child_start` (coordinator): starts one child or a batch (`children: [...]`) with **one** confirmation dialog from you. Omitting `worktree_path` auto-creates a detached git worktree at `~/.pi/coordinator/<project>/worktrees/<name>` from the current repo. Launches up to `maxRunningChildren` immediately and queues the rest.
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
| `launchMode` | `"split"` | `"split"` opens children as panes in the coordinator window (`main-vertical` layout, keeping one workstream per window); `"window"` opens each child in a detached tmux window |
| `baseDir` | `~/.pi/coordinator` | Base folder for projects (`PI_COORDINATOR_DIR` overrides) |
| `guardedCommands` | `git push`, `gh pr` writes, `gh issue` writes | Full list of CLI command prefixes that require user confirmation before running. Edit via `/coord settings` to add your own CLIs, remove defaults, or clear the list (`[]`) to turn the guard off |

Invalid values fall back to defaults with a warning.

## Safety and limits

- **Fork safety:** `/fork` and `/clone` copy entries into a session with a new ID. The extension checks `saved.sessionId === currentSessionId`, so forks never inherit a coordinator or child role.
- **Idle-only delivery:** incoming mail waits while you are typing in the editor, while a dialog is open, or while the session is busy. Pending messages batch into one turn and are marked delivered only after their IDs appear in the recipient's session entries.
- **Remote-write guard:** active in coordinator and child sessions only. Uses `extensions/shell-command.ts` to match bash commands against `guardedCommands` (pre-populated with `git push`, `gh pr` writes, and `gh issue` writes, and fully editable in `/coord settings`), asking you to confirm the exact command (blocks without UI). Clear `guardedCommands` (`[]`) to turn it off. This prevents mistakes; it is not a security barrier, and `AGENTS.md` rules still apply.
- **tmux only in v1:** all tmux and git worktree launch code lives in `launcher.ts`.

## Bundled skill

This extension bundles the `project-coordinator` skill and its templates under `skills/project-coordinator/` and registers them through Pi's `resources_discover` hook. Installing `rl-pi-extensions` and enabling `coordinator` brings the skill on every machine; disabling `coordinator` unloads it.
