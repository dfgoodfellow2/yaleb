# Yaleb — v1 design (design record)

> **Public design record.** This document is the v1 design of record for Yaleb.
> It records the architecture, the three-table Belay backend, the JSONL ingest
> handoff, the dual-compare verification gates, and the CLI verb family that
> this implementation follows. Personal paths and host-specific configuration
> from the original working notes have been generalized to placeholders.

**STATUS: RATIFIED 2026-12-25** — owner rulings D1–D8 (§0). This is this repo's
first design note. It records the ratified v1: the `yaleb` CLI verb family, the
three-table Belay backend, the JSONL ingest, and the `plain` engine.

**Receipts (Belay language implementation):**

- Verification concerns V-1..V-4: the `rows_since` boundary pinned (V-1),
  db-equality = semantic equality (V-2), rebuild measured ~730 rec/s (V-3),
  replay ~10.7 ms / 1k events (V-4).
- Design-record surface: bulk collections, nullable fields, keyed native-atomic
  upsert, the pack-SQL seam (built 2026-12-24, six increments, corpus 182/182).
- Design tenancy-kinds: multiple tables per child, the `kind` clause (`owner` /
  `org` / `admin`), the honest-role refusal (indexer-prerequisites arc, built
  2026-12-23).
- Design concurrency: per-request concurrency, the host-owns-mutation rule;
  this repo is the first concurrent-writer customer.
- The Belay `db` block documentation: record-surface forms, tenancy posture,
  V-boundaries (the semantic-equality definition).
- Bulk benchmark and runloop replay benchmark instruments.
- **Seed (vault):** the project's seed README — INDEX, don't replace; Markdown
  is the source of record.

**Amended 2026-12-27 (guards lane):** §1 and §3 add the three owner-approved
guards — staleness signaling, atomic swap, and standalone `yaleb purge`.
Operational freshness metadata lives beside the index and never in it; readers
always see a complete index; deletion-only convergence has its own verb.

**Sequencing context.** The build was held on 2026-12-23 until the language's
multi-table wire extension landed. It has: the indexer-prerequisites arc
(multi-table wire, kind clause, honest-role refusal) plus the record-surface
arc and the four verification rulings. Nothing in the language blocks the
indexer v1.

## §0 Ratified rulings (owner, 2026-12-25)

- **D1 — Verb family `yaleb`.** Build/query verbs: `build`, `status`, `topics`,
  `ask`, `search`, `brief`, `related`, `timeline`, `purge`, `surface`, plus
  `init` for onboarding; `--json` everywhere; bare invocation is read-only.
- **D2 — CLI parses, JSONL handoff, Belay folds.** The CLI parses the vault to
  normalized JSONL (a disposable derived intermediate) and the Belay program
  folds it via the trusted `go.json` mapping. Option B (Belay parses the vault
  directly) has a pull for language testing, but the honest shape is the CLI
  seam — the seed's "bootstrap is a plain parser, not a Belay program" ruling
  is this same ruling.
- **D3 — db and paths.** The derived db lives under the configured data
  directory (typically `data/`), gitignored, regenerable in ~1s. Paths come
  from ONE config file (`config.json`); no hardcoded paths.
- **D4 — three tables, natural keys, roles, engine.** `records` / `links` /
  `sessions` on one child; single-field natural keys (canonical composite
  strings like `path#anchor`); roles `Builder` kind `admin` (rebuild writer) +
  `Reader` kind `org` (query lanes); author kept as data. Engine clause
  `plain` — the owner opts out of whole-blob sealing for a personal vault.
  Trade-off recorded: the secrets layer stays unexercised; the
  "sensitive-but-readable" type gap stays open in the findings corpus.
  *(Amended 2026-12-25: the Secret surface is exercised by one field,
  `records.owner_note`; the engine stays `plain` in fields-only mode — see §2.)*
- **D5 — verb set.** `build`, `status`, `ask`, `brief`, `related`, `timeline`
  — the v1 surface, no more (later extended by `topics`, `search`, `purge`,
  `surface`, `init` — see §3 and §7).
- **D6 — no runloop.** The vault is the log; the db is a projection (a
  runloop only if an ingest stream ever exists).
- **D7 — lanes and grants.** Build lane holds the write capability for the
  index; query lanes are read-only; orchestrator lanes deny direct mutation
  and delegate. Capability grants are configured on the host, never in the
  index program.
