# Design: project scope for knowledge files

Status: **one switch (`scope.mode: off | on`) with automatic project identity, default `on`,
from 2026-12-02.** The owner's rule: "at most on and off ... pi + the memory extension should be
smart enough to map a scoped project when needed and know when to retrieve from one project or
from all knowledge." The
2026-11-08 build (four modes, hard filter, basename-or-`scope.name` identity) is the section
below and stays as the record of what was measured then. Read "Revision 2026-12-02" first.

## Revision 2026-12-02: one switch, identity from a path, rank instead of filter

The owner's objection to the 2026-11-08 build: four modes and a JSON map are setup work, and
setup work is a feature that is not on. "A project is a place (path)" — Git is not required and
the folder name alone does not identify it, because `…/web/mouse-trap` and `…/mobile/mouse-trap`
are two projects with one name. Three requirements, from the same conversation:

1. associate a project automatically when there is something project-specific to remember;
2. let the *question* decide which projects to read, with the directory as the default only;
3. keep the reliability machinery automatic — and do not let "automatic" mean "switch on an
   experiment": a weak match does not prove the bank holds no decision.

### The switch

| `scope.mode` | Behaviour |
|---|---|
| `off` | Nothing scope-related is injected; the block is byte-identical to a bank that has no scope code. |
| `on` | Project identity is resolved from the directory, notes are filed into `knowledge/<id>/`, and rank follows the project. Nothing is hidden. |

`auto`, `explicit` and `mapped` are read as `on` so an existing config keeps working, and
`/memory scope` names the value it replaced. `scope.name` and `scope.roots` stop being setup and
become overrides: a name forces the id, `scope.roots` forces directory→id pairs and wins over
detection. `/memory project here [name]` and `/memory project forget <id>` write the same
learned map the extension maintains, for the one case no rule can decide (below).

### Identity: what makes a directory a project

`detectProject(cwd, home, tmpRoots, learnedMap, declaredRoots, overrides)` — pure over an
injected `isDirectory`/`entries` probe. Walk up from the resolved cwd and stop at the first
directory that is a root, where a root is one of, in this order:

