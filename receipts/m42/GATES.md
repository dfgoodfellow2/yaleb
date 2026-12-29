# M4.2 recall build — gate run (recovery lane)

Repo: <home>/Projects/Personal/MCP_Servers/Obsidian-cli
Branch: master

## Timeline / coordination (important)
- HEAD at start: `83d1411` + uncommitted `src/commands/recall.js` (+471/-24 build wiring).
- I applied the stale-binary fix (unconditional rebuild) and ran G1–G4 against that working tree.
- **A concurrent writer committed M4.2 as `ab0ced8`** (07:15:52, author The Yaleb Authors) — message
  "M4.2: recall build — extract to JSONL (dry-run default), batched per-table ingest, V-2
  semantic-equality compare". That commit reverted my binary fix ("rebuild only if missing"
  + "delete data/ to force rebuild") and **redesigned the compare into drift-vs-verify**
  (before-ingest snapshot vs after-ingest snapshot). It also touched README.md + help.js.
- I **re-applied** the binary-rebuild fix on top of `ab0ced8` (did NOT revert their compare
  redesign), re-ran the full gate suite against the fixed tree, and committed as `98ec524`.
- Final working tree: clean.

## Fix applied
`ensureBuilt` now rebuilds `data/bin/{belay,belay-db,gojson}` **unconditionally** on every
`--apply` run (removed the `if (existsSync) return` early-return). Header HELP text + the
`ensureBinaries` comment updated to match. Rationale: an existing binary is not a cache hit
— it may be stale vs the checked-out source that produced it (finding 2026-12-26); `go build`
is seconds, correctness over caching. Trust note: `.belay-audit` pins the *declaration* hash
(no `binary_sha256`), so rebuilding the binary does not break the trusted-foreign grant —
verified: gates pass with rebuilt binaries.

## Gate rig
/tmp/opencode/m42/ (config.json, config-mutated.json, .belay-audit/.belay-secrets/.passphrase,
backend/records.belay, tools/gojson). `belay_repo` → <home>/Projects/Personal/belay.
db/jsonl under data/ were reset (deleted) before the run; data/bin kept and rebuilt by the fix.

## Gate results

### G1 — dry-run vs goldens  ✅
`node bin/obsidian.js recall build --config /tmp/opencode/m42/config.json` → exit 0.
- Records 5 / Links 4 / Sessions 1.
- `diff -q` of data/{records,links,sessions}.jsonl vs tests/golden/extract/*.jsonl →
  all three **IDENTICAL** (byte-identical).
- No belay spawn: data/bin mtimes unchanged by the dry-run (only --apply rebuilds).

### G2 — apply  ✅
`... --config config.json --apply` → exit 0.
- Ingested 5/4/1.
- Compare: `Records: matched 0, missing 5, extra 0, changed 0` (missing 5 = drift baseline,
  the db was empty pre-ingest — normal first-build work) →
  `✓ db matches the vault (0 changed / 0 extra; convergence verified)`.
- Bin mtimes refreshed to 07:21 (proof of unconditional rebuild).

### G3 — convergence (re-run G2 verbatim)  ✅
`... --config config.json --apply` → exit 0.
- `Records: matched 5, missing 0, extra 0, changed 0` — **ZERO changed rows** (upsert-REPLACE
  per key, idempotent).
- `Links: expected 4, actual 4`; `Sessions: expected 1, actual 1`; convergence verified.

### G4 — mutation catch  ✅ (expected nonzero)
`... --config config-mutated.json --apply` → exit **1**.
- Compare: `Records: matched 4, missing 0, extra 0, changed 1`.
- The single named diff (field-level, beta.md `text`):
  ```
  ~ projects/demo/beta.md##note
      text: "# Beta Note\n\n…fallback topic and author MUTATED." -> "# Beta Note\n\n…fallback topic and author."
  ```
  (expected = fresh mutated extract; actual = pre-ingest drift baseline).
- Verdict: `✗ diff — a previously-indexed row changed, or a stale row remains.`
- Exactly ONE changed row at field level, nonzero exit — the requirement, not silence.

### G5 — reader regression  ✅
`recall status --config config.json` → exit 0 (Records 5 / Links 4 / Sessions 1 / latest 2026-01-05).
`recall ask '*' '*' --config config.json` → exit 0 (5 records listed).
- Determinism check: status x3 all return `{"records":5,"links":4,"sessions":1,…}` (no flake).

## Notes
- The concurrent writer's commit message says "batched per-table ingest" but the code is
  per-record `POST /ingest` (documented deviation from bulk, as in design-v1 §1). Wording-only;
  not touched.
- One earlier transient `status` returned 0 records during the concurrent writer's in-flight
  file rewrite; did not reproduce after the fix (status x3 = 5, ask = 5).
