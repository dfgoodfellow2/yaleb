v1.2 gate transcripts (GET /topics discoverability route + consumer-gap batch,
2026-12-26). The second independent consumer's gap list (owner-relayed) closed:
ask/timeline empties (topic discoverability → `recall topics`), snippet-only
results (`--full` + shaped TTY snippets), README invisible to name search
(diagnosed: ranking + key-only display, not extraction/matching), unranked
search noise (heuristic CLI ranking), dry-run stream writes (already fixed at
root f6f0c3f).

- check.log — `belay check --headline backend/records.belay`, 8 routes. Run
  twice, byte-identical; the two hash-pinned `foreign trusted` lines are
  untouched (verified by diff against HEAD).
- diff-u0.txt — `git diff -U0 backend/records.belay`: pure additions only (the
  `TopicsDigest` type + `GET /topics` route at the file's end; no `-` lines).
- apply.log — first `recall build --apply` regate: 2606 records / 400 links /
  258 sessions ingested, V-2 compare converged ("0 changed / 0 extra;
  convergence verified", APPLY_EXIT=0). Fresh baseline (data/ deleted) because
  the operational ledger entry re-keys the spec section under the global
  entry-numbering grain (see friction note below).
- apply2.log — second `recall build --apply` regate against the now-populated
  db (no fresh baseline): drift clean and convergence clean — Records matched
  2606, missing 0, extra 0, changed 0; Links expected 400 actual 400; Sessions
  expected 258 actual 258; "✓ db matches the vault", APPLY2_EXIT=0. The
  idempotent rebuild proves the db is a stable pure function of the vault.
- progress.txt — build start/finish timestamps (incremental progress).
- topics.json / topics.txt — `recall topics` digest: 15 kinds, 28 topics,
  400 links, 258 sessions.
- search-agent-records-indexer.{json,txt} — the README-hit proof: 37 hits,
  all 10 `projects/agent-records-indexer/README.md` records present; the TTY
  display ranks them first (key+topic field-weight 4+3).
- search-upsert_for-ranked.txt — `recall search upsert_for` TTY, 12 hits ranked
  (recency desc: the 2026-12-26 entries first).

Friction (recorded, not a lane blocker): the findings extraction numbers
entries globally (`entry-N` across both sections, never reset per section), so
every operational append shifts every spec entry's key by one. A single
operational finding therefore re-keys ~205 spec rows, which the build (upsert
without a delete step) surfaces as stale "extra" rows. The M3 runbook's
fresh-baseline rule (delete data/, rebuild) is the remedy; this regate used it.
A per-section entry anchor is a language/indexer candidate for a future lane.
