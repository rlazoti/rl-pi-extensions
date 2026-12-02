"""Rank the user-turn index for each probe question, and report whether the source turn is found.

Retrieval shape B: the question's keywords are matched over the 1,418-row user-turn index, scored by
how many distinct keywords the turn contains (then by length, then by recency). Deliberately
transparent — the pilot must be able to say why a citation ranked first.

Shape A, for comparison, is one literal phrase over the raw log, which is what a single-shot `rg`
gives an agent that only has the note's paraphrase to search with.
"""
import json, os, re, sys

ROWS = [json.loads(l) for l in open("/tmp/source-probe/user-turns.jsonl", encoding="utf-8")]
def _days_ago(ts):
    import datetime
    try:
        return (datetime.datetime.now(datetime.timezone.utc) - datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00"))).days
    except Exception:
        return 0


STOP = set("the a an and or but if of to in on for it is are was were be been that this with without "
           "should would can could do does did not no yes so as at by from about you your i we my".split())


def terms(s):
    return {w for w in re.findall(r"[a-z0-9][a-z0-9._/-]{2,}", s.lower()) if w not in STOP}


def rank(question, keywords, cwd=None, limit=3, months=None):
    """Search every session, then rank. Narrowing to the current project and stopping there was a
    bug, not a design: measured on this set, the origin of the commit rule sits in `~/Projects/AI/test1`
    and the origin of the naming preferences in `$HOME`, so a project filter that returns anything at
    all hides both. Project first is a tie-break; it is never a wall."""
    kw = terms(" ".join(keywords))
    cwd = os.path.expanduser(cwd) if cwd else None
    scored = []
    for r in ROWS:
        if months and str(r["ts"])[:7] not in months:
            continue
        t = terms(r["text"])
        hits = len(kw & t)
        if not hits:
            continue
        here = 1 if (cwd and (r["cwd"] == cwd or r["cwd"].startswith(cwd.rstrip("/") + "/"))) else 0
        scored.append((hits, here, -abs(_days_ago(r["ts"])), r))
    scored.sort(key=lambda x: (-x[0], -x[1], x[2]))
    out = []
    for hits, here, _, r in scored[:limit]:
        out.append({"ts": r["ts"], "cwd": r["cwd"], "turn": r["turn"], "inCurrentProject": here,
                    "file": os.path.relpath(r["file"], os.path.expanduser("~/.pi/agent/sessions")),
                    "sharedKeywords": sorted(kw & terms(r["text"])), "text": r["text"][:500], "score": hits})
    return out


if __name__ == "__main__":
    cases = json.load(open(sys.argv[1] if len(sys.argv) > 1 else "/tmp/source-probe/cases.json"))
    out = []
    for c in cases:
        got = rank(c["question"], c["keywords"], cwd=c.get("cwd"))
        found = any(c.get("want_substring", "@@none@@") in g["text"] for g in got)
        out.append({**c, "retrieved": got, "sourceFound": found})
        print(f"\n[{c['id']}] {c['family']} | {c['question'][:80]}")
        print(f"  source turn in top {len(got)}: {'YES' if found else 'no'}")
        for g in got[:2]:
            print(f"    {g['ts'][:10]} {os.path.basename(g['cwd']) or g['cwd']} turn {g['turn']} "
                  f"(+{g['score']} kw) | {g['text'][:150].replace(chr(10), ' ')}")
    json.dump(out, open("/tmp/source-probe/ranked.json", "w"), indent=1)