| Source | Rule |
|---|---|
| `override` | A directory in `scope.roots`; most specific wins; two ids for one resolved root leaves it unresolved. |
| `name` | `scope.name` set: that id, whatever the directory is. |
| `git` | Contains `.git` (directory or worktree file). |
| `marker` | Contains a file that says *this is a project*: `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, `.pi-project`, or a build manifest (`package.json`, `pyproject.toml`, `setup.py`, `Cargo.toml`, `go.mod`, `CMakeLists.txt`, `Makefile`, `meson.build`, `pom.xml`, `build.gradle`, `Gemfile`, `composer.json`, `*.sln`, `*.xcodeproj`). |
| `declared` | The directory appears as a path in `core/activeProjects.md` — the list the owner already keeps for another purpose. |
| `learned` | The directory is in `.scope-paths.json`, because it resolved as a project earlier. |
| `fallback` | Nothing above matched and the directory is not refused: the first directory the walk reached claims itself. |

Never a root: `$HOME`, `/`, and any directory at or under a temp root (`/tmp`, `/private/tmp`,
`/var/folders`, `$TMPDIR`). A root must exist and be a directory.

**A project is a place, so a directory that is not refused claims itself.** A project needs no
Git repository and no marker file; a tree with nothing to read is still somewhere the owner works.
The refusal list is what keeps the guess out of the places that are not projects: the bank's own
home, temporary trees, the filesystem root. Those produce **no claim**: every knowledge folder
competes on its own score, filing guidance says the flat path, nothing is hidden, and
`/memory scope` says which directory was refused. This replaces the 2026-11-08 "fail closed for
project folders", which the 2026-12-01 log measurement showed is the wrong failure — a session
started in `$HOME` or `/tmp` had every project folder withheld by a scope named `rodrigolazoti`
or `tmp`.

The id is the basename with leading dots stripped (a dot folder is invisible to the index, so
`~/.emacs.d` files flat). When another directory already holds that id, the parent basenames are
prepended one at a time (`web-mouse-trap`), then a numeric suffix. The learned map is the
authority and never re-assigns an id a directory already has, so a second checkout of one
project keeps sharing the first one's id — which is what a second checkout needs.

### Retrieval: rank before the floor

The 2026-10-27 table above is the reason: the hard filter "removes files from other projects and
nothing else", and the 2026-12-01 log measurement found 6 % of injected notes from another
project against a 3-file knowledge budget — so the lever is *which three win*, not which are
allowed to compete. A weight multiplies the BM25 score after `MiniSearch` returns it (BM25
statistics are untouched, so every recorded score in the bank stays comparable — the rejected
per-scope corpora would have changed them).

| Candidate note | Factor |
|---|---|
| Flat `knowledge/*.md`, `knowledge/shared/`, core, history | 1 |
| `knowledge/<active>/` | 1 |
| `knowledge/<other project>/` | `FOREIGN_PROJECT_WEIGHT` (0.6) |
| Any note whose project the *question* names | 1, and the active project takes the penalty instead |

Applied in both places that rank knowledge — automatic injection (`selectContext` →
`searchForContext`'s `weight`) and `memory_search` (before fusion) — and reported: the tool
result names the project, the directory it came from, and how many notes were ranked down. A
note the question names is never ranked below one it does not. `memory_search` still searches
the whole bank, exactly as documented since 2026-11-08.

**The limit of guessing from a path** is where inside a project the session started. A marker
halfway up the tree is the only thing that fixes the boundary, so a bare tree claims the
*deepest* directory the walk touched: `/work/p/src` is `src`, not `p`. The alternative — the
outermost bare directory — would merge every project under `~/Projects` into one folder, which
is the worse failure because it is silent. `scope.test.ts` pins the choice, and
`/memory project here <id>` overrides it for the folder the owner actually means. Same-name
siblings are separate projects by the same rule (`web-mouse-trap`, `mobile-mouse-trap`), which is
what the 2026-12-02 requirement asked for; a bare tree with nothing to read
(`~/Projects/Desktop/C++/JogoForca`, a 2005 VCL tree) is claimed by its own basename instead of
waiting for a command.

### What this does not claim

No claim is made that this improves reliability, cost, or the truth of what gets injected. It
changes which note wins a slot and where a new note is filed. The frozen scope corpus measures
the cost: eight cases, same document names in different project folders, required recall 10/10
and relevant slots 15/20 — one foreign note reaches a slot in each two-project case, which is what
ranking instead of excluding buys and costs (`npm run eval`, and `evaluation.test.ts` keeps the
labels). The owner's bank has since been measured, on a copy, after filing 31 notes into project
folders by one rule (the note's own text names exactly one project directory). Thirteen cases, real
project directories, the same prompt with scope off then on, keyword search only: wanted note
present **13/13 both ways**; slots belonging to a project other than the session's went **5 → 3**,
and the 3 that survived are exactly the cases whose *question* named that project — "let the
question decide", measured rather than asserted. The two that went were a BudgetKite style note in a
PencilSprig session and a port note in the legacy-game session: demoted, then refused by the
`balanced` floor. That collision is inherent — the weight is applied before the cut and before
`topScore`, on purpose, because applying it afterwards promotes nothing — so a bank that wants a
demotion never to become exclusion lowers `retrieval.minRelativeScore`. Scope itself still removes
nothing. Rodrigo accepted this measured collision on 2026-12-03 and kept `minRelativeScore: 0.4`: required recall was
unchanged, and the withheld notes were unrelated to their prompts. If a needed foreign note fails to appear, revisit
the weight's placement before the cut; do not lower the global floor first. Hand filing also has to rewrite the notes that quote the old path: 98 references lived in
48 files, and `history/` is deliberately left alone because a daily file records what was true that
day (`/tmp/scope-ab/` holds the run, the plan, the archive and the revert list).

What shipped as designed from the 2026-11-08 build: path-derived eligibility (`knowledge/shared/`
and flat `knowledge/*.md` global; `knowledge/<id>/` per project), `/memory scope`, and doctor
reporting the claim, its evidence and the folders that are foreign here.

What differs from the sketch, and why:

- The scope line goes in the injected header only when the mode is not `off`, so a bank that
  never enables scoping keeps byte-identical model context (asserted in `handlers.test.ts`).
- **Retrieval ranks instead of filtering.** `fileScope(path)` still answers "which project is this
  note in" and is now used twice in `search.ts`: once as a pre-filter (the retired modes could
  still be given a `scope` argument), once as the weight. A hard filter was removed after the
  2026-12-02 review found it was still running against a *resolved* scope too, so notes were
  excluded from a prompt whenever any project was claimed — the opposite of the rule above.
  `scope.test.ts` proves a foreign note still reaches a slot and `handlers.test.ts` proves every
  folder stays listed in `/memory scope`.
- A directory claims itself rather than waiting for a command, so filing works on the first prompt
  in a directory nobody has mapped. `/memory project here <id>` is an override for the boundary
  case above, and refuses what detection refuses: the command now takes the same home/temporary
  guard, so it can no longer record a sighting nobody honours.
- Scope is recomputed per prompt from `ctx.cwd`, not only at `session_start`: one process can
  serve prompts whose session cwd differs, and a scope cached at startup would be wrong there.
- Rejected-alternatives table stands unchanged, including per-scope corpora (filter after
  scoring, so recorded scores and thresholds stay valid).

Evidence: `scope.test.ts` (predicates, detection order including `fallback`, refusal list,
ranking position and named-project rank), `handlers.test.ts` (real injection header, foreign notes
still reachable, search labels, the one-scope-switch default, byte-compatibility when off,
`/memory project here` refusing a temp tree), `fixtures/retrieval/scope-corpus.json` through the
shipped handler under both retrieval policies (strict), and `/memory scope`/`doctor` output.

## Problem

Every knowledge file is one corpus. A note written for one project competes with every
other project's notes. The motivating case is real: a file titled
"Concurrent writes (two agents, race, lost update, overwrite, locking, shared bank)"
matches a prompt about a merge conflict in an unrelated repository, and the agent then
reads a note about its own extension while fixing its app.

## What scoping fixes, and what it does not

Measured on a 7-file fixture bank, run once per scope, 12 prompts each:

| Scope active | Wanted file still injected | Injected files on unrelated prompts |
|---|---|---|
| `webapp` | 2 / 2 | 5 before, 5 after |
| `api` | 2 / 2 | 5 before, 4 after |
| `pi-memory3` | 2 / 2 | 5 before, 5 after |

Read the last column carefully. **Scoping removes files from other projects. It does not
remove noise from the files that remain eligible**, because the noise comes from generic
words in the eligible files, not from the wrong files being present. Do not approve this
design as a fix for injected filler. Those are two problems.

## Layout

```
knowledge/shared/        eligible in every project
knowledge/<scope>/       eligible only when <scope> matches the current project
knowledge/foo.md         eligible always (today's behaviour, unchanged)
```

Files directly in `knowledge/` stay global. Nothing moves, so an existing bank behaves
exactly as it does today. Enabling the feature means choosing a scope and moving files in.

## Detecting the scope

1. `ctx.cwd`, already available to the extension.
2. Walk up to the nearest `.git` directory. Use its directory name. That is the project.
3. No git repository: use the `cwd` basename.
4. Config `scopeName` overrides both. Config `scopeMode` is `"off"` (default), `"auto"`,
   or `"explicit"` (require `scopeName`, never guess).

Detection runs at `session_start` and is stored on `state`, not on disk: a bank is shared
by many projects, so the scope belongs to the session. Because it is guessed, say where it
came from — the injected header gets `scope: pi-memory3 (git)` and `doctor` prints the same
line. A wrong guess must be visible, and `scopeName` must be the documented cure.

## The rule

One predicate, derived from the path at read time. Nothing is stored, so a moved file can
never disagree with its own location:

```ts
scopeAllows(path, scope) =
    !path.startsWith("knowledge/")            // core, templates, history: unchanged
 || path.startsWith("knowledge/shared/")
 || (scope !== null && path.startsWith(`knowledge/${scope}/`))
```

`scopeMode: "off"` makes it return true for everything, which is today's behaviour.

## Injection filters, search labels

This asymmetry is the core of the design, and it is deliberate:

- **Injection** drops files outside the scope. It runs on every prompt, unasked, and the
  model cannot decline what it is shown.
- **`memory_search`** keeps every file and prefixes each hit with its scope. Asked
  questions are asked on purpose. Filtering them would make "what do I know about X"
  unanswerable across projects, and an agent that finds nothing writes a duplicate.

## Writing files

A guideline, not a rule enforced by code: a note about one repository goes in
`knowledge/<scope>/`; a note about the environment, the machine, or the user goes in
`knowledge/shared/`. When in doubt, use the scope — a file that is too narrow is merely
missing, a file that is too broad is noise in every project.

`/memory scope` prints the active scope, how it was detected, and the folders present.

## Cost and rejected alternatives

| Option | Why not |
|---|---|
| `PI_MEMORY_DIR` per project | Already works, zero code, but it splits the whole bank: core files and history are meant to be shared. Right tool for a hard wall, wrong tool for a partition. |
| Store a `scope` column in the index | A derived column rots when a file is moved, which is how `index.csv` died. Derive from the path instead. |
| Tag files with frontmatter | The model must remember to write the tag, and forgets. A directory cannot be forgotten. |
| Per-scope BM25 corpora | Changes every score in the bank, so every recorded number and every test threshold becomes wrong. Filter after scoring, not before. |

## Failure modes

- **Two checkouts of the same repository, or two projects with the same name** share a
  scope. Accepted; `scopeName` fixes it.
- **A renamed project directory** orphans its files. `doctor` lists every scope present
  with its file count and marks the ones not eligible now, so an orphan is visible.
- **A `shared/` file is noise everywhere.** In the run above the shared fixture matched 4
  of 5 unrelated prompts. `shared/` must stay small, and the guideline should say so.
- **A scope with no files** behaves exactly like today.

## Test plan

1. A file under another scope is never injected; the same file is still returned by
   `memory_search`, labelled.
2. `shared/` is injected in two different scopes.
3. Flat `knowledge/*.md` is injected in both scopes (back-compatibility).
4. `scopeMode: "off"` reproduces today's output byte for byte.
5. `doctor` shows scope, detection source, and an orphaned scope.
6. Extend the `injection-eval.test.ts` fixture with two scopes and assert the bleed case
   from the Problem section is gone.

## Recommendation

Build it only when cross-project bleed is observed in a real bank, not in the fixture. The
measured benefit is narrow and the cost is a new concept in the guidelines. Until then the
two zero-code levers are `PI_MEMORY_DIR` for a hard wall and better alias discipline — the
noise in every run above came from common words in alias lists, which is a writing problem.

## Source
- Rodrigo + AI, 2026-12-02, revision above: the owner asked for "at most on and off", for
  automatic project association, and for the question to decide the read scope; a project is a
  path, not a Git repository. Weights are a starting point, not a tuned value, and are pinned as
  constants so a measurement can change one number.
- Rodrigo + AI, 2026-10-27, design requested in the pi-memory3 session; tables from a
  simulation over the `injection-eval.test.ts` corpus (scratch test, since deleted).
