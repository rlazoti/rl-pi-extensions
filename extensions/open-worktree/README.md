# open-worktree

`/inspect` (or `ctrl+alt+e`) opens your editor in **the worktree this Pi session worked in**, not the directory Pi was started in.

Pi's working directory never moves. When the agent does its work on another branch or in another worktree (`git worktree add -b fix-abc ../test-fix-abc`, `cd ../test-fix-abc && …`), a new tmux pane still opens in the original checkout. This extension reads the session back to find where the work happened and opens the configured command there.

`/inspect-changes` (or `ctrl+alt+g`) opens the same worktree to **review its changes**: it runs `changesCommand`, which is magit-status by default.

Enable **open-worktree** in `/rl-extensions`, then `/reload`.

## How it picks the worktree

1. **Guess.** It walks the session's tool calls from newest to oldest:
   - the folder of each successful `edit` or `write`
   - the directories in `bash` calls: `cd X`, `pushd X`, `git -C X`, `git --work-tree=X`, `git worktree add X`

   The first one inside a git worktree wins. With no such call, it uses Pi's own working directory. Nested calls (codemode) count too. `read` does not, because reading a file is not working in it.
2. **Confirm.** If the repository has more than one worktree, a picker lists them all: branch, path, `modified` when there are uncommitted changes, and `← last touched` on the guess, which is listed first. Enter opens it, Esc opens nothing. If the work happened in another repository, Pi's own repository's worktrees are listed too. With one worktree there is no picker, only a one-line notice.
3. **Refuse.** Check the session's latest branch (from `git checkout -b`, `git switch -c`, `git switch <branch>`, or `git worktree add -b`) in the repository where that command ran. If the branch exists there but has no available worktree, nothing opens. You get a message saying which branch and how to check it out. It never creates a worktree or switches a branch for you.

A worktree always has its branch checked out, so "worktree + branch" is just a directory.

**Which folder in it.** If Pi runs in a subdirectory of its worktree, the editor opens at that same subdirectory in the chosen worktree. In a monorepo the root is rarely where the session lives: Pi started in `~/world/trees/root/src/areas/platforms/banking` opens `areas/platforms/banking`, not `src/`. If you pick a sibling worktree, the same subdirectory opens there when it exists. If it does not exist there (an uncommitted folder, a sparse checkout), the worktree's root opens. The picker title and the notice name the subdirectory. A worktree of another repository always opens at its root, because Pi's place has no meaning there.

## Reviewing changes

`/inspect-changes` picks the worktree exactly like `/inspect`: the same guess, picker and refusal, and the same working directory. Only the command differs, and the picker asks *Review changes in which worktree?*. Outside any git repository it refuses with a warning, where `/inspect` would open Pi's directory, because there is nothing to review.

## Configuration

`~/.pi/agent/open-worktree.json`. Every field is optional. These are the defaults:

```json
{
  "command": "et .",
  "changesCommand": "et --eval '(magit-status)'",
  "mode": "takeover",
  "interactive": true,
  "tmux": { "split": "right" }
}
```

| Field | Meaning |
|---|---|
| `command` | Shell command. Its working directory is the folder opened (see *Which folder in it*). In a simple command, `{dir}`, `{worktree}`, `{branch}`, and `{repo}` pass that folder, the worktree's root, the branch name, and the main worktree path as arguments. |
| `changesCommand` | Shell command for `/inspect-changes`. Same working directory, placeholders and `mode` as `command`. The default starts Emacs in magit-status for the worktree's repository. |
| `mode` | `takeover`: pause Pi's screen, run the command in this terminal, come back when it exits (like `ctrl+g`). `tmux-split`: new pane next to Pi's. `tmux-window`: new window after Pi's. `background`: start it detached and return at once, for GUI clients. |
| `shell` | Absolute path of the shell that runs `command`. Defaults to `$SHELL`, else `/bin/sh`. |
| `interactive` | Run the shell with `-ic`, so aliases and functions from your rc files work (`et` is a zsh alias). Set `false` for a faster plain `-c` when the command is a real program. |
| `tmux.split` | `right` or `below`, for `tmux-split`. |
| `tmux.size` | tmux `-l` value: cells (`80`) or a percentage (`"40%"`). |

