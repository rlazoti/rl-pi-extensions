"""Keyword ranking over the logged user turns.

Two scorers, same 12 cases, same corpus: `score_flat` is the original distinct-keyword count;
`score_idf` weights each shared word by how rare it is in the corpus and takes the mean, so a long
turn that repeats four common words no longer outranks a short turn that carries one unusual word.

The ranker is measured, not assumed: `evaluate` reports whether the labelled source turn reaches the
top 1 and top 3 for the findable cases, and the control cases must stay empty.
"""
import json, math, os, re, sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
ROWS = [json.loads(l) for l in open(f"{HERE}/user-turns.jsonl", encoding="utf-8")]

STOP = set("""the a an and or but if of to in on for it is are was were be been that this with without
should would can could do does did not no yes so as at by from about you your i we my then than there
here what which who how why when where also just like get got go going one two more very really
""".split())


def terms(text):
    return {w for w in re.findall(r"[a-z0-9][a-z0-9._/<>+-]{1,}", text.lower()) if len(w) > 1} - STOP


DF = Counter()
for r in ROWS:
    for w in terms(r["text"]):
        DF[w] += 1
N = len(ROWS)


def idf(w):
    return math.log((N + 1) / (DF.get(w, 0) + 1)) + 1


def _days_ago(ts):
    import datetime
    try:
        d = datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
        return (datetime.datetime.now(datetime.timezone.utc) - d).days
    except Exception:
        return 0


def _match(text, kw):
    """Keyword hits, allowing a short keyword to match the start of a longer token.

    Without this, the query word `rl-` never matches the token `rl-<mm>-<dd>-<short_description>`,
    which is exactly how a person types a pattern they half-remember.

    Restricted to long or punctuated words on purpose: prefix-matching the word "me" matched
    "memory", "member" and "same", and the noise moved four labelled sources out of the top 3.
    """
    t = terms(text)
    hits = set()
    for w in kw:
        if w in t:
            hits.add(w)
        elif len(w) >= 5 or any(ch in w for ch in "-_<."):
            hits.update(x for x in t if x.startswith(w))
    return hits


def _shared(text, kw):
    """Word overlap scored over UNIQUE words, so a 4,000-character pasted handoff cannot win by
    repeating the question's words: the mean is a per-word quality, the count is a coverage bonus."""
    hits = _match(text, kw)
    if not hits:
        return 0.0, []
    return sum(idf(w) for w in hits) / max(len(kw), len(kw)) , sorted(hits)


def score_flat(row, kw):
    text = row["text"]
    """The first version: distinct shared keywords, tie-broken by length then recency."""
    return (len(_match(text, kw)), len(text) // 40, 0)


def score_idf(row, kw):
    text, ts = row["text"], row["ts"]
    """Rarity-weighted mean coverage, then coverage, then recency. Length is no longer a tie-break,
    because preferring long turns is what promoted pasted handoff prompts above deciding turns."""
    q, _ = _shared(text, kw)
    # Rarity-weighted coverage first; coverage as tie-break; newest last (provenance wants the origin,
    # not the restatement).
    return (round(q, 4), len(_match(text, kw)), _days_ago(ts))


SCORERS = {"flat": score_flat, "idf": score_idf}


def rank(question, keywords, cwd=None, limit=3, scorer="idf", months=None):
    """Search every session, then rank. An in-project hit beats an out-of-project hit at equal
    score, but never replaces it: measured on this machine, the origin of the commit rule sits in
    `~/Projects/AI/test1` and the naming preferences in `$HOME`, so a project filter that returns
    anything at all hides both."""
    kw = terms(" ".join(keywords))
    sfn = SCORERS[scorer]
    cwd = os.path.expanduser(cwd) if cwd else None
    scored = []
    for r in ROWS:
        if months and str(r["ts"])[:7] not in months:
            continue
        hits = _match(r["text"], kw)
        if not hits:
            continue
        here = 1 if (cwd and (r["cwd"] == cwd or r["cwd"].startswith(cwd.rstrip("/") + "/"))) else 0
        scored.append((sfn(r, kw), here, -_days_ago(r["ts"]), r))
    scored.sort(key=lambda x: (tuple(-v for v in x[0]), -x[1], x[2]))
    out = []
    for key, here, _, r in scored[:limit]:
        _, shared = _shared(r["text"], kw)
        out.append({"ts": r["ts"], "cwd": r["cwd"], "turn": r["turn"], "inCurrentProject": here,
                    "file": os.path.relpath(r["file"], os.path.expanduser("~/.pi/agent/sessions")),
                    "sharedKeywords": shared, "score": key, "text": r["text"][:500],
                    "fullText": r["text"]})
    return out


def evaluate(cases_path=f"{HERE}/cases.json", scorer="idf", limit=3):
    """Recall of the labelled source turn, plus the control guarantee: a case marked as having no
    user turn must still be able to return nothing."""
    cases = json.load(open(cases_path, encoding="utf-8"))
    rows, controls_ok, controls_bad = [], 0, 0
    for c in cases:
        want = c.get("want_substring", "")
        expect_hit = not want.startswith("@@")
        got = rank(c["question"], c["keywords"], cwd=c.get("cwd"), limit=limit, scorer=scorer)
        # Recall is judged against the whole turn. Reading only the preview reported a real hit as a
        # miss, because the deciding sentence sat past the preview in a 2,000-character message.
        pos = next((i for i, h in enumerate(got) if want and want in h["fullText"]), None)
        if expect_hit:
            rows.append((c["id"], pos))
        elif pos is None:
            controls_ok += 1
        else:
            controls_bad += 1
            rows.append((c["id"], pos))
    findable = [r for r in rows if not r[0].startswith(("caveat", "corpus", "legacy"))]
    top1 = sum(1 for _, p in findable if p == 0)
    top3 = sum(1 for _, p in findable if p is not None and p < 3)
    return {"scorer": scorer, "top1": top1, "top3": top3, "findable": len(findable),
            "controls_empty": controls_ok, "controls_false": controls_bad,
            "misses": [i for i, p in findable if p is None],
            "positions": {i: p for i, p in rows}}


if __name__ == "__main__":
    for name in SCORERS:
        r = evaluate(scorer=name)
        print(f"{name:5s} top1 {r['top1']}/{r['findable']}  top3 {r['top3']}/{r['findable']}  "
              f"controls empty {r['controls_empty']}, false hits {r['controls_false']}")
        print("      positions:", r["positions"])
