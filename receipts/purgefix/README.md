# purgefix transcripts (2026-12-27)

## Finding

The R13 scoped `delete_for_key(List<K>)` form had already landed in `0b159fa`
(one bulk call per table, all four purge routes). The live ~20k steps/key
(425 keys ≈ 8.5M steps) was the IN-PROGRAM intersect guard `present_keys`,
which scanned every scoped row and built a `List<String>` of all keys for each
row: O(rows × keys) fuel.

Fix: build the held-key map with one fused `sc.count_by(.key)` (O(1) fuel,
Go-side grouping), dedupe body keys with `set_from_list`, and intersect via
`Map.contains` (R3a: O(1) fuel per lookup) — O(rows + keys) fuel — then ONE
`Table.scoped(p).delete_for_key(hits)` call per table.

## Measured (425 keys on a copy of the real db: 2647 Records rows)

- baseline HEAD (`a44beb2`, quadratic `present_keys`): minimum fuel **4,535,522**
- fixed (`count_by(.key)` + `set_from_list` + `Map.contains`): minimum fuel **2,589**
- 1752× reduction; auto-sized 1,424,000-step apply covers ingest + purge.

## Gate receipts

- `check-headline-1.txt`, `check-headline-2.txt`: `belay check --headline
  backend/records.belay` ×2, exit 0, byte-identical (535 B).
- `check-full.txt`: `belay check backend/records.belay`, exit 0, 48 decls, ok=true.
  `foreign-before.txt` / `foreign-after.txt`: `foreign trusted` declarations diff-clean.
- `gate3.log`, `gate3-phaseA.json`, `gate3-phaseB.json`, `gate3-ask.txt`: hermetic
  rig (throwaway secrets, fixture vault): phase A 3 body-file ingest calls
  (19 records / 2 links / 1 session), 2.957 s, fuel 108,800 auto, convergence
  clean; phase B 3 ingest + 1 purge call (4 stale record keys), 3.533 s, fuel
  107,200 auto, purged rows gone, 15 records / 2 links / 1 session intact,
  convergence clean.
- `scale.log`, `keys425.json`: 425-key minimum-fuel comparison above.
- `apply.log`, `apply.progress`: real-vault `recall build --config ... --apply`,
  exit 0, 18.306 s, auto fuel 1,424,000, drift 0 changed / 0 missing / 0 extra
  on all three tables, convergence verified.
- `gate5.log`: `/status`, `/ask '*' '*'`, `/brief`, `/topics` all exit 0.
- `gate6.log`: `npm test` (60 pass, 0 fail) + `npm run test:extract` PASS.
- `baseline.log`: pre-fix diagnostic real-vault apply (0 purge calls on unchanged vault).
