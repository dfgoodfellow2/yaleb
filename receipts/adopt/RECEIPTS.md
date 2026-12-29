# Adoption lane receipts (consumer arc I1-I6)

Blueprint: `scratch/consumer/draft-records.belay` (514 lines, preserved ungated at 8a9b7b5).
Belay archive: main HEAD `13ce857b7424356d5533f00ba32651fcf69dca04` (archived via `git archive HEAD`, never the working tree).
Binaries built from archive into `/tmp/opencode/adopt/bin/`: `belay`, `belay-db`.

Verbs check (`belay verbs --json`):
- `String.contains_fold(String) -> Bool` (primitive, family String)
- `db.max_by_for(p: Principal<R>, group: Atom, field: Atom) -> Map<String, Int | String>`
- `db.upsert_for(p: Principal<R, Write>, row: Row | List<Row>) -> Result<Row | List<Row>, DbError>`
- `db.delete_for_key(p: Principal<R, Write>, key | List<key>) -> Result<Unit, DbError>`

Repo state pre-lane: belay-indexer clean @ 8a9b7b59ed53f0cb6ad824cd285037fdb34239cd; Obsidian-cli clean @ d5ee77280a15e1e40a17a45f493576b137628573 (READ-ONLY).

=== FINISH PASS ===

Port verified uncommitted at HEAD 8a9b7b5 (` M backend/records.belay`, `?? scratch/adopt/`).
Route signatures read from `backend/records.belay`:
- `POST /ingest/records`, `POST /ingest/links`, `POST /ingest/sessions`: `(p: Principal<Builder, Write>, db: DbRead) body IngestBatch` where `body IngestBatch { records: List<Tainted<String>> }` -> `Result<Int, DbError>`
- `POST /purge`: `(p: Principal<Builder, Write>, db: DbRead) body PurgeBatch` where `body PurgeBatch { keys: List<Tainted<String>> }` -> `Result<Int, DbError>`
- `GET /ask`: `(p: Principal<Reader>, kind: Tainted<String>, topic: Tainted<String>) -> List<Row>`
- `GET /search`: `(p: Principal<Reader>, term: Tainted<String>, out: PrintCapability) -> List<Row>`

Gate 1 (`belay check --headline backend/records.belay` x2):
  - `gate1 headline #1`: exit=0, wall=0.0278s, stdout=531B (sha256=1b3a542b84530ba2), stderr=0B
  - `gate1 headline #2`: exit=0, wall=0.0212s, stdout=531B (sha256=1b3a542b84530ba2), stderr=0B
  - `gate2 full check`: exit=2, wall=0.0111s, stdout=0B (sha256=e3b0c44298fc1c14), stderr=113B
    stderr: belay check: no source file
    usage: belay check [flags] <source> ...
      stdin is a source only when named with `-`
  - `gate2 belay check backend/records.belay`: exit=0, wall=0.0215s, stdout=1371B (sha256=43b349a2ba91666d), stderr=0B
Gate 1 byte-comparison: run1 == run2 == `scratch/adopt/check-headline-1.txt` (byte-identical, 531 B).
Gate 2 note: bare `belay check` (no source arg) exit=2 `no source file` was an invocation typo, superseded by the actual full check below.

  - `gate2 belay check backend/records.belay`: exit=0, wall=0.0215s, stdout=1371 B (byte-identical to `scratch/adopt/check-full.txt`), stderr=0 B

Gate 3 (throwaway rig `/tmp/opencode/adopt/rig2/`, fresh `.belay-secrets` via pty `belay secrets init` with throwaway passphrase in `secrets.key` 0600, `.belay-audit` copied from repo, config → `Obsidian-cli/tests/golden/extract/` fixture streams, `gojson` rebuilt from `./tools/gojson`, `belay`/`belay-db` from `/tmp/opencode/adopt/bin/`):
  - `--param records=<full stream>` probe on body route: exit=4, wall=0.0209s — `E_RUNTIME-1: route POST /ingest/records parameter body is required: the route declares body IngestBatch, and the request carried no JSON body`. Body routes are invoked with `--json-body '{"records":[...]}'` (no adaptation needed; body is invocable).
  - `POST /ingest/records` (`--json-body {"records":[23 lines]}`, --fuel 1536): exit=0, wall=0.2395s, result 23
  - `POST /ingest/links` (`--json-body {"records":[4 lines]}`, --fuel 320): exit=0, wall=0.1846s, result 4
  - `POST /ingest/sessions` (`--json-body {"records":[1 line]}`, --fuel 128): exit=0, wall=0.1748s, result 1
  - `GET /ask` (kind=*, topic=*) on new batch db: exit=0, wall=0.2020s, 23 rows; `GET /status`: exit=0, wall=0.1724s, `StatusDigest{records: 23, links: 4, sessions: 1, latest_date: "2026-01-08"}`
  - Convergence vs committed 8a9b7b5 per-record `POST /ingest` (28 calls into `data/pre.db`): `GET /ask` payload byte-identical (116219 B vs 116138 B incl. harness prefix, payload equal), `GET /status` identical (`StatusDigest{records: 23, links: 4, sessions: 1, latest_date: "2026-01-08"}`).

