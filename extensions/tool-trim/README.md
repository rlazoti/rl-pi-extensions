# tool-trim

Deactivate the `source_check` tool at session start.

## What it does

At session start, the extension reads the active tool names with
`pi.getActiveTools()`. If `source_check` is in the list, it calls
`pi.setActiveTools()` with the same list minus that one name. If the tool is
not active, it calls nothing. The new list is a subset of the old list, so the
extension never adds a tool and never touches any other name.

The extension also runs the same rule at `agent_start`. It is a no-op there
when `source_check` is already inactive.

## Why

`source_check` comes from the `pi-web-access` package. A session audit of 32
sessions (2026-12-28, `~/Desktop/agent-optimization/findings.md`, item #9)
recorded 0 uses of it. It still appears in the tool set of every session, so
every model pays for its declaration. `pi-web-access` has no per-tool switch:
`webSearch.enabled: false` would also remove `web_search`, which is used. This
small local extension is the narrow lever.

Why the extra `agent_start` pass: pi-web-access is loaded as a package, after
extensions from `~/.pi/agent/extensions`. Handlers run in extension load
order, so pi-web-access's own `session_start` handler runs after this one and
rebuilds the active set from its recorded web-tool list. That rebuild can
re-add `source_check` after the session-start pass. `agent_start` fires after
every `before_agent_start` handler and before the first model request declares
the tool set, so this pass sees and trims the final set.

## Enable

The extension is inert until it is linked. Enable it with `/rl-extensions` or
by hand:

```bash
ln -s <repo>/extensions/tool-trim ~/.pi/agent/extensions/tool-trim
```

Then restart Pi or run `/reload`.

## Disable

Remove the symlink (`rm ~/.pi/agent/extensions/tool-trim`) and run `/reload`.

Re-activating the tool inside a running session (for example with `/tools` or
`web_enable`) works only until the next agent run starts: the `agent_start`
pass applies the rule again. Remove the symlink to keep `source_check` on.

## Tests

```bash
node --experimental-strip-types --import ./test-support/register.mjs --test extensions/tool-trim/*.test.ts
```

## Source

- Handoff `HANDOFF-tool-trim.md` (project tooling-fixes), 2026-12-29.
- Audit: 32 sessions, `source_check` 0 uses.
