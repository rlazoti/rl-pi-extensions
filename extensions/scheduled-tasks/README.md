# scheduled-tasks

Run a prompt or a shell command on a schedule from inside Pi. One JSON file is
the store; the session that created a schedule owns it and fires it.

Four tools let the agent manage schedules: `scheduled_task_create`,
`scheduled_task_list`, `scheduled_task_update`, `scheduled_task_delete`. A pump
ticks every 30 s, advances due records, and dispatches them. `/scheduled-tasks`
opens a panel over the same file; a row above the editor counts down the next
fire.

## Files it writes

| Path | What |
|---|---|
| `~/.pi/scheduled-tasks/tasks.json` | the store: one JSON array of records |
| `~/.pi/scheduled-tasks/tasks.json.lock` | the store lock (cooperating writers) |
| `~/.pi/scheduled-tasks/logs/` | stdout+stderr of command fires, `<id>-<time>.log` |
| `~/.pi/agent/scheduled-tasks.json` | settings, optional, hand-editable |

Unreadable store bytes are renamed to `tasks.json.corrupt-<timestamp>`, never
read as records and never overwritten.

### `PI_SCHEDULED_TASKS`

The variable overrides the file's `storePath` and wins over it.

| Value | Store |
|---|---|
| (unset) | the config file's `storePath`, else the default |
| `""` (empty) | **everything off**: tools refuse, the loop never starts |
| `/abs/x.json` | that file |
| `./r.json` | that file, resolved against the session cwd |
| `~` / `~/x.json` | the default store / that file under the home directory |

## Settings (`~/.pi/agent/scheduled-tasks.json`)

| Field | Default | Rule |
|---|---|---|
| `enabled` | `true` | `false`: the loop never starts; tools and the panel answer one line |
| `intervalMs` | `30000` | pump tick, floored at `5000` |
| `storePath` | `~/.pi/scheduled-tasks/tasks.json` | overridden by `PI_SCHEDULED_TASKS` |
| `defaultProjectDir` | none (the session cwd) | fallback cwd for command fires |
| `notify` | `"failures"` | `failures` \| `all` \| `none` |
| `userQuietMs` | `30000` | ticks are skipped while a human typed more recently than this |

A malformed file or field falls back to its default and adds one warning line.
Nothing here breaks the session.

## Schedules

- Interval shorthand: `Ns`, `Nm`, `Nh`, `Nd` (one unit, `1s` … `365d`). Each
  fire sets the next slot one period later.
- Cron: five fields, local timezone. A six-field expression is refused with a
  message naming the seconds field. A cron whose horizon passes becomes
  `completed` by itself.
- `1h30m` is neither form and is refused at creation.

## What a fire does

The record is advanced **before** the dispatch is handed to the runner, inside
the store lock. A crash after the write cannot double-fire.

| Situation | Behavior |
|---|---|
| Slots missed (Pi closed) | collapsed to one dispatch; flagged *catch-up* (the prompt says so) when the lag exceeds one period |
| Fire due while the previous is running | skipped and counted (`skipCount`), never queued |
| Fire fails | the slot is held; the next dispatch waits `min(period × 2^failures, 6h)` past it; a success resets the streak; the first failure of a streak notifies |
| `runCount` reaches `maxRuns` (default 200) | record becomes `completed`, one notification |
| A human typed within `userQuietMs` | the tick does not run; the first post-quiet tick applies the missed-storm rule |
| Another session's record | never fires here — the session that created it owns it |
| Resume after a pause | the slot recomputes from **now**; the paused stretch never replays |

Prompt fires append a message to the owning session; command fires spawn the
shell in the record's project dir and write their log next to the store.

## `/scheduled-tasks` — the panel

Two sections: Needs Attention (failing schedules first, then ones whose slot
passed and did not fire) and Upcoming. Keys:

| Key | Action |
|---|---|
| ↑/↓, j/k | move |
| ⏎, →, e | detail with the fire's log tail (commands) |
| p | pause · resume — resume recomputes the slot |
| x | delete (completed records first, then the cursor) |
| / | find |
| q, Esc | close |

The list re-reads the store on every paint, so a write behind the panel shows
without a reload, and actions go through the store's lock: a record another
process deleted is answered "gone", never acted on twice. Keys are ignored
while an action is in flight; a refusal is a status line, never a throw. A
session without a UI gets one message instead of a panel. When the guard
refuses (disabled, `PI_SCHEDULED_TASKS=""`, store not openable) the command
answers one line and opens nothing — the panel never opens a file the engine
refused.

## The row above the editor

`⏰ name in 12m` — the soonest active countdown; red while that schedule is
failing. No active record with a slot: no row. It re-reads the file on every
paint, repaints at once when a tool writes the store, and polls every 30 s so
"later today" becomes "in 4m" without any event. The poll never keeps Pi alive
(it is unref'd), and shutdown takes the row with it.

## Limits

- Seconds-granularity schedules are impossible: cron is minute-based, the
  pump ticks at seconds but a schedule below a minute is a busy-poll.
- Catch-up flags only intervals. Cron has no period, so a late cron slot
  dispatches without the flag.
- The panel lists, pauses, resumes and deletes. It does not edit a schedule;
  `scheduled_task_update` (the tool) does.
- Schedules are session-bound: only the session whose id the record carries
  fires it. A new session never fires another session's records — open the
  panel and delete what nothing owns.
- `userQuietMs` only defers ticks. It does not cancel slots.
