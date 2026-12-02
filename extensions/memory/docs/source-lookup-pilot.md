# Source lookup pilot: did Rodrigo's own words answer questions the bank could not?

Probe code: `extensions/memory/docs/probes/source-lookup/` (`build_index.py`, `rank.py`,
`source_look.py`, `run_pilot.py`, `cases.json`); `answers.json` is written by `run_pilot.py`. Measured
2026-12-03. Nothing here is shipped code: the probe reads `~/.pi/agent/sessions` and writes only inside its own directory.

## The question

The essay <https://hatchery.build/blog/the-bitter-lesson-for-agent-memory> argues for keeping raw
transcripts and searching them at query time instead of pre-compressing everything into notes.
Test it on this machine instead of arguing it: 12 labelled questions, three arms, one model.

* **A — notes only.** What the bank alone says. This is today's behaviour.
* **B — notes + one citation.** Same notes, plus the top-ranked user turn verbatim with its citation.
  A and B differ by exactly one block, so their gap is the citation and nothing else.
* **C — agentic.** Same notes, no citation, and `source_look.py` offered as a command, bash allowed.

Answerer: `pi -p --no-session` on the session's own model
(`strata/qwen3.8-flash-next-unsloth-ud-q4_k_xl`). Labels were written and hashed before any arm ran.
Grading: read every answer against its label (no judge model).

## The corpus

4,144 user turns and 2,792 assistant statements from 304 session files, 2026-04-30 → 2026-12-03,
115 project directories. Index build 0.24 s; a phrase lookup scanned 304 files in 0.21 s.

## Result

| # | Case | Family | A notes | B +citation | C agentic |
|---|---|---|---|---|---|
| 1 | commit-vs-push | exact wording | wrong | wrong | partial |
| 2 | branch-pattern | exact wording | not in record | correct (date meaning unconfirmed) | **correct, with three example branches** |
| 3 | name-title-exception | exact wording | wrong (answered the style rule) | **correct** | **correct + sibling rules from the same turn** |
| 4 | memory-capture-ask | exact wording | not in record | **correct, verbatim** | not in record (5 phrase guesses, 0 hits) |
| 5 | writing-style-rule | control | correct | correct | correct |
| 6 | handoff-not-memory | control | correct | correct + quote | correct |
| 7 | scope-one-switch | control | correct | correct + 3rd item | correct |
| 8 | mm-intent-files | never-decided | not in record | **wrong** — called a proposal undecided | **correct** — found the approval two turns later |
| 9 | terminal-explore-only | multi-hop | not in record | wrong | wrong ("found no later approval") |
| 10 | caveat-revert | control | correct | correct | correct |
| 11 | corpus-command-count | numbers | partial | partial | **correct**, and explained why both numbers exist |
| 12 | legacy-scores | cross-project | not in record | not in record | **correct** — read the note it was never given |

Correct: **A 4/12, B 6/12, C 8/12.** Correct or partly correct: **A 5/12, B 8/12, C 9/12.** Median latency:
**A 37 s, B 28 s, C 98 s**. Median first-hit time for the lookup itself: **0.21 s** — the cost is agent turns, not
search. An earlier draft published "A 5/12, B 8/12, C 10/12" as a single column; the 10/12 did not follow from the
table above, which records two wrong answers and one partial in arm C.

**How to read the arms — none of them is the shipped system.**

- **Arm A is a lower bound, not `memory_search`.** Its context came from grepping the note bodies for the question's
  content words. That misses a note whose alias list carries the word and its body does not, so arm A under-reads the
  bank. A live turn reaches notes through the index, which is what an injection replay measures.
- **Arm C had more than a lookup tool.** Its prompt allowed `bash`, so the agent could read the bank, the fixtures and
  the turn list. Case #12 was answered from a note it was never given — a win for the agent's reach, not for source
  lookup, and the reason its score should not be read as the score of one tool.
- Part of the A-to-B gap is my grep against the real search, not only a note against a citation. What the arms do
  support is the case-level pattern below: four questions the bank already holds were right in every arm, and three
  questions had nothing in the bank for any arm to find.

## What the data supports