- **D8 — this spec is the record.** `docs/design-v1.md` is the v1 design of
  record, in this repo's voice.

## §1 Architecture

```
agent lane → yaleb <verb> (Node CLI) → one-shot belay invocation
```

**Build path.** `yaleb build [--apply]`:

1. The CLI extracts the vault — `parser.js` + `frontmatter.js` + `sections.js`
   over the configurable findings ledger, `projects/**/*.md`,
   `journals/agent-sessions/**`, and optional `index_surfaces/**` — into three
   in-memory normalized record streams (`records`, `links`, `sessions`;
   disposable derived intermediates). Dry-run stops here: pure compute,
   writes nothing.
2. With `--apply`, `yaleb` writes the three JSONL streams under `data/` and
   calls `belay run --route 'POST /ingest/<table>' --body-file <path>` on
   `backend/records.belay` for each table. The trusted `go.json` foreign maps
   each JSONL line into the declared typed row and bulk-upserts via
   `db.upsert_for(p, <list>)` on one child (the consumer-arc I1 collection
   form, chunked all-or-nothing across the 1 MiB frames; ~730 rec/s measured
   ⇒ typical vault scale ≈ 1 s).
   **Chunk guidance (R14):** `--body-file <path>` reads the whole body from a
   file (read-whole, capped by the run door's `serveMaxJSONBytes` = 1 MiB per
   call, mutually exclusive with `--json-body` and bypassing argv), so
   client-side chunks are `<=1 MiB` and `<=1024` array elements — the 128 KiB
   argv ceiling and its ~120 KiB chunking are RETIRED. A multi-MiB records
   stream takes only a handful of body-file calls.
3. Rebuild verification (ratified 2026-12-26, extended to all tables with the
   tombstone arc): **DUAL-COMPARE**.
   - **(1) PRE-INGEST DRIFT.** Extract fresh, build the key → fields
     expectation for each of the three tables, and diff it against the current
     db rows BEFORE ingesting (`GET /ask '*'`, `GET /links`, `GET /sessions`).
     A field-level **changed** row is a fatal alarm (reported field-level,
     nonzero exit) — this is the mutation-catch gate's home: a correct
     upsert-REPLACE makes a post-ingest compare always-clean, so divergence
     must be detected BEFORE ingest. An **extra** row (stale db row absent
     from the fresh extraction) is actionable: send its natural keys to
     `POST /purge/records|links|sessions` (R13) and report "purged N".
     **Missing** is non-fatal — a fresh or growing index legitimately lacks
     rows.
   - **(2) POST-INGEST CONVERGENCE.** After ingest + purge, re-run the
     compare; it must be clean (0 changed / 0 extra / 0 missing across all
     three tables) — the proof that the upsert-REPLACE + scoped keyed-delete
     rebuild converged per key.

   Both compares follow the V-2 semantic-equality definition — natural-key
   → fields-content mapping, order-insensitive; the identity columns
   (`id`, `owner`, `org`, `created_at`) are ignored; never byte comparison.
   The derived db is a pure function of the vault.

   **Tombstones (R13 = `10395ac`, R14 = `af584f4`).**
   `Table.scoped(p).delete_for_key(ks)` admits a runtime-built `List<K>` on
   the table-scoped handle (no Principal on the verb, Write bit, exact key
   field type, one chunked all-or-nothing call). The CLI builds each table's
   present-key intersection in-program and sends it via `--body-file`, so
   tombstones cover **records, links, AND sessions symmetrically** — the
   earlier "purge covers Records only" limit and the per-record deviation are
   fully RETIRED.

**Query path.** `yaleb <verb>` spawns
`belay run --route 'GET /<route>' --param ...` one-shot — no socket, no daemon.
Output is a markdown digest on a TTY; full JSON with `--json`.
`search` is the one client-side query lane: one full records fetch followed by
deterministic scoring over tokens + prefix + synonyms.

**Idempotency.** Upsert is `upsert_for` with natural keys = insert-or-REPLACE
(MERGE refused upstream — the stale-fields trap). Re-running build converges
per key.

**Three guards (2026-12-27, guards lane).**

