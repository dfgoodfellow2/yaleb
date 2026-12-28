# Yaleb

Yaleb indexes your markdown vault into a database that is a provable pure function of your files — every build ends with a semantic-equality compare against the vault, tombstones keep deletions honest, and the backend is a checked, capability-scoped Belay program. Built for agent workflows: `yaleb brief` replaces the 20–50-file warmup with one call.

## Quickstart

Requirements: Node.js >= 18, Go (to compile the trusted `go.json` mapping foreign once), and the [Belay](https://belay-lang.dev) release binaries `belay` and `belay-db` on `PATH`.

```sh
node bin/yaleb.js init /path/to/your/notes      # or `yaleb init` when installed via npm link
yaleb build --config /path/to/your/notes/config.json --apply
yaleb status --config /path/to/your/notes/config.json
yaleb topics --config /path/to/your/notes/config.json
yaleb ask '*' '*' --config /path/to/your/notes/config.json --json
yaleb search upsert_for --config /path/to/your/notes/config.json --json
yaleb brief --config /path/to/your/notes/config.json
```

`yaleb init [dir]` writes `<dir>/config.json`, creates `<dir>/data/`, points `program` and `synonyms_file` at this package, and checks the Belay binaries on `PATH`. Use `--notes-dir` and `--data-dir` to separate the vault from the derived index.

`yaleb build` without `--apply` is a pure dry-run: it reports what WOULD be extracted and writes nothing. `--apply` writes the JSONL streams, ingests them through a checked Belay program, purges stale keys, compares the resulting db against a fresh extraction, and atomically swaps the new index into place.

Queries are one-shot `belay run --route ...` invocations — no daemon, no socket. Every command supports `--json`; bare `yaleb` is a read-only diagnostic.

## What gets indexed

- **Markdown notes** (`projects/**/*.md` under `brain_root`): H1/H2 section records with inherited frontmatter (`type`, `topic`, `author`, `created`), deterministic anchor slugs, headingless whole-note fallback, and deterministic H3/line-range parts for oversized sections. Fenced and inline code is masked for link extraction.
- **Sectioned ledger notes** (configurable `findings_file`, default `personal/systems/findings.md`): dated `- YYYY-MM-DD: ...` entries numbered per H2 section so appending never re-keys earlier records.
- **Session notes** (`journals/agent-sessions/**`): one `sessions` row per note, with date, agent, and summary.
- **Wikilinks** (`links`): `[[target]]`, `[[target|alias]]`, `[[target#Heading]]` resolved across the vault, excluding frontmatter and code spans.
- **Optional surfaces** (`index_surfaces`): extra directories walked like `projects/**/*.md`, with `source_path = "<name>/<root-relative path>"`. Manage them with `yaleb surface add|list|remove`.

All three tables use canonical natural keys (`records`: `source_path#anchor#kind`, `links`: `from#to#rel`, `sessions`: `source_path#session_id`) and deterministic sorted-key JSONL serialization. Nothing in the index depends on wall-clock time, locale, or order of traversal.

## Architecture

```
markdown vault ──▶ yaleb (pure extractor, src/lib/)
                       │  dry-run: in-memory counts, zero writes
                       ▼  --apply: JSONL streams (data/*.jsonl)
                   ┌────────────────────────────────────────────┐
                   │ belay run backend/records.belay            │
                   │   go.json foreign  ──▶ typed bulk upsert   │
                   │   go.sqlite foreign ──▶ three-row db       │
                   │   capability-scoped Builder / Reader roles │
                   └────────────────────────────────────────────┘
                       │  V-2 dual semantic-equality compare + tombstones
                       ▼  atomic rename: data/index-build.db → data/index.db
                  readers (one-shot query verbs)
```

- **Belay backend** — [`backend/records.belay`](backend/records.belay) declares three `rows` schemas (`records`, `links`, `sessions`), honest `Builder` (`admin`) and `Reader` (`org`) roles, and one-shot routes for ingest, purge, and queries. It has no runloop: the vault is the log and the derived db is a pure projection. See [Belay](https://belay-lang.dev) for the language, its declaration checks, capability model, and proof gates.
- **Dual-compare verification** — every `--apply` compares a fresh extraction against the db *before* ingest (pre-ingest drift: changed rows are a fatal alarm; extra rows are actionable tombstones) and *after* ingest + purge (convergence: 0 changed / 0 extra / 0 missing across all three tables). Comparison is semantic equality of natural-key → field-content maps (identity columns and the `table` control field ignored), never a byte comparison. A non-clean verdict refuses the swap and exits nonzero; the db is a pure function of the vault, so a diff is a bug, never something to patch.
- **Tombstones** — stale keys from deleted or renamed notes are removed per table via scoped `delete_for_key` calls (`POST /purge/records|links|sessions`, `--body-file` chunked at <=1 MiB / <=1024 elements). `yaleb purge` runs this deletion-only convergence pass standalone (`--dry-run` for a report-only pass).
- **Atomic swap & staleness** — `--apply` builds `data/index-build.db` and renames it over `data/index.db` on success only; on any failure the staging db is deleted and the published index is untouched. After a successful swap, `data/last-build` records the UTC build timestamp; query verbs compare it to the max mtime of the scanned vault surfaces and warn (`⚠ index may be stale`) or emit `stale` in `--json` when the vault has changed. This marker is operational metadata beside the index, never inside it.

See [`docs/design-v1.md`](docs/design-v1.md) for the design record.

## Search model

`yaleb search <term>` is deterministic, model-free, and offline: one full records fetch (`GET /ask '*' '*'`) is scored client-side in [`src/lib/searchlib.js`](src/lib/searchlib.js) using [`synonyms.json`](synonyms.json).

- Query and fields are normalized identically to Belay's `String.html().lower()` (HTML-escape five metacharacters, fold ASCII A–Z).
- Tokens are lowercase alphanumeric runs of length >= 3 (plus the raw phrase), dropping a fixed English stopword list.
- Field weights: `key` 4 > `topic` 3 > `summary` 2 > `text` 1; prefix match 0.5× field weight; synonym expansion 0.75×; all query tokens matched ×1.5; exact raw phrase in `text` ×2.
- Score-0 rows are dropped; results are sorted by score desc, date desc, key asc, with a numeric `score` per row in `--json`. `--kind <k>` post-filters by the `kind` column, and `--full` prints complete hit text on a TTY.

## Configuration

Config resolution order: `--config <path>`, then `$YALEB_CONFIG`. There is no hardcoded default path. Every path inside the config resolves relative to the config file's directory; bare binary names resolve on `PATH`. See [`config.example.json`](config.example.json).

| Key | Required | Meaning |
| --- | --- | --- |
| `brain_root` | build | Root of the markdown vault to scan. |
| `program` | yes | Path to the Belay backend program (`backend/records.belay`). |
| `db_path` | apply / queries | SQLite index path (e.g. `data/index.db`). Staging db, build marker, and `data/bin/` are derived beside it. |
| `ingest_jsonl` | build | Path to the `records` JSONL stream; `links.jsonl` and `sessions.jsonl` are derived as siblings in the same directory. Written by `--apply` only. |
| `index_surfaces` | no | Array of `{ "name": "...", "root": "..." }` extra directories to index; manage with `yaleb surface add/list/remove`. |
| `synonyms_file` | no | Optional auditable JSON map of terms to synonym lists for close matching; a missing file means no expansion. |
| `findings_file` | no | Vault-relative (or absolute) sectioned ledger path; default `personal/systems/findings.md`. |
| `belay_bin` | yes* | `belay` binary (bare name on `PATH` or path relative to the config dir). Required unless `belay_repo` is set. |
| `belay_db_bin` | no | `belay-db` binary (the `go.sqlite` foreign). Defaults to `data/bin/belay-db`; install Belay or set this key. |
| `belay_repo` | no | Optional path to a Belay source checkout; when set, `belay` / `belay-db` are built with `go build ./cmd/<name>` into `data/bin/`. |
| `gojson_bin` | no | Optional prebuilt trusted `go.json` foreign binary; otherwise built from `tools/gojson` into `data/bin/gojson` on `--apply`. |
| `belay_secrets_key_file` | no | Optional path to a `0600` passphrase file for an unlocked Belay secrets store on headless hosts. The CLI never reads or guesses the passphrase itself. |

Secrets: `records.owner_note` is a `Secret<String>?` column in fields-only `plain` mode; provision the store once with `belay secrets init`. The CLI never prints its content.

## The `.belay-audit` trust story

[`.belay-audit`](.belay-audit) pins the SHA-256 hashes of the two trusted foreigns declared in `backend/records.belay`:

```
foreign trusted go.sqlite   (op: String) -> Row   engine: go.sqlite plain
foreign trusted go.json     (raw: Tainted<String>) -> Row
```

The audit file is checked by Belay at run time; if the declared foreign binary does not match its pinned hash, the run is refused. The `go.json` foreign is compiled from this repository's small, auditable [`tools/gojson`](tools/gojson) Go package (one mapping seam for JSONL rows), and the `go.sqlite` foreign is the Belay project's SQLite engine. Keep `.belay-audit` under version control and review any change to the foreign declarations or pinned hashes as a trust-boundary change.

## License

MIT — see [LICENSE](LICENSE).