1. **Three questions had no answer in the bank at all** (#2, #3, #4). Rodrigo stated each one in a
   session and it was never filed: the branch pattern `rl-<MM>-<DD>-<short_description>`, the
   "Rodrigo (Senior Human in Charge)… unless I am being annoying" title and its exception, and the
   "Save this to memory?" rule. Arm A refused them; B and C answered from the log. This is the
   essay's actual point, and it is confirmed here.
2. **Four questions the bank already holds were answered correctly by every arm** (#5, #6, #7, #10).
   A citation adds nothing there and costs a lookup.
3. **A single retrieved turn is not the truth of a matter.** #8: the labelled turn was
   "I was considering a structure like the following, what do you think?" — arm B read it and said
   *not decided*. Arm C kept searching, found turn 79 ("yes I like it. now first thing is let's set
   this structure"), and answered *decided, committed as `bcedeba`*. **My label was wrong, and the
   fixed-context arm inherited my error.**
4. **The same freedom produced the pilot's only confident falsehood.** On #9, arm C searched, found
   no approval, and stated "he withheld it" — turns 49, 150, 228, 275 and 430 of that same session
   approved work. An empty search was presented as evidence of absence. This is the same failure as
   the `decisionCaveat` run measured on 2026-12-01: a claim about what a search did *not* return.
5. **Phrase search asks for wording the asker does not have.** Arm C tried "ask before", "captured
   in memory", "already in memory", "always ask", "ask me first" for #4 and hit nothing, because
   Rodrigo wrote "ask 'Save this to memory?' before assuming it's captured". The keyword ranker
   found the same turn in its top 3 in 0.2 s. Substring search is for remembering a phrase, not for
   finding one.
6. **Ranking, not retrieval, was the weak link.** On #1 the top hit was a 2026-11-22 PencilSprig
   planning turn that shares four keywords with the question; the 2026-05-01 origin sat below it, so
   arm B argued from the note and repeated the wrong answer. Pasted handoff prompts are long and
   keyword-rich, so they outrank the short turns that actually decided things.

## Two label corrections, recorded because they changed the scores

* **#8 mm-intent-files**: labelled "never decided" → actually decided on 2026-10-02, turn 79, commit
  `bcedeba`. Any later evaluation must allow evidence from neighbouring turns, or it measures the
  labeller's luck.
* **#1 commit-vs-push**: labelled "both commits and pushes need his word" from turn 80 of
  2026-05-01 ("remember this: every time you do something, don't commit it automatically"). A later
  note (2026-11-29) permits focused local commits for Pi Workstreams and bars only pushing. The
  standing rule is push-only; the origin is a per-project instruction that outlived its project.
* **#9** is not a "never approved" case either: turn 4 deferred changes, later turns approved them.
  It is a multi-hop case that no arm answered.

## Harness faults, kept in the record

* The agentic prompt first shipped without the `{question}` line. All twelve runs answered "no
  question came through". A model that invents an answer instead of reporting a missing input would
  have poisoned the whole table; the guard now rejects any run whose answer complains about its
  prompt.
* `note_context()` is a keyword grep over the bank, not `memory_search`. It missed the JogoForca note
  on #12 while arm C's agent found the same file by itself, so arms A and B were graded on weaker
  notes than the extension actually serves. Numbers for A and B are lower bounds.
* Arm C had bash, so it could read the bank directly. Its win on #12 came from that freedom, which
  is honest about the essay's mechanism and dishonest about what a single lookup tool would do.
* `pi -p --no-session` was used throughout, so the pilot added nothing to the corpus it measured.

## Ranking, measured separately (same corpus, same 12 labels)

Recall here means: the turn labelled as the source appears in the top N. Three fixes, each measured
against the same labels.

| Change | top-1 | top-3 |
|---|---|---|
| Project-narrow search, first version (stop once the project answers) | 0/9 | 0/9 |
| Search every session, in-project as a tie-break only | 7/9 | 7/9 |
| Same, plus recall judged on the whole turn instead of a 500-character preview | 6/9 | 7/9 |
| Rarity-weighted coverage (IDF mean) + prefix match on punctuated words (`rl-`) | **6/9** | **8/9** |

- **The wall was the biggest defect, not the scorer.** A search that stops at the first in-project hit
  found nothing at all, and kept finding *something* wrong, so it never widened.
- **Preview-based recall lies.** Checking only the first 500 characters reported a real hit as a miss:
  the deciding sentence sat at character 1,900 of a long message. The check now reads the whole turn.
- **Prefix matching has to be narrow.** Matching any short keyword meant the query word "me" matched
  "memory", "member" and "same", and four labelled sources fell out of the top 3. Restricted to words
  of five letters or more, or containing `-`, `_`, `.` or `<`, it recovers `rl-` and loses nothing.
- **IDF beats a keyword count at top-3 (8/9 against 7/9) and ties at top-1.** So hand the reader three
  dated citations rather than one: the origin sits at position 2 often enough that a single-citation
  arm inherits a miss. The remaining top-3 miss, `mm-intent-files`, is the case whose label is itself
  wrong (see the corrections above), so it is partly a labelling artifact.

## Recommendation

Do not build transcript search as an always-on injector. Build these, in this order:

1. **File what the log proved is missing.** The branch pattern, the address-and-exception rule, and
   the "Save this to memory?" rule, each with its date as source. Cheap, permanent, no new machinery.
2. **Give the lookup a keyword mode** (`rank2.py`, scorer `idf`) and keep phrase mode for exact
   recall: 8/9 of the findable questions have their source in the top 3, against 0/9 while the search
   stopped at the project boundary. Do not ship a single-citation answer — pass the top three with
   their dates and let the reader choose.
3. **Say what a search cannot prove.** Any tool that answers "no matches" must print that it searched
   N files for the given terms and that absence is not evidence. Both over-claims in this pilot came
   from an empty result being read as a fact.
4. Only then consider shipping a `memory_source_lookup` tool, and re-run this same 12-case set against
   it. Expect the honest cost to be agent turns: C was 2.6× slower than B and won on the two cases
   where a fixed context was wrong.
