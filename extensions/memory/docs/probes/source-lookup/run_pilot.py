"""Run the labelled question set against a model in three arms.

  A  note only            — what the bank alone says
  B  note + citation      — the same notes plus the retrieved user turn, verbatim, with its citation
  C  agentic              — the same notes, no citation, and the lookup command offered as a tool

A and B differ by exactly one thing, so the difference between them is the citation and nothing
else. Answers are written to answers.json and judged by hand against cases.json, whose labels were
hashed before this file ran (cases.json.sha).

Runs `pi -p --no-session --no-tools`, so nothing is saved to the session log — the experiment must
not add to the corpus it measures.
"""
import json, os, re, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

HERE = "/tmp/source-probe"
BANK = "/tmp/scope-ab/bank"
CASES = json.load(open(f"{HERE}/cases.json"))
ROWS = [json.loads(l) for l in open(f"{HERE}/user-turns.jsonl", encoding="utf-8")]
sys.path.insert(0, HERE)
import source_look as sl
from rank import rank

STOP = set("the a an and or but if of to in on for it is are was were be been that this with without "
           "should would can could do does did not no yes so as at by from about you your i we my".split())


def note_context(case, limit=4):
    """Keyword grep of the bank copy. Same function for every arm, so the notes cannot be the
    difference between two answers."""
    words = [w for w in re.findall(r"[a-z0-9][a-z0-9._/-]{2,}", case["note_query"].lower()) if w not in STOP]
    scored = []
    for root, dirs, files in os.walk(os.path.join(BANK, "knowledge")):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for fn in files:
            if not fn.endswith(".md"):
                continue
            p = os.path.join(root, fn)
            text = open(p, encoding="utf-8", errors="replace").read()
            low = text.lower()
            score = sum(low.count(w) for w in words)
            if not score:
                continue
            lines = [l.strip() for l in text.splitlines()
                     if any(w in l.lower() for w in words) and len(l.strip()) > 40][:6]
            scored.append((score, os.path.relpath(p, BANK), lines, len(text)))
    scored.sort(key=lambda x: -x[0])
    out = []
    for _, rel, lines, size in scored[:limit]:
        body = "\n".join(f"  {l}" for l in lines)[:1400]
        out.append(f"### {rel} ({size} chars)\n{body}")
    return "\n\n".join(out) or "(nothing in the bank matched the question)"


def neighbour_window(hit, span=1):
    """The turns around a citation. A one-line reply like 'okay, enable it' is meaningless alone, so
    the neighbours are what decide whether a user turn was the decision or just an ack."""
    path = os.path.join(sl.SESSIONS, hit["file"])
    recs = sl.load(path)
    out = []
    for i in range(max(0, hit["turn"] - span), min(len(recs), hit["turn"] + span + 1)):
        rec = recs[i] or {}
        role = (rec.get("message") or {}).get("role")
        if rec.get("type") != "message" or role not in ("user", "assistant"):
            continue
        text = sl.text_of(rec)[:600]
        if text:
            out.append(f"[{role} turn {i}] {text}")
    return "\n".join(out)


def citation_block(case):
    got = rank(case["question"], case["keywords"], cwd=os.path.expanduser(case["cwd"]), limit=1)
    if not got:
        return "(the search found no turn of Rodrigo's that matches this question)", None
    h = got[0]
    block = (f"Rodrigo, {h['ts']}, in {h['cwd']} (session {h['file']}, turn {h['turn']}; "
             f"{len(h['sharedKeywords'])} question keywords in common):\n\n{neighbour_window(h)}")
    return block, h


PROMPT = """Answer a question about Rodrigo's own past instructions and decisions.

Rules for this task:
- Answer from the record below only. Do not guess.
- If the record does not settle it, reply with the single line NOT IN RECORD, then one sentence about what is missing.
- Quote Rodrigo's words when you rely on them.
- Under 80 words. Plain sentences, no markdown headings.

## Memory bank notes that matched

{notes}

## What Rodrigo actually said (session log)

{said}

## Question

{question}
"""

AGENTIC = """Answer a question about Rodrigo's own past instructions and decisions.

You have the memory bank notes below. They may not be enough. If you need Rodrigo's own words, you
may run exactly one kind of command, a read-only search over his past sessions:

    python3 /tmp/source-probe/source_look.py "<a phrase>" --cwd "{cwd}" --limit 4

Rules:
- Do not run any other command, and do not edit anything.
- Quote Rodrigo's words when you rely on them, and name the date of the turn you quote.
- If neither the notes nor the search settle it, reply with the single line NOT IN RECORD, then one sentence about what is missing.
- Under 80 words.

## Question

{question}
"""


def run(cmd, timeout=300):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd="/tmp")
        return (r.stdout or r.stderr or "").strip(), r.returncode
    except subprocess.TimeoutExpired:
        return "(timeout)", 124


def answer(case, arm):
    notes = note_context(case)
    model = os.environ.get("PI_MODEL", "")
    prov = os.environ.get("PI_PROVIDER", "")
    base = ["pi", "-p", "--no-session", "--model", f"{prov}/{model}" if prov and model else ""]
    base = [x for x in base if x]
    t0 = time.time()
    if arm == "A":
        prompt = PROMPT.format(notes=notes, said="(not searched in this arm)", question=case["question"])
        out, rc = run(base + ["--no-tools", "--", prompt])
    elif arm == "B":
        said, hit = citation_block(case)
        prompt = PROMPT.format(notes=notes, said=said, question=case["question"])
        out, rc = run(base + ["--no-tools", "--", prompt])
        case["_cited"] = hit
    else:
        prompt = AGENTIC.format(notes=notes, question=case["question"], cwd=os.path.expanduser(case["cwd"]))
        # `--tools bash -- <prompt>` makes pi's variadic flag swallow the prompt: every arm-C run
        # came back saying "no question came through". The equals form keeps the prompt attached.
        out, rc = run(base + ["--tools", "bash", "--", prompt])
        if any(k in out.lower() for k in ("no question", "only the memory", "contains only the memory",
                                          "message contains only", "ends after the notes")):
            return {"id": case["id"], "arm": arm, "seconds": round(time.time() - t0, 1), "rc": 99,
                    "answer": "(harness failure: the prompt did not reach the model) " + out[:600],
                    "citation": None, "notes_head": notes[:200]}
    return {"id": case["id"], "arm": arm, "seconds": round(time.time() - t0, 1), "rc": rc,
            "answer": out[:2000], "citation": case.get("_cited"), "notes_head": notes[:200]}


if __name__ == "__main__":
    arms = (sys.argv[1].split(",") if len(sys.argv) > 1 else ["A", "B", "C"])
    done = {}
    path = f"{HERE}/answers.json"
    if os.path.exists(path):
        done = {(a["id"], a["arm"]): a for a in json.load(open(path))}
    jobs = [(c, arm) for c in CASES for arm in arms if (c["id"], arm) not in done]
    print(f"{len(jobs)} runs to do across arms {arms}")
    results = list(done.values())
    with ThreadPoolExecutor(max_workers=3) as pool:
        futs = [pool.submit(answer, c, a) for c, a in jobs]
        for i, f in enumerate(futs, 1):
            r = f.result()
            results.append(r)
            print(f"  {i}/{len(jobs)} {r['id']} arm {r['arm']} {r['seconds']}s rc={r['rc']} "
                  f"| {r['answer'][:80].replace(chr(10), ' ')}")
            json.dump(results, open(path, "w"), indent=1)
    print(f"wrote {path} ({len(results)} answers)")