1. **Staleness signaling.** `yaleb build --apply` writes a build marker
   `data/last-build` holding the UTC ISO build timestamp. Every query verb
   (`status` / `topics` / `ask` / `search` / `brief` / `related` / `timeline`)
   computes vault freshness in one stat pass over the exact scanned surfaces
   (findings ledger, `projects/**/*.md`, `journals/agent-sessions/**`,
   `index_surfaces/**`). If the max vault mtime is newer than the marker (or
   no valid marker exists), TTY output gets the one-line warning header
   `⚠ index may be stale: vault changed since last build (<build time>) — run yaleb build`,
   and `--json` gains `stale: { stale: true, built_at, vault_changed_after_build: true }`
   (top-level field on object responses; `{ results, stale }` on list responses:
   `ask` / `search` / `timeline`); absent when fresh. **Semantic:** these
   mtimes/wall-clock values are OPERATIONAL metadata (freshness signaling),
   not index content. The marker lives beside the index, never in it, so
   `extract()` determinism and the V-2 pure-function property are unaffected.
2. **Atomic swap.** `yaleb build --apply` performs all ingest and purge writes
   against `data/index-build.db` (via `--db-path`), seeded from a byte copy of
   the current `data/index.db` so the pre-ingest drift/tombstone compares still
   measure against what readers currently see. Readers always see the previous
   **complete** index throughout the build. On a clean convergence verdict the
   CLI publishes the complete new db with a single POSIX rename
   `data/index-build.db` → `data/index.db`, then runs the authoritative V-2
   convergence compare against the **swapped** db (what readers will see) —
   also confirming that sealed rows decrypt under the new filename (the db key
   binds rows, not the filename). On ANY failure, `index-build.db` is deleted
   and `index.db` is left untouched (restored byte-for-byte from a pre-swap
   backup if a swap had already occurred). `data/index-build.db` is covered by
   the existing `data/` `.gitignore` rule.
3. **Standalone purge.** `yaleb purge [--config] [--json] [--dry-run]` is an
   extract-only pass (no ingest, no JSONL writes, no build marker) for consumers
   who deleted vault notes and want the index current without a full rebuild.
   It computes the db natural keys absent from a fresh extraction, sends them
   to `POST /purge/records|links|sessions` via the same `--body-file` chunking
   and V-2 compare machinery as `build --apply`, and reports purged counts per
   table plus post-purge convergence. Unlike `build`, `purge` mutates directly
   (deletion is its entire purpose); `--dry-run` is the report-only form.

## §2 The backend program (`backend/records.belay`)

Declarative sketch (the shape, not final source).

**Roles / kinds.** Honest names — the kind clause exists for exactly this:

```
role Builder
role Reader

scope BuilderRows(id: Int) for Builder kind admin   # rebuild writer
scope ReaderRows(id: Int)  for Reader  kind org     # query lanes
```

**Tables** — three `rows` schemas, one child:

```
rows Records {
  key: String key        # canonical composite: source_path + '#' + anchor + '#' + record_kind
  kind: String
  topic: String
  date: String
  author: String
  text: String
  source_path: String
  summary: String?       # nullable; absent rides the wire as key omission
  owner_note: Secret<String>?  # write-only by design (no-echo); the least-in-the-way test column for the Secret surface; most records have none
}

rows Links {
  key: String key        # from + '#' + to + '#' + rel
  from_path: String
  to_path: String
  rel: String
}

rows Sessions {
  key: String key        # source_path + '#' + session_id
  agent: String
  date: String
  summary: String
  source_path: String
}
```

**Engine clause `plain` — amended 2026-12-25.** The engine stays `plain`
(owner ruling D4: opt-out of whole-blob sealing), with ONE exception —
`records.owner_note` is `Secret<String>?` (verified 2026-12-25 in a local
spike against the Belay language implementation).

**Consequence: fields-only mode.** The child must be started in fields-only
mode — `BELAY_DB_SEAL=plain` + `BELAY_DB_SEAL_KEY` delivered from the unlocked
secrets store (`db.key` auto-generates on first sealed use if the store is
unlocked; a keyless `plain` child with a Secret field is refused at the
declare gate, fail-closed, never silent). Setup prerequisite:
`belay secrets init` once.

**Secret-field behaviors (verified 2026-12-25; backend implementer must know):**

- **(a) Has-guard.** Reads of `owner_note` require
  `when row.has(.owner_note)`; otherwise the check refuses with E_HAS_GUARD and
  names the repair.
- **(b) No-echo is a runtime wrap.** Check-green `print` renders
  `secret(Records.owner_note)`; the CLI can never receive the note's content
  (write-only confirmed).
- **(c) Field reads type as Unknown at check.** `let n: Int = row.owner_note`
  passes check and fails at run; do not type-annotate against the read — treat
  the read as write-and-guard-only.
