"""Build the smallest useful derived view over the log: every user turn, with its citation.

The literal-phrase probe showed the real bottleneck is query formulation, not storage: the notes
paraphrase Rodrigo, and a paraphrase does not match a literal search. There are only 1,418 user
turns in 949 MB, so the whole "what did Rodrigo actually say" space fits in one small file. That
makes reading it cheaper than guessing his words — and it is exactly the "index with high
information scent" layer the essay proposes over its raw log.
"""
import json, os, sys, collections, datetime
sys.path.insert(0, "/tmp/source-probe")
import source_look as sl

rows = []
for r in sl.index():
    try:
        with open(r["file"], encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh):
                if '"role":"user"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if rec.get("type") != "message" or (rec.get("message") or {}).get("role") != "user":
                    continue
                text = sl.text_of(rec)
                if not text.strip():
                    continue
                rows.append({"ts": rec.get("timestamp"), "cwd": r["cwd"], "file": r["file"],
                             "turn": i, "text": text})
    except Exception:
        pass
rows.sort(key=lambda r: str(r["ts"]))
out = "/tmp/source-probe/user-turns.jsonl"
with open(out, "w", encoding="utf-8") as fh:
    for r in rows:
        fh.write(json.dumps(r, ensure_ascii=False) + "\n")

by_month = collections.Counter(str(r["ts"])[:7] for r in rows)
by_project = collections.Counter((r["cwd"] or "?").replace(os.path.expanduser("~"), "~") for r in rows)
real = [r for r in rows if not sl.is_test_session(r["cwd"])]
long_enough = [r for r in real if len(r["text"]) > 60]
print(f"user turns {len(rows)} -> {out} ({os.path.getsize(out)/1024:.0f} KB)")
print(f"  outside temp/experiment cwds: {len(real)}; over 60 chars: {len(long_enough)}")
print("  by month:", dict(sorted(by_month.items())))
print("  top cwds:")
for k, v in by_project.most_common(10):
    print(f"    {v:5d}  {k}")
print("  turns per session: median",
      sorted(collections.Counter(r['file'] for r in rows).values())[len(set(r['file'] for r in rows)) // 2] if rows else 0,
      "| max", max(collections.Counter(r["file"] for r in rows).values() or [0]))
