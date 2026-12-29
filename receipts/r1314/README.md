# R13+R14 adoption receipts — scoped keyed-delete purge (all tables) + body-file ingest (1 MiB chunks)

One line: R13+R14 adopted — all three tables purge symmetrically via scoped `delete_for_key(hits)` List form and ingest rides `--body-file` ≤1 MiB chunks (real vault: 8 calls / 16.40 s wall vs 52 calls / 21 s baseline; hermetic e2e 2.111 s; three-table tombstone proofs green).

See `wall-clocks.txt` for the measured gate timeline and the file names here for each raw transcript (`verbs.json`, `check-headline-1.txt`/`-2.txt`, `check-full.txt`, `gate3-apply.json`, `tombstone-proof.log`, `apply-real-churn.json`, `apply-real-clean.json`).