- **(d) Clean `String` → secret field is legal; `secrets.NAME` → field is
  E_SECRET_LEAK.**

**Routes** (one-shot invoked, each bound to its role):

- `POST /ingest/records|links|sessions` — Builder. Reads `{"<table>":[...]}`
  from `--body-file`, maps each string with `go.json`, bulk upserts on one
  child via `db.upsert_for(p, <list>)` in bounded loops (`at_most`),
  all-or-nothing per call.
- `POST /purge/records|links|sessions` — Builder. Scoped keyed deletes for
  stale natural keys from `--body-file`, all-or-nothing per call.
- `GET /status` — Reader. Per-table counts + latest data date.
- `GET /topics` — Reader. Discoverability digest: kinds and topics with counts.
- `GET /ask` — Reader. `kind` / `topic` filters applied in Belay code over
  the scoped view.
- `GET /brief` — Reader. The context-warmup digest.
- `GET /related` — Reader. Records and links around a path.
- `GET /timeline` — Reader. Date-ordered history for a topic.
- `GET /links`, `GET /sessions` — Reader. Bulk read-back for the V-2 compare.
- `GET /search` — Reader (see §7; the CLI currently scores client-side).

**No runloop (D6).** The vault is the log; the db is the projection. A
runloop is added only if an ingest stream ever exists.

**Fuel.** `size --fuel` bounds the bulk loops. The CLI auto-sizes the budget
for `--apply` as `100000 + 400 × (records + links + sessions)` steps, shared
by every batched call in one run; an explicit `--fuel <n>` overrides it. The
measured 1k-row batch receipt (~730 rec/s, 2 frames, 1,075,218 wire bytes, one
transaction — V-3) is the calibration point.

## §3 The CLI verb family

Lives in this repo: `bin/yaleb.js`, `src/index.js`,
`src/commands/{yaleb,init}.js`, `src/lib/*`, per house conventions:

- One entry dispatcher plus modular lib files; register new verbs in
  `src/commands/yaleb.js` and keep `src/lib/help.js` in sync.
- `--json` on every command.
- Bare invocation = read-only diagnostic.
- Mutation only behind explicit flags: `build` requires `--apply`, else runs
  dry-run by default — mirror an audit/`--fix` pattern. Dry-run is pure
  compute: reports extraction counts and the plan; writes NOTHING (the JSONL
  streams are written by `--apply` only). A dry-run that writes is a bug
  (found live 2026-12-26).
- `execFileSync` with argv arrays only — no shell strings; body routes ride
  `--body-file <path>` (R14), chunked at `<=1 MiB` / `<=1024` elements.
- Paths from `config.json` (overridable via `--config` or `$YALEB_CONFIG`),
  never hardcoded (owner ruling D3).

Behaviour: `init` (writes a starter `config.json` + `data/`), `status`
(read-only: counts + latest date), `topics`, `ask`, `search`, `brief`,
`related`, `timeline` (query lanes; markdown digest or JSON), `build` (dry-run
is pure compute: reports extraction counts and the plan, writes NOTHING;
`--apply` = extract → JSONL → `belay run --body-file`
`POST /ingest/records|links|sessions` in `<=1 MiB` chunks → V-2 drift compare →
`POST /purge/records|links|sessions` for "extra" keys across all three tables →
convergence verify → atomic swap `data/index-build.db` → `data/index.db` →
post-swap convergence proof + `data/last-build` marker → fail loudly on any
remaining diff, deleting the staging db and leaving `index.db` untouched),
`purge` (extract-only tombstones against the current db, mutating directly;
`--dry-run` reports what would be purged), `surface add/list/remove`
(explicit `index_surfaces` config edits).

**Three guards (2026-12-27, guards lane, §1):**

- **Staleness signaling:** query verbs compare max mtime of the scanned vault
  surfaces against `data/last-build` (one stat pass, no extraction). TTY gets
  the one-line `⚠ index may be stale: vault changed since last build (<build time>) — run yaleb build`
  header; `--json` gains `stale: { stale: true, built_at, vault_changed_after_build: true }`
  (object responses: top-level field; list responses `ask`/`search`/`timeline`:
  `{ results, stale }`); absent/false when fresh. **Warnings are operational
  freshness signaling — index content is unaffected** and the marker stays
  beside the index, never in it.
