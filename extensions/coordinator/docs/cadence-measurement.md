# Child activity cadence: the measured stall threshold

Written 2026-12-25 by the `cadence-measure` lane (T4) of `coord-improvements`.
This file is the evidence behind `stallAfterMs` — the threshold the advisory
stall tag (`stall-tag`, T5) will use. It changes no extension behavior.

## Method

Two recorded signals already exist for every coordinator child. Both were
measured over the real data on this machine with
`extensions/coordinator/scripts/measure-cadence.mjs` (the script contains the
stats core, the parsers, and the derivation; `measure-cadence.test.mjs` pins
them with fixtures):

1. **Coordinator log** — `<project>/.coord/log.jsonl`. One event per lifecycle
   boundary: approve, report, mail delivered. About five events per child.
2. **Child transcript** — the Pi session JSONL named by each child's
   `sessionFile` in `project.json`. One entry per message, tool call, tool
   result, and injected mail. This is the signal that tracks "doing something
   right now": while a child works, its transcript always has a newest
   timestamp, even when the coordinator log is silent.

For each group the script takes consecutive timestamp differences (gaps),
then reports count, p50, p90, p99, max, and the five largest gaps.

**Percentile rule.** Nearest-rank on the ascending-sorted gap list:
`rank(p) = max(1, ceil(p/100 × n))`, 1-based. No interpolation, so every
number below is exactly reproducible from the timestamps. Empty or
single-timestamp groups yield count 0 and no percentile; duplicate timestamps
yield zero gaps; malformed JSONL lines are counted and skipped, never thrown
over. In the tables, `—` means no gap exists.

## Dataset inventory (the run of 2026-12-25)

| Project | Children measured | Log events | Transcripts | Transcript entries |
|---|---|---|---|---|
| `rex-smoke` | smoke-a…g (7) | 45 | 7 (15–23 entries each) | 117 |
| `coord-rex-support` | backend-config, rex-launcher, wire-docs | 18 | 3 | 401 |
| `coord-confirm-child-start-setting` | confirm-core, panel-docs | 17 | 2 | 264 |
| `coord-improvements` | probe-classify (1 of 3; others had no session file yet) | 8 | 1 | 104 |

Totals: 4 projects, 13 child transcripts, 88 log events, 17 files,
**873 transcript gaps and 72 log gaps**. All data is from one day
(2026-12-24, 04:22 → 22:12 UTC). The command run:

```
node extensions/coordinator/scripts/measure-cadence.mjs ~/.pi/coordinator
```

## Measured gap tables (script output)

```
Signal: log
label                     gaps  p50      p90      p99      max
(coordinator)             19    23m10s   1.1h     11.4h    11.4h
backend-config            4     1.3s     19m31s   19m31s   19m31s
cadence-measure           1     21m53s   21m53s   21m53s   21m53s
confirm-core              6     3m31s    1.2h     1.2h     1.2h
panel-docs                4     1.0s     22m36s   22m36s   22m36s
probe-batch               0     —        —        —        —
probe-classify            2     429ms    21m51s   21m51s   21m51s
rex-launcher              3     17m23s   25m36s   25m36s   25m36s
smoke-a                   4     613ms    14m47s   14m47s   14m47s
smoke-b                   4     43.3s    13m44s   13m44s   13m44s
smoke-c                   5     55.9s    12m24s   12m24s   12m24s
smoke-d                   4     840ms    6m51s    6m51s    6m51s
smoke-e                   4     36.8s    6m07s    6m07s    6m07s
smoke-f                   4     41.9s    5m24s    5m24s    5m24s
smoke-g                   4     51.4s    4m32s    4m32s    4m32s
wire-docs                 4     1.1s     10.5h    10.5h    10.5h
— aggregate —             72    1m47s    44m23s   11.4h    11.4h

Signal: transcript
label                     gaps  p50      p90      p99      max
backend-config            106   656ms    28.6s    2m14s    3m05s
confirm-core              142   4.0s     28.8s    3m09s    7m
panel-docs                120   2.9s     24.0s    1m24s    5m37s
probe-classify            103   1.7s     29.0s    3m07s    4m08s
rex-launcher              122   1.6s     35.4s    2m22s    3m51s
smoke-a                   14    57ms     22.7s    24.0s    24.0s
smoke-b                   14    86ms     21.6s    26.1s    26.1s
smoke-c                   22    86ms     14.1s    19.9s    19.9s
smoke-d                   14    94ms     5.3s     22.7s    22.7s
smoke-e                   16    93ms     8.2s     19.7s    19.7s
smoke-f                   16    63ms     20.4s    23.7s    23.7s
smoke-g                   14    58ms     11.9s    29.1s    29.1s
wire-docs                 170   3.5s     37.3s    3m05s    5m30s
— aggregate —             873   1.5s     28.5s    3m05s    7m
  top gaps:
    7m    starting 2026-12-24T19:19:24.086Z in confirm-core
    5m37s starting 2026-12-24T20:00:29.348Z in panel-docs
    5m30s starting 2026-12-24T05:13:34.906Z in wire-docs
    4m08s starting 2026-12-24T21:44:26.054Z in probe-classify
    3m51s starting 2026-12-24T04:55:13.132Z in rex-launcher
```