Gate 4 (`POST /purge`, 3-key subset of Records natural keys: `personal/systems/agent-findings.md#entry-1#operational`, `projects/demo/oversized.md#heavy-subsection#part-11#reference`, `projects/demo/oversized.md#oversized-note#reference`):
  - `--param keys=<json array>` probe: exit=4, wall=0.2068s — `E_RUNTIME-1: route POST /purge parameter body is required: the route declares body PurgeBatch`.
  - Working form: `body PurgeBatch` via `--json-body '{"keys":[...]}'` with the port's bounded `for i in 0..n at_most(n)` loop resolving each key to `id` and calling `Records.scoped(p).delete(id)` (the documented `db.delete_for_key` list-literal/3-schema blockers remain escalated to the owner). `db.delete_for_key` itself NOT used; no route adaptation made.
  - `POST /purge`: exit=0, wall=0.1903s, result 3; `GET /ask` (kind=*, topic=*): exit=0, wall=0.1832s, 20 rows, 0 of 3 purged keys present, 20 others intact; `GET /status`: exit=0, wall=0.1766s, `StatusDigest{records: 20, links: 4, sessions: 1, latest_date: "2026-01-08"}`.
  - Idempotent restore (re-run `POST /ingest/records` full batch): exit=0, wall=0.2424s, result 23; `GET /status`: exit=0, wall=0.1813s, back to `records: 23, links: 4, sessions: 1, latest_date: "2026-01-08"`.

Gate 5 (`GET /brief` one-call `max_by`, `GET /search` `contains_fold`, fixture-level 23 records / 28 total rows across 3 tables):
  - `GET /brief` (post): exit=0, wall=0.2112s → `BriefDigest{counts: ["agent-memory": 3, "demo": 1, "demo-topic": 19], latest_by_topic: ["agent-memory:2026-01-04", "demo:none", "demo-topic:2026-01-08"]}` — matches the fixture's raw rows (3 topics, 23 records, latest dates 2026-01-04 / none / 2026-01-08).
  - `GET /brief` (committed 8a9b7b5 program on `data/pre.db`): exit=0, wall=0.1834s → `latest_by_topic: ["agent-memory:2026-01-04", "demo-topic:2026-01-05", "demo:none"]`. DIVERGENCE from committed version, benign/corrective: the old `latest_runs` sorted `"topic:date"` run assumption breaks when `"demo:none"` sorts after `"demo-topic:*"` ('>' on ':' vs '-'), so it reported a stale `2026-01-05` for `demo-topic` and non-canonical ordering; `max_by(.topic, .date)` returns the true latest 2026-01-08 and canonical sorted keys. Counts identical.
  - `GET /search` term="upsert_for": post exit=0, wall=0.1835s, 0 hits; pre exit=0, wall=0.1880s — payload identical.
  - `GET /search` term="ALPHA NOTE" (mixed case): post exit=0, wall=0.1831s, 1 hit; pre exit=0, wall=0.1768s — payload identical.
  - `GET /search` term="mUlTi-SeCtIoN" (mixed case): post exit=0, wall=0.1768s, 4 hits; pre exit=0, wall=0.1794s — payload identical.

Gate 6 (reader regression on restored rig2 fixture db):
  - `GET /status`: exit=0, wall=0.1983s → `StatusDigest{records: 23, links: 4, sessions: 1, latest_date: "2026-01-08"}`
  - `GET /topics`: exit=0, wall=0.1794s → `TopicsDigest{kinds: ["note": 1, "operational": 2, "project": 5, "reference": 14, "spec": 1], topics: ["agent-memory": 3, "demo": 1, "demo-topic": 19], links: 4, sessions: 1}`
  - `GET /ask` (kind=*, topic=*): exit=0, wall=0.1854s, 23 rows (115326 B payload)

Gate 7 (real-db read-only sanity, `<home>/Projects/Personal/belay-indexer/data/index.db` via `--db-path`, new binary + ported program, `GET /status` only):
  - `GET /status`: exit=0, wall=0.3814s → `StatusDigest{records: 2606, links: 400, sessions: 258, latest_date: "2026-12-26"}` (matches sqlite `count(*)` 2606/400/258 and the expected 2,606/400/258).
  - Real db sha256 before == after == `e3820bfcc86d5b2fd9145c5811db24c2609f1e73bf57dbdcf15a19fdcee1cec9` (read-only verified; NEW BINARY READS OLD DB — no compatibility blocker).

ESCALATED DESIGN QUESTION (owner ruling required, carried verbatim from the port's TOMBSTONES header): `db.delete_for_key` collection form is checker-admitted for LIST LITERALS only and is table-unbound (E_RUNTIME "declares 3 rows schemas ... ambiguous" on this three-table program). Request table-bound keyed delete, e.g. `Records.scoped(p).delete_for_key(keys)`, so tombstones can ride the I1 list form and cover Links/Sessions too. Current `/purge` works via `body PurgeBatch` + bounded loop resolving natural key → scoped `id` → `Records.scoped(p).delete(id)`; Links/Sessions tombstones remain out of scope pending that ruling.

Adaptation note: NO route signature adaptation was required — both `IngestBatch` and `PurgeBatch` body routes are invocable via `--json-body` on the fixture scale (116878 B records body < 128 KiB argv bound); `--param` probes fail with E_RUNTIME requiring the body, consistent with the port's documented contract.
