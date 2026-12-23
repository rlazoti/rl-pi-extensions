# Handoff: <child name> (child of COORDINATOR.md)

Read first: `COORDINATOR.md`.
Write progress and decisions only in `STATE-<name>.md` (or `REPORT-<name>.md`). Do not edit `COORDINATOR.md`.

## Goal

<1 to 3 sentences stating the exact outcome.>

## Where

- Repo: `<repo path>`
- Worktree: `<worktree path>`
- Base SHA: `<exact 40-char sha>`
- Mode: `<isolated worktree | read-only>`

## Exclusive ownership

- May edit: `<files or directories>`
- Do not touch: `<out-of-scope files>`

## Design already decided

- <bullet per settled design choice>

## Acceptance criteria

1. <criterion A1>
2. <criterion A2>

## Worktree gotchas (optional)

- <migrations, local services, test commands specific to this worktree>

## Reporting back

Call `child_report` with `status` (`done`, `blocked`, `question`, or `progress`), `summary`, `commit`, and `report_path`.