The full per-file output (and machine-readable numbers) is one `--json` away
with the same command.

## Signal choice: the transcript signal wins

The transcript signal produces the smaller candidate and it is the one that
tracks live work:

- Transcript gaps are silence between recorded activity points. The largest
  observed — 419,744 ms — is a healthy child's real silence.
- Log events fire only at lifecycle boundaries. A log gap measures how long a
  child went without *reporting*, which bundles all silent work plus every
  human hour in the day: the worst observed is 41,136,610 ms (11.4 h of
  coordinator idle time), and even a busy lane's reports sit ~20 minutes
  apart. A stall timer of that size would never fire. Its derived candidate
  is shown below only as the rejected alternative.

Measured shapes of the largest transcript gaps (the top five, read back
against the entries around them):

| Shape | Entry pair | Largest observed |
|---|---|---|
| Model turn — tool result in, next assistant message out | `toolResult` → `assistant` | 337 s (panel-docs, long local-model thinking) |
| Command execution — tool call in, result out | `assistant` → `toolResult` | 66 s (wire-docs) |
| Healthy wait — child ended its turn, coordinator mail woke it | `assistant` → `custom_message` | 420 s (confirm-core) |

All three are live, healthy children writing nothing. The threshold must sit
above all of them, which is why the rule takes the overall observed maximum,
not a percentile. (For reference, the aggregate transcript p99 is 3 m 05 s —
below two of the five top gaps, so a p99-based default would have tagged
healthy children.)

## The rule

> Derived default = largest healthy transcript gap × safety factor, rounded up
> to a whole minute.

Arithmetic on the measured data:

```
419,744 ms × 2 = 839,488 ms  →  round up to a minute  →  840,000 ms (14 min)
```

**Derived default: `stallAfterMs = 840000` (14 minutes).**

Rejected alternative, same rule on the log signal:
41,136,610 ms × 2 = 82,320,000 ms (22.9 h) — not a stall timer.

**Why factor 2.** The dataset is one day and 13 children, so the observed
maximum underestimates the true tail: a session-file segment ends at a resume,
which cuts silences that straddle it; commands and test suites grow with the
repo; a loaded machine stretches model turns. The tag is advisory, and its
usefulness dies the moment it fires on healthy work — a stall icon that shows
up every afternoon stops being read. 2× keeps the worst observed healthy
silence (7 min) under the threshold with a full 7 minutes of margin, while a
genuinely wedged child is still flagged in under 15 minutes instead of after
a day. The margin is measured against this repo's work unit, too: the full
gate — `npm test` (2,493 tests, 29 s) plus the memory Vitest suite (26 s) —
runs end to end in about one minute, and the longest command silence
observed in any lane was 66 s. Fourteen minutes covers roughly fourteen full
gate runs, so healthy long-test work cannot reach it.

**Why round up to a minute.** The config value is human-readable, and rounding
up never lowers the threshold the measurement produced.

## Known caveats

- **Small dataset.** 873 transcript gaps and 72 log gaps, 13 children, one
  day (2026-12-24). The max statistic on a tail this thin is a floor, not a
  distribution — hence the safety factor on the max instead of a percentile.
- **Smoke children are trivial.** smoke-a…g are 15–23 entries each with max
  gaps ≤ 29 s. They pull the pooled p50/p90 down; the top five all come from
  the real lanes.
- **A transcript is one session segment.** `project.json` names one
  `sessionFile`; a resumed lane gets a new file, so the recorded wire-docs
  transcript spans 0.76 h inside an 11.3 h child lifecycle. A silence
  straddling a resume never appears as an in-file gap. The factor of 2 absorbs
  this under-count.
- **The log signal includes human hours.** Coordinator and mail-boundary gaps
  run to 11.4 h. That signal cannot set a stall threshold and is kept in the
  report only as the rejected comparison.
- **The largest gap was a healthy wait**, not work (confirm-core, 7 min
  waiting for a reply). A future `stall-tag` rule that exempts waiting states
  would make 14 min conservative; no rule today can observe a difference, so
  the measurement does not either.
- **Coordinator transcripts are excluded** from directory expansion — human
  idle time is not child work. An explicitly named transcript is still
  measured, attributed by its `coord-role` entry, then by `project.json`
  `sessionFile` maps, then by file name.

## Reproducing

```
node extensions/coordinator/scripts/measure-cadence.mjs ~/.pi/coordinator
node extensions/coordinator/scripts/measure-cadence.mjs <log.jsonl|transcript.jsonl|project-dir>... [--json]
node --experimental-strip-types --import ./test-support/register.mjs \
  --test extensions/coordinator/measure-cadence.test.mjs
```

Tests read only temp-dir fixtures. The `~/.pi/coordinator` run is a human
step, done here to produce the tables above. The rule and the derived default
are pinned as data in `measure-cadence.test.mjs`: a fixture transcript whose
maximum gap equals 419,744 ms must derive exactly 840,000 ms.
