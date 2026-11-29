# powerline-footer

A powerline-style status bar drawn in the editor's top border, plus the small
editing things that were easier to carry there than in five extensions: a stash
with history, model profiles you can cycle, a copy/cut shortcut, and a welcome
overlay that says what is loaded.

```text
 π  opus-4.6 · high  ⎇ root  ~/work/api  main ↑2 ●3  ctx 34%  ⬈ 12.4k  $0.41
```

## What it does

| | |
|---|---|
| **Status bar** | Segments rendered into the editor border, six built-in layouts, per-segment colors from a theme file |
| **Stash** | `Alt+S` parks the editor text (and its history) while the agent runs, and restores it if the editor is still empty afterwards |
| **Model profiles** | Numbered model + thinking-level presets; `Alt+Shift+Tab` cycles, `/model-switcher` picks |
| **Welcome overlay** | On session start: what loaded (extensions, skills, prompts) and the settings worth knowing. 30s countdown, any key dismisses |
| **Last-prompt echo** | The previous user message, kept visible while the agent works |

## Commands

| Command | Description |
|---------|-------------|
| `/powerline` | Open the config TUI (preset, last-prompt echo, welcome overlay, icon mode) |
| `/powerline <preset>` | Switch preset (`default`, `minimal`, `compact`, `full`, `nerd`, `ascii`, `custom`) |
| `/powerline on` / `off` | Enable or disable the bar |
| `/stash-history` | Browse the last 12 stashed prompts and re-insert one |
| `/model-switcher` | Open the profile selector |
| `/model-switcher add [model thinking [label]]` | Add a profile (interactive picker if no args) |
| `/model-switcher remove <n>` | Remove a profile by number |
| `/model-switcher <n>` | Switch to profile by number |

## Shortcuts

| Key | Action |
|-----|--------|
| `Alt+S` | Stash editor text (or restore / update an existing stash) |
| `Ctrl+Alt+H` | Stash history |
| `Ctrl+Alt+C` | Copy editor content |
| `Ctrl+Alt+X` | Cut editor content |
| `Alt+Shift+Tab` | Next model profile |
| `Ctrl+Alt+M` | Profile selector |

Override any of them under `powerlineShortcuts`. An invalid or conflicting
binding falls back to its default rather than being dropped silently.

## Settings

All in `~/.pi/agent/settings.json`.

| Key | Default | Effect |
|---|---|---|
| `powerline` | `"default"` | Preset name, or `false` to disable |
| `powerlineShortcuts` | — | Per-action key overrides |
| `powerlineIcons` | `"auto"` | `false`/`"off"`/`true`/`"on"` — glyph set |
| `powerlineDevRoot` | unset | What `dev_tree` looks for; **unset hides the segment** |
| `modelProfiles` | `[]` | `[{ "model", "thinking"?, "label"? }]` |
| `showLastPrompt` | `true` | Last-prompt echo |
| `quietStartup` | `false` | Skip the welcome overlay |

### dev_tree

The bar can name the workspace a checkout belongs to, but only if you tell it
where your work lives — nothing about anybody's folder layout is built in:

```json
{ "powerlineDevRoot": { "root": "work/trees", "name": "tree" } }
```

`root` is a path fragment (one or more components) that must appear at or above
the current directory. `name: "tree"` (default) labels by the component the root
contains — the checkout you are stood in or under. `name: "basename"` labels by
the folder the current directory is in. A bare string works too:
`{ "powerlineDevRoot": "trees" }`.

So with `"root": "work/trees"`, `~/work/trees/billing/src/api` shows `billing`.
Unset, the segment renders nothing.

### Theme

Colors come from `theme.json` next to the extension — see `theme.example.json`.
Missing keys fall back to the built-in scheme, and an invalid color name logs
once and uses the default.

## Presets

| Preset | Bar |
|--------|-----|
| `default` | pi · model · dev tree · path · git · context · cache · cost |
| `minimal` | path · git · context |
| `compact` | model · git · cost · context |
| `full` | adds hostname, thinking, subagents; abbreviated path |
| `nerd` | same detail, Nerd Font glyphs |
| `ascii` | plain glyphs, any terminal |
| `custom` | model · path · git over tokens · cost · context — a starting point to edit |

Segments: `pi`, `model`, `thinking`, `path`, `dev_tree`, `git`, `subagents`,
`token_in`, `token_out`, `token_total`, `cost`, `context_pct`, `context_total`,
`time_spent`, `time`, `session`, `hostname`, `cache_read`, `cache_write`,
`extension_statuses`. Separators: `powerline`, `powerline-thin`, `slash`, `pipe`,
`dot`, `chevron`, `star`, `block`, `none`, `ascii`.

## Behavior notes

- **Git status** is fetched asynchronously with a 5s TTL, and invalidated on
  file write/edit tool calls and on bash commands likely to change branch.
  Read-only probes set `GIT_OPTIONAL_LOCKS=0` themselves.
- **Responsive bar** — both rows pack in the preset's own order, and a segment
  too wide for what is left is skipped rather than ending the row: a narrower
  one behind it still takes the free columns. A segment that fits neither row
  (a long path in a 70-column terminal) is the only thing not shown. That means
  the branch keeps its place on the top bar; it does not guarantee it — a path
  long enough to fill the row will still push what follows below.
- **Stash auto-restore** only fires when the editor is still empty after the run.
  History persists to `~/.pi/agent/powerline-footer/stash-history.json` (12 most
  recent).
- **Icons** are auto-detected for iTerm, WezTerm, Kitty, Ghostty, Alacritty;
  `POWERLINE_NERD_FONTS=1`/`=0` forces it, `POWERLINE_NO_ICONS=1` disables them.
- **Nothing is written to settings.json** except through `/model-switcher`, which
  merges `modelProfiles` and refuses to overwrite a settings file it cannot parse.

## Tests

Runs on the repo's runner — `node:test` with type stripping, no test framework
dependency:

```bash
cd ~/Projects/Terminal/rl-pi-extensions

# the whole component
node --experimental-strip-types --import ./test-support/register.mjs \
  --test extensions/powerline-footer/*.test.ts

# one file
node --experimental-strip-types --import ./test-support/register.mjs \
  --test extensions/powerline-footer/segments.test.ts
```

The extension takes `{ git }` as an optional second argument to its factory, so
the tests hand it a recording fake instead of patching the module registry.
