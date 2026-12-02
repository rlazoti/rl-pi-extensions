# Source lookup probe

Run from this directory after copying the session corpus path into `build_index.py`.
`build_index.py` writes `user-turns.jsonl`; `rank.py` ranks it for the 12 labelled questions in `cases.json`;
`run_pilot.py A,B,C` answers them with `pi -p --no-session` and writes `answers.json`.
`cases.json.sha` is the hash taken before any answer existed.