- **Atomic swap:** `--apply` ingests into `data/index-build.db` (`--db-path`),
  swaps it over `data/index.db` with a POSIX rename on success only, and runs
  the convergence compare against the swapped db. **Readers always see a
  complete index** (previous complete index during the build, new complete
  index after the rename); any failure deletes `index-build.db` and leaves
  `index.db` untouched.
- **Standalone purge semantic:** `yaleb purge [--config] [--json] [--dry-run]`
  extracts fresh, computes db keys absent from the extraction, sends them to
  `POST /purge/<table>` (same compare/purge machinery as `build --apply`, no
  ingest), and reports purged counts per table + post-purge convergence. It
  mutates directly — deletion is its purpose — with `--dry-run` for the
  report-only form.

## §4 Capability grants

Host-side agent permissions are configured outside this repo, following least
authority:

- **Build lane** — holds the write capability for the index and the right to
  spawn the Belay binaries.
- **Query lanes** — gain exact read-only verb prefixes (`status`, `topics`,
  `ask`, `brief`, `related`, `timeline`, `search`); NOT `build` or `purge`.
- **Orchestrator lane** — stays deny (delegate to the lanes above).
- Ordering rule: host permissions are often last-match-wins — blanket allows
  precede explicit denies. Place read prefixes accordingly and verify with
  positive controls after any change.

## §5 Open items

1. **CLI sandbox vs out-of-vault paths (D3 verification).** Verify the host's
   path-sandbox rules do not block spawning the `belay` binary with `data/`
   paths outside `BRAIN_ROOT` (config resolution is config-relative; it must
   not pass through the vault path sandbox).
2. **Fuel budget.** Measured and recorded in §2 above (`100000 + 400 × N`).
3. **Capability grant wiring.** Host-specific; frozen until service restart,
   then verify with positive controls.
4. **Keep the main branch clean** — the projection pre-flight refuses unmerged
   branches (lesson 2026-12-24).
5. **The secrets trade-off.** The "sensitive-but-agent-readable data has no
   type" language gap stays open in the Belay findings corpus; v1 relies on
   the personal-vault trust boundary.
6. **Secret field-read typing.** The check-time Unknown typing of secret field
   reads (asymmetry vs E_SECRET_LEAK on true Secret params) is filed as
   language feedback 2026-12-25 — if the language tightens it, revisit (c).

## §6 Success metric

Belay context warmup: from 20–50 file reads per design pass to **<10 reads +
1–3 `yaleb` calls**. The `brief` verb is the primary instrument; measure on
the first real design pass after v1 lands.

## §7 v1.1 surface extensions (2026-12-26)

Two additions close the two visibility gaps the metric test quantified: arc
names living in prose rather than topic tags, and repo-side design notes living
outside the vault.

1. **`GET /search`** (`backend/records.belay`) — Reader route taking
   `term: Tainted<String>` (and `out: PrintCapability`, always injected by
   `belay run --route`; Belay has no `?` optional-parameter syntax). Returns
   `List<Row>` from the scoped `Records` view where `term` occurs in `text`,
   `key`, `topic`, or (when present, via `when r.has(.summary)`) `summary`.
   Exposed in early designs as `yaleb search <term> [--kind <k>] [--config ...] [--json]`;
   the shipped implementation performs one full records fetch
   (`GET /ask '*' '*'`) and scores it client-side with tokens + prefix +
   synonyms (`src/lib/searchlib.js`, `synonyms.json`), deterministic and
   model-free. `--kind` is a client-side post-filter over the returned rows'
   `kind` column.
   **Contains-verb receipts:** `String.contains(String) -> Bool`
   is byte-exact and case-sensitive; `String.lower() -> String` folds ASCII
   letters only. Both needle and haystack pass through `.lower()` and the
   taint-consuming `.html()` escape so the five metacharacters escape
   identically on both sides.
2. **`index_surfaces` config key** — optional list of `{ "name": ..., "root": ... }`
   entries (config order; roots resolved relative to `config.json`). Each root
   is walked like `projects/**/*.md` (sorted files, per-H1/H2 records,
   headingless whole-note, oversized H3/line-range fallbacks). Surface records
   get `source_path = "<name>/" + <root-relative POSIX path>` and
   `topic = <name>` (frontmatter `topic`/`author`/`created`/`type` override /
   honor). Wikilinks in surface notes produce `links` rows with `from_path` in
   the same `<name>/...` form. Manage entries with
   `yaleb surface add/list/remove`.

No hash-pinned trust declaration in `backend/records.belay` was touched.
