# <Project Name>: Coordinator

Owner: <owner>.
Created: <YYYY-MM-DD>.
Last sync: <YYYY-MM-DD>.
Links: <epic / PR / issue URLs>.

## Lanes

| Child | Goal | Worktree | Base SHA | Status | State / Report |
|---|---|---|---|---|---|
| `<name>` | <short goal> | `<path>` | `<40-char sha>` | planned | `STATE-<name>.md` |

## Open decisions

| # | Question | Owner | Recommendation | Status |
|---|---|---|---|---|
| D1 | <question> | <owner> | <option> | open |

## Decisions log

- <YYYY-MM-DD>: <decision and rationale>.

## Verification checklist

- Inspect `git status`, `git diff --stat <base>..HEAD`, and actual code changes.
- Verify commit ancestry against the released base SHA.
- Run focused tests independently. Do not trust green summaries alone.
- Record accepted SHA, evidence, and remaining limitations before closing a child.
