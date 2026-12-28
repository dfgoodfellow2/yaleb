# Yaleb

Yaleb indexes your markdown vault into a database that is a provable pure function of your files — every build ends with a semantic-equality compare against the vault, tombstones keep deletions honest, and the backend is a checked, capability-scoped Belay program. Built for agent workflows: `node bin/yaleb.js brief` replaces the 20–50-file warmup with one call.

## Quickstart

Prerequisites:

- **Node.js >= 18** — runs the CLI.
- **Go >= 1.27** (`go.mod` pins `go 1.27`) — `tools/gojson`, the trusted `go.json` mapping foreign, is rebuilt with `go build` on **every `build --apply`** into `<data-dir>/bin/gojson`. To skip Go, set `gojson_bin` in the config to a prebuilt binary.
- **Belay** — install the `belay` and `belay-db` release binaries from [belay-lang.dev](https://belay-lang.dev) and put them on `PATH` (or set `belay_bin` / `belay_db_bin`, or `belay_repo`, in the config).

Run `node bin/yaleb.js init` from this checkout (or `yaleb init` once `yaleb` is on `PATH`) and follow the prompts — there is no `npm link` prerequisite and no manual `belay secrets init` step beforehand. If you confirm the `YALEB_CONFIG` prompt, init appends `export YALEB_CONFIG="<abs config path>"` to your shell rc so every `yaleb <verb>` finds the config without `--config`; otherwise running from the config's directory (or up to 6 directories below it) also discovers `config.json` automatically. The examples below use `node bin/yaleb.js <verb>` from this checkout; once init has added `yaleb` to `PATH` (or after `npm link`), the short `yaleb <verb>` form works identically.

```sh
node bin/yaleb.js init                                       # prompts: notes dir → state dir → findings ledger → secrets → PATH → YALEB_CONFIG → optional build
yaleb status --config /path/to/yaleb-state/config.json
yaleb topics --config /path/to/yaleb-state/config.json
yaleb ask '*' '*' --config /path/to/yaleb-state/config.json --json
yaleb search upsert_for --config /path/to/yaleb-state/config.json --json
yaleb brief --config /path/to/yaleb-state/config.json
yaleb surface add /path/to/a/repo/design-notes --config /path/to/yaleb-state/config.json
yaleb build --config /path/to/yaleb-state/config.json --apply
```

`init` walks through the real onboarding flow:

1. **Notes dir** → **state dir** (suggested outside the notes' git repo; see [the vault-footgun guard](#init--onboarding-and-the-vault-footgun-guard)).
2. **Findings ledger auto-detection**: if `<notes-dir>/personal/systems/agent-findings.md` exists, init prints `✓ findings ledger detected: personal/systems/agent-findings.md` and sets `findings_file` in `config.json` automatically; otherwise it offers an optional validated prompt for another ledger. Non-TTY runs auto-detect silently, or omit the key and print `# no findings ledger detected — set config.findings_file to index one` on stderr.
3. **Secrets created during init**: Belay owns the passphrase prompt (`New passphrase:` / `Confirm passphrase:`) and creates the per-user `.belay-secrets` store required by the `plain` + fields-only backend. The passphrase is asked once here and again once for an accepted first build — never stored in `config.json`. Without an unlocked secrets store, Belay refuses the run with **`E_SECRET_MISSING`** (an environment provisioning failure, never a silent plaintext fallback). **On a headless host**, set `belay_secrets_key_file` in the config to an owner-only (`0600`) passphrase file so `belay run --secrets-key-file` can unlock the store without a prompt; do not commit it.
4. **PATH confirm** → **`YALEB_CONFIG` confirm** (appends `export YALEB_CONFIG="<abs config path>"` to the detected shell rc, grep-first so it never duplicates an existing line) → **optional build** with `#`-commentary phase announcements (`# ingesting records/links/sessions…`, `# purging stale keys…`, `# verifying (V-2 compare)…`) → **verdict** (`✓ index built and verified — <R> records / <L> links / <S> sessions`) and adaptive next steps (status/topics/ask/search/brief when built, or the build command when skipped).

To index repo directories alongside your vault — for example a project's `design-notes` folder or a checked-out corpus such as the Belay `.redteam` notes — use `yaleb surface add <dir>` (optionally `--name <label>` and `--config <cfg>`). Each surface is walked like `projects/**/*.md` with `source_path = "<name>/<root-relative path>"`; manage them with `surface list` / `surface remove` and run `yaleb build --config <cfg> --apply` to refresh the index. See [What gets indexed](#what-gets-indexed).

See [Trust, `.belay-audit`, and secrets](#trust-belay-audit-and-secrets) for the full secrets and trust story.

### `init` — onboarding and the vault-footgun guard

On a TTY, `node bin/yaleb.js init [dir]` follows this prompt flow:

1. `Notes directory (your markdown files) [current directory]:` — the vault root (`brain_root`); must exist and be a directory.
2. `State directory (config + data) [<state-dir>]:` — where `config.json` and `data/` are written. If the notes dir is **not** inside a git repo, the suggestion is the current directory. If it **is** inside a git repo (a typical Obsidian vault), the suggestion is a sibling `yaleb-state` directory **outside** that repo (or `~/yaleb-state` when the repo's parent is home), with the note `# config + data are derived files — keep them out of your notes' git repo`.
3. **Findings ledger** (detected right after the notes dir is resolved) — if `<brain_root>/personal/systems/agent-findings.md` exists, init prints `✓ findings ledger detected: personal/systems/agent-findings.md` and writes `"findings_file": "personal/systems/agent-findings.md"` into `config.json` with no extra prompt; otherwise it prompts `Findings ledger file (optional, relative to notes dir, enter to skip):` and validates that a non-empty answer is an existing file (re-prompting on a bad path, omitting the key on an empty answer).
4. **Secrets created during init** — init checks the backend program's `.belay-secrets` store: if it already exists, init prints `✓ secrets store already initialized at <path>` and skips provisioning; otherwise it runs `belay secrets init` with cwd = `<yaleb checkout>/backend` (the directory holding the backend program), so Belay prompts for the passphrase once and the store lands where `belay run` resolves it from the program's baseDir — the nearest ancestor carrying a `.belay-audit`, `.belay-policy`, or `.git` marker. Declining or Ctrl-C prints the exact `cd <backend dir> && belay secrets init` command and continues init. Unrelated `.belay-secrets` stores found walking up from the backend dir to the repo root and home are reported with a single `# note: an unrelated .belay-secrets exists at <path> — the backend uses <backend-dir>/.belay-secrets` line each and are never touched or deleted.
5. `Add yaleb to your PATH? [y/N]` — symlink `~/.local/bin/yaleb` to this checkout's JS entrypoint when that directory is on PATH, with a deduplicated shell rc alias as fallback; declining prints the copy-paste-safe manual instruction. `--path` auto-yes, `--no-path` skips silently.
6. `Set YALEB_CONFIG in your shell rc so every yaleb command finds this config? [y/N]` — on confirm, appends `export YALEB_CONFIG="<abs config path>"` to `~/.bashrc` (or `~/.zshrc` when `$SHELL` is zsh), prints the exact line plus a `source <rc>` note and an undo note. Grep-first: a shell rc that already sets `YALEB_CONFIG` is reported and left untouched; declining prints the copy-paste-safe manual instruction. `--env` auto-yes, `--no-env` skips silently.
7. `Build the index now? [y/N]` — preceded by `# about to index ~<N> notes from <notes dir> — typically under a minute` (N is the exact count from the vault scan). Answering `y` runs the **same** `build --apply` engine immediately: batched per-table ingest, tombstone purge, V-2 semantic-equality compare, and atomic swap, with one `#`-commentary line announcing each phase (`# ingesting records/links/sessions…`, `# purging stale keys…`, `# verifying (V-2 compare)…`) and the build's own verdict ending in `✓ index built and verified — <R> records / <L> links / <S> sessions`. Because `belay run` would otherwise prompt for the secrets-store passphrase once per child process, init asks for it once (`Passphrase for .belay-secrets: `) and passes it to the build through a temporary owner-only (`0600`) `--secrets-key-file` that is deleted right after the build — never written to `config.json`. On failure the Belay diagnostic prints verbatim with the exact `yaleb build --config <cfg> --apply` re-run command; `config.json`, PATH, and the secrets store survive, and init exits nonzero since you opted in. Answering `n` exits 0 with the build command in next steps. Next steps adapt to a built index (status/topics/ask/search/brief plus `# rebuild anytime: ...`); non-interactive runs never prompt and keep the existing build command in next steps.

**Why the guard:** `config.json`, `data/`, and the `.belay-secrets` store are derived, disposable files. Running `yaleb init` from inside a git-backed vault drops them into the notes' repo, so the vault's backups start committing index churn. Before accepting a location inside *any* git repo other than Yaleb's own checkout, init prints a warning about churn in that repo's backups and asks `keep this location? [y/N]`; answering anything but `y`/`yes` re-prompts for the state dir.

**Non-interactive runs** (no TTY, `--json`, or an explicit `--data-dir`) never prompt: the `[dir]`, `--notes-dir`, and `--data-dir` flags behave as before (flags win), the outside-repo suggestions are skipped, and an in-repo state dir prints only a warning on stderr. Auto-detection of the default findings ledger still applies (silently); without it, the key is omitted and `# no findings ledger detected — set config.findings_file to index one` is printed on stderr. In all modes init points `program` and `synonyms_file` at this package, checks the Belay binaries on `PATH`, and prints the exact `cd <backend dir> && belay secrets init` command and passphrase-file guidance.

`node bin/yaleb.js build` without `--apply` is a pure dry-run: it reports what WOULD be extracted and writes nothing. `--apply` writes the JSONL streams, ingests them through a checked Belay program, purges stale keys, compares the resulting db against a fresh extraction, and atomically swaps the new index into place.

Queries are one-shot `belay run --route ...` invocations — no daemon, no socket. Every command supports `--json`; bare `node bin/yaleb.js` is a read-only diagnostic.

## What gets indexed

- **Markdown notes** (`projects/**/*.md` under `brain_root`): H1/H2 section records with inherited frontmatter (`type`, `topic`, `author`, `created`), deterministic anchor slugs, headingless whole-note fallback, and deterministic H3/line-range parts for oversized sections. Fenced and inline code is masked for link extraction.
- **Sectioned ledger notes** (configurable `findings_file`, auto-detected at `personal/systems/agent-findings.md` by `init`, otherwise default `personal/systems/findings.md`): dated `- YYYY-MM-DD: ...` entries numbered per H2 section so appending never re-keys earlier records.
- **Session notes** (`journals/agent-sessions/**`): one `sessions` row per note, with date, agent, and summary.
- **Wikilinks** (`links`): `[[target]]`, `[[target|alias]]`, `[[target#Heading]]` resolved across the vault, excluding frontmatter and code spans.
- **Optional surfaces** (`index_surfaces`): extra directories walked like `projects/**/*.md`, with `source_path = "<name>/<root-relative path>"`. Manage them with `node bin/yaleb.js surface add|list|remove`.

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
- **Tombstones** — stale keys from deleted or renamed notes are removed per table via scoped `delete_for_key` calls (`POST /purge/records|links|sessions`, `--body-file` chunked at <=1 MiB / <=1024 elements). `node bin/yaleb.js purge` runs this deletion-only convergence pass standalone (`--dry-run` for a report-only pass).
- **Atomic swap & staleness** — `--apply` builds `data/index-build.db` and renames it over `data/index.db` on success only; on any failure the staging db is deleted and the published index is untouched. After a successful swap, `data/last-build` records the UTC build timestamp; query verbs compare it to the max mtime of the scanned vault surfaces and warn (`⚠ index may be stale`) or emit `stale` in `--json` when the vault has changed. This marker is operational metadata beside the index, never inside it.

See [`docs/design-v1.md`](docs/design-v1.md) for the design record.

## Search model

`node bin/yaleb.js search <term>` is deterministic, model-free, and offline: one full records fetch (`GET /ask '*' '*'`) is scored client-side in [`src/lib/searchlib.js`](src/lib/searchlib.js) using [`synonyms.json`](synonyms.json).

- Query and fields are normalized identically to Belay's `String.html().lower()` (HTML-escape five metacharacters, fold ASCII A–Z).
- Tokens are lowercase alphanumeric runs of length >= 3 (plus the raw phrase), dropping a fixed English stopword list.
- Field weights: `key` 4 > `topic` 3 > `summary` 2 > `text` 1; prefix match 0.5× field weight; synonym expansion 0.75×; all query tokens matched ×1.5; exact raw phrase in `text` ×2.
- Score-0 rows are dropped; results are sorted by score desc, date desc, key asc, with a numeric `score` per row in `--json`. `--kind <k>` post-filters by the `kind` column, and `--full` prints complete hit text on a TTY.

## Configuration

Config resolution ladder (first match wins):

1. `--config <path>`
2. `$YALEB_CONFIG` (init offers to persist this in your shell rc via `export YALEB_CONFIG="<abs config path>"`)
3. `./config.json` in the current working directory
4. Walk up parent directories looking for `config.json` (git-style, up to 6 levels above cwd, stopping at the filesystem root)
5. Otherwise fail with the searched locations and remedies:

```
No yaleb config: pass --config <path>, set YALEB_CONFIG, or run `yaleb init <dir>` to create one (searched: ./config.json, ../config.json, ../../config.json, ...)
```

A discovered `config.json` is validated like an explicitly passed one: there is no silent fall-through to a parent when the first match is malformed. Every path inside the config resolves relative to the **config file's directory** (absolute paths also work); bare binary names resolve on `PATH`. [`config.example.json`](config.example.json) is a schema-only template with placeholder values — replace them before use, or let `node bin/yaleb.js init` generate a ready `config.json` pointing at this package's backend and synonyms.

| Key | Required | Meaning |
| --- | --- | --- |
| `brain_root` | build | Root of the markdown vault to scan. |
| `program` | yes | Path to the Belay backend program (`backend/records.belay`); resolves relative to the config file's directory (absolute paths also fine). |
| `db_path` | apply / queries | SQLite index path (e.g. `data/index.db`). Staging db, build marker, and `data/bin/` are derived beside it. |
| `ingest_jsonl` | build | Path to the `records` JSONL stream; `links.jsonl` and `sessions.jsonl` are derived as siblings in the same directory. Written by `--apply` only. |
| `index_surfaces` | no | Array of `{ "name": "...", "root": "..." }` extra directories to index; manage with `node bin/yaleb.js surface add/list/remove`. |
| `synonyms_file` | no | Optional auditable JSON map of terms to synonym lists for close matching; resolves relative to the config file's directory (absolute paths also fine), and a missing file means no expansion. |
| `findings_file` | no | Optional brain_root-relative (or absolute) sectioned ledger path. `yaleb init` auto-detects `personal/systems/agent-findings.md` under the notes dir and writes it here automatically; otherwise init offers an optional prompt. Relative values resolve against `brain_root` (not the config dir); when omitted, the extractor's fallback is `personal/systems/findings.md`. |
| `belay_bin` | yes* | `belay` binary (bare name on `PATH` or path relative to the config dir). Required unless `belay_repo` is set. |
| `belay_db_bin` | no | `belay-db` binary (the `go.sqlite` foreign). Defaults to `data/bin/belay-db`; install Belay or set this key. |
| `belay_repo` | no | Optional path to a Belay source checkout; when set, `belay` / `belay-db` are built with `go build ./cmd/<name>` into `data/bin/`. |
| `gojson_bin` | no | Optional prebuilt trusted `go.json` foreign binary; otherwise built from `tools/gojson` into `data/bin/gojson` on every `--apply`. |
| `belay_secrets_key_file` | no | Optional path to a `0600` passphrase file for an unlocked Belay secrets store on headless hosts. The CLI never reads or guesses the passphrase itself. |

> **Config table note:** `program` and `synonyms_file` resolve relative to the config file's directory (absolute paths are also fine), the same rule as every other path in the config. `node bin/yaleb.js init` generates a ready `config.json` for you; `config.example.json` is only a schema-only reference template with placeholder values.

Secrets: `records.owner_note` is a `Secret<String>?` column in fields-only `plain` mode; provision the per-user store once with `belay secrets init` before `build --apply`. The CLI never prints its content.

## Trust, `.belay-audit`, and secrets

### What the grants mean

[`backend/records.belay`](backend/records.belay) declares two `foreign trusted` seams:

```
foreign trusted go.sqlite
  (op: String) -> Row
  engine: go.sqlite plain

foreign trusted go.json
  (raw: Tainted<String>) -> Row
```

[`.belay-audit`](.belay-audit) is the human-owned audit file shipped with this package. It grants trust for those two shipped declarations, by declaration-text hash:

```
trusted go.sqlite hash e1337cf5e9d73d54e10d27a763546d0c2fc440de056e803d5a156807b64b2b81
trusted go.json hash 73ce14d1941eb1b6630db10494ba9cd5057b517a047b506d02e26d180d814f15
```

Each hash is the **SHA-256 of the canonical text of the foreign declaration**, *not* a hash of the foreign binary. The `go.json` foreign is compiled from this repository's small, auditable [`tools/gojson`](tools/gojson) Go package (one mapping seam for JSONL rows), and the `go.sqlite` foreign is the Belay project's SQLite engine (`belay-db`). Trust is a privilege an agent cannot grant itself: keep `.belay-audit` under version control and review any change to the foreign declarations or pinned hashes as a trust-boundary change.

- **What a user gets:** with the shipped backend and `.belay-audit`, the trusted `go.json` and `go.sqlite` seams work out of the box — `belay check` and `belay run` accept the declarations, so `build --apply` and all query verbs need no manual grant steps.
- **What refuses:** editing either `foreign trusted` declaration line in `backend/records.belay` (its name, signature, engine clause, or canonical declaration text) changes its hash. Belay refuses with `E_FOREIGN` ("audit grant for `…` does not match the foreign declaration"), showing both the declaration hash and the pinned hash. The repair is intentional: re-audit the changed declaration and re-grant by updating the corresponding `trusted <name> hash <sha256>` line in `.belay-audit`. Non-declaration edits in `backend/records.belay` (comments, routes, helpers) do not change the pinned hashes.
- **What does NOT refuse:** locally rebuilding `belay`, `belay-db`, or `tools/gojson` — including the `go build` of `tools/gojson` on every `--apply` or building Belay from a source checkout via `belay_repo` — does **not** trip the grants, because the hashes pin declaration text, not binary bytes. `--foreign go.json=<path>` and `--foreign go.sqlite=<path>` still select which binaries run, but rebuilding them does not invalidate the audit.
- **Where `.belay-audit` must live:** Belay resolves `.belay-audit` relative to the backend program file (`backend/records.belay`), walking up to the repository root — *not* relative to the current working directory. Keep `.belay-audit` beside `backend/records.belay` in this package; running `node bin/yaleb.js …` from a notes-directory cwd is fine (verified in adoption gates).

### Body-call cap (`--body-file`)

`belay run --body-file <path>` reads the whole body from a file, but the run door caps **one body call at 1 MiB (`serveMaxJSONBytes`) and 1024 array elements** (413 PayloadTooLarge above it). The chunker is built into the CLI: `node bin/yaleb.js build --apply` and `node bin/yaleb.js purge` automatically split each stream into `<=1 MiB` / `<=1024`-element body files for `POST /ingest/records|links|sessions` and `POST /purge/records|links|sessions`, each batch one all-or-nothing upsert or delete. If you call those routes directly with `belay run --body-file`, chunk your own body to the same bounds.

### Secrets and the trust boundary

The audit grants cover the two foreign declaration seams; the rest of the boundary is capability-scoped roles (`Builder` / `Reader`), the dual-compare verification gate, and the per-user secrets store.

- **What the grants mean:** a `foreign trusted` declaration with a matching `.belay-audit` grant may return clean typed values instead of `Tainted`; a stale or missing grant refuses at check and run.
- **What editing `backend/records.belay` triggers:** editing either `foreign trusted` declaration line triggers an `E_FOREIGN` hash mismatch → re-audit and update the hash in `.belay-audit`. That refusal is the intentional human trust boundary, not a nuisance to bypass.
- **Per-user secrets:** `.belay-secrets`, its passphrase, and the `db.key` secret inside it are **per-user** — created locally by `belay secrets init` (never shipped or committed; `.gitignore` excludes `.belay-secrets` and passphrase files). `db.key` auto-generates into the unlocked store on first sealed use; there is no raw key file to `cat`.
- **How the key reaches the child:** the `belay run` door unlocks `.belay-secrets` (interactive passphrase prompt or `--secrets-key-file` from `belay_secrets_key_file`), resolves `db.key`, and delivers `BELAY_DB_SEAL=plain` plus `BELAY_DB_SEAL_KEY=<key>` to the child environment automatically. A missing or locked store refuses with `E_SECRET_MISSING`; the CLI never reads or guesses the passphrase and never prints `owner_note`.

| Ships in Yaleb (versioned, auditable) | Per-user (created locally, never shipped) |
| --- | --- |
| `backend/records.belay` (schemas, roles, routes, declarations) | `.belay-secrets` (owner-only encrypted store) |
| `.belay-audit` (two declaration-text SHA-256 grants) | passphrase / `belay_secrets_key_file` (`0600`) |
| `tools/gojson` (source for the `go.json` foreign) | `db.key` secret inside the store (auto-generated on first sealed use) |
| `synonyms.json`, `config.example.json`, CLI, docs, tests | `config.json`, `data/index.db`, `data/*.jsonl`, `data/last-build`, `data/bin/*` |

## License

MIT — see [LICENSE](LICENSE).