Examples:

```json
{ "command": "emacsclient -n {dir}", "mode": "background" }
```

```json
{ "command": "et .", "mode": "tmux-split", "tmux": { "split": "below", "size": "60%" } }
```

```json
{ "changesCommand": "tig status" }
```

In a simple command, use a placeholder as a complete argument (`{dir}` or `"{dir}"`) or as an option value (`--path={dir}`). Use a POSIX-compatible shell for these commands. If a command with placeholders uses pipes, redirection, shell expansions, or other shell syntax, `/inspect` warns and does not run it. For a complex command, use a script and pass the placeholders as arguments to that script.

A bad field falls back to its default, with one warning that names it. The warning is not repeated on every press. A missing file means the defaults.

## Takeover and the terminal

An interactive shell normally turns on job control. It moves into its own process group and takes over the terminal. When it hands the whole job to its last command (zsh does that for `-c 'et .'`), nothing is left to give the terminal back. Pi then comes back as a background process. The kernel stops it (SIGTTOU) the moment it redraws, and you land at your shell with Pi suspended.

Takeover guards against this twice:

1. **No job control in the shell it runs.** zsh gets `+m -ic`. bash gets `-ic 'set +m; …'`, because bash ignores `+m` on its command line. Other shells run unchanged. The tmux and background modes keep job control: a pane is the shell's own terminal, and a detached start has none.
2. **A reclaim before Pi redraws.** If another group still owns the terminal, a one-line `perl` program (Node has no `tcsetpgrp`) gives it back to Pi's group, and a notification says so. If that fails, a line printed before the redraw tells you to type `fg`, which resumes Pi.

## Limits

- `emacsclient --eval` runs in the Emacs server's directory, not the worktree, so `emacsclient -nw --eval '(magit-status)'` reviews whatever repository the server is in. The folder would have to be inside the elisp (`(magit-status "{dir}")`), and a placeholder inside a quoted string is refused. Use `emacs`/`et`, or a script that receives `{dir}` as an argument.
- The tmux modes need Pi to be running inside tmux, and say so otherwise. They never fall back to another mode.
- `takeover` needs Pi's terminal UI. In RPC mode, use a tmux mode or `background`.
- With job control off, `ctrl+z` inside the command suspends Pi along with it, the same as in Pi's own `ctrl+g` editor. `fg` brings both back.
- The reclaim needs `perl` (shipped with macOS and most Linux). Without it, a shell other than zsh or bash that keeps the terminal can still suspend Pi, and nothing is printed.
- `background` only reports a failure to start. It cannot see the program exit later.
- Directories it cannot read statically are skipped, not guessed: `cd $DIR`, `` cd `…` ``, globs, `bash -c "…"`.
- `git checkout <x>` is not taken as a branch choice, because `<x>` may be a file or a commit.
- The `modified` mark comes from `git status` with a 1.5 s timeout per worktree. On a very large checkout it may be left off.

## Tests

`npm test` covers five files:

- `infer.test.ts`: the guess as a table of session histories
- `worktrees.test.ts`: the porcelain parser, the refuse rule, and the subdirectory mapping (including a symlinked path and a file that is not a folder to open), plus a real git repository with a second worktree and a branch that is not checked out
- `config.test.ts`: the config file
- `launch.test.ts`: the launch plans, including quoting checked by a real shell
- `terminal.test.ts`: the reclaim, plus a real pseudo-terminal (python3 `pty`) where a node process standing in for Pi runs the planned zsh and bash takeovers and checks it still owns the terminal afterwards. The bug's shape (`zsh -ic` with one command) is reproduced there, then reclaimed. These tests skip when python3, perl or the shell is missing.

`implementation.test.ts` drives the extension through a fake Pi against real git repositories. One test starts a real detached process and checks it ran in the chosen worktree.
