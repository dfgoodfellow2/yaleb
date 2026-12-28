import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { parseArgs } from "../lib/args.js";
import { extract, serialize, scannedVaultFiles } from "../lib/extract.js";
import { asciiLower, loadSynonyms, searchRows } from "../lib/searchlib.js";
import {
  json,
  text,
  header,
  section,
  item,
  printList,
  error,
  success,
  warning,
  BOLD,
  ITALIC,
  RESET,
  DIM,
  CYAN,
  GREEN,
  YELLOW,
  RED,
} from "../lib/output.js";

const CONFIG_ENV = "YALEB_CONFIG";

// Batched `--apply` (and purge) fuel: a batched route processes the whole
// stream in ONE belay program execution, so the interpreter's default 100k step
// budget covers only ~400 records (adoption gates: ~250 steps/record at 400
// records / 100k). 400 per record adds margin for the split+map+upsert chain's
// per-record overhead across records + links + sessions (and key-list purges).
const FUEL_BASE = 100000;
const FUEL_PER_RECORD = 400;

function fuelBudget(counts, explicit = null) {
  const auto = FUEL_BASE + FUEL_PER_RECORD * (counts.records + counts.links + counts.sessions);
  if (explicit !== null && explicit !== undefined && explicit !== "") {
    return { computed: explicit, source: "explicit" };
  }
  return { computed: auto, source: "auto" };
}

function parseFuelArg(value) {
  if (value === undefined || value === null || value === "") return { value: null };
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    return { error: `--fuel needs a positive integer, got ${JSON.stringify(value)}` };
  }
  return { value: n };
}

// Surface a belay child-process failure: the diagnostic is printed verbatim,
// and an E_FUEL on an apply/purge adds the operator hint (auto-sizing should
// already have prevented it at default counts, so it is a finding).
function emitBelayFailure(phase, err) {
  const stderr = err && err.stderr ? String(err.stderr) : "";
  if (stderr.trim()) {
    process.stderr.write(stderr.endsWith("\n") ? stderr : stderr + "\n");
    if (stderr.includes("E_FUEL")) {
      error("E_FUEL on an apply/purge: re-run with a higher --fuel and file the count as a finding");
    }
  } else {
    error(`${phase} failed: ${(err && err.message) || String(err)}`);
  }
}

export const VERSION = "1.0.0";
export const commands = [
  "init", "build", "status", "topics", "ask", "search", "brief",
  "related", "timeline", "surface", "purge",
];

export const HELP = `
  ${BOLD}Yaleb${RESET}

  Verifiable Markdown-vault index. Each query verb spawns one-shot
  \`belay run --route 'GET /<route>'\` against the program named in the config;
  no socket, no daemon. Bare \`yaleb\` is a read-only diagnostic.

  ${ITALIC}Usage:${RESET}
    yaleb [options]
    yaleb init [dir] [--notes-dir <path>] [--data-dir <path>] [--json] [--path] [--no-path] [--env] [--no-env]
    yaleb status [--config <path>] [--json]
    yaleb topics [--config <path>] [--json]
    yaleb ask <kind> <topic> [--config <path>] [--json] [--full]
    yaleb search <term> [--kind <k>] [--config <path>] [--json] [--full]
    yaleb brief [topic] [--config <path>] [--json]
    yaleb related <path> [--config <path>] [--json]
    yaleb timeline <topic> [--config <path>] [--json]
    yaleb build [--config <path>] [--json] [--apply]
    yaleb purge [--config <path>] [--json] [--dry-run]
    yaleb surface add [dir] [--name <n>] [--config <path>] [--json]
    yaleb surface list [--config <path>] [--json]
    yaleb surface remove <name-or-root> [--config <path>] [--json]

  ${ITALIC}Init (onboarding + vault-footgun guard):${RESET}
    \`yaleb init\` on a TTY prompts for the notes directory and where
    config.json + data/ should live. When the notes dir is inside a git repo
    (e.g. an Obsidian vault), it suggests a state dir OUTSIDE that repo —
    config.json, data/, and the .belay-secrets store are derived files that
    would churn the notes' git backups — and requires an explicit
    "keep this location? [y/N]" confirm before writing inside any git repo
    other than Yaleb's own. After PATH setup, a TTY also offers to persist
    YALEB_CONFIG in the detected shell rc so every yaleb command finds the
    config without --config (--env auto-yes, --no-env skip). Non-interactive
    runs (no TTY, --json, or --data-dir) never prompt: flags win and the
    suggestions are skipped.

  ${ITALIC}Subcommands:${RESET}
    status                      Per-table counts + latest data date (GET /status)
    topics                      Discoverability digest (GET /topics): every kind
                                and topic with its record count, plus the
                                link/session totals. Run this when you don't
                                know which kinds/topics exist to ask/timeline.
    ask <kind> <topic>          Filter records by kind and topic (GET /ask);
                                quote "*" as the wildcard for either argument.
                                ORDER IS <kind> THEN <topic> (two positionals)
    search <term>               Close-matching content search over
                                text/key/topic/summary: tokens + prefix +
                                synonyms (synonyms.json), field-weighted,
                                deterministic — no model, no network;
                                --kind post-filters the returned rows by kind
    brief [topic]               Context-warmup digest (GET /brief). The route
                                takes no parameters: an optional topic filters
                                the TTY digest only; --json is the full digest
    related <path>              Links and records around a path (GET /related)
    timeline <topic>            Date-ordered history for a topic (GET /timeline)
    build                       Rebuild the index from the vault + surfaces.
    purge                       Delete stale db keys left by removed vault notes
                                (extract-only pass, no ingest; mutates directly,
                                or --dry-run for a report-only pass).
    surface <sub>               Manage config.index_surfaces (explicit mutation):
                                add [dir] [--name <n>] (dir defaults to cwd;
                                dedupes by resolved root), list [--json],
                                remove <name-or-root>. Run \`yaleb surface\`
                                for details.

  ${ITALIC}Build:${RESET}
    \`yaleb build\` extracts the vault in memory and reports the per-table
    counts. WITHOUT --apply, dry-run is pure compute — reports what WOULD be
    extracted; writes nothing (streams are written by --apply): exit 0, no
    belay spawn, zero disk side effects. WITH --apply the three JSONL streams
    are written under the ingest directory — config.ingest_jsonl is
    data/records.jsonl, and data/links.jsonl plus data/sessions.jsonl are
    derived as siblings from its directory — then ingested in batched
    per-table calls (POST /ingest/records, /ingest/links, /ingest/sessions
    with --body-file; upsert-REPLACE by natural key, so re-running converges;
    bodies are chunked client-side at <=1 MiB / <=1024 elements — the run
    door's serveMaxJSONBytes cap — and the streams are the ingest's read-back
    input, so only --apply writes them). Pre-ingest drift "extra" keys (stale
    db rows no longer in the vault) are then purged per table via
    POST /purge/records|links|sessions and reported as "purged N"; field-level
    "changed" rows remain a fatal alarm, and "missing" rows remain non-fatal.
    A V-2 semantic-equality compare re-extracts and field-diffs all three
    tables against the vault; any remaining diff exits nonzero — the derived
    db is a pure function of the vault, so a diff is a bug, never something
    to patch.
    --apply is an ATOMIC SWAP: it builds data/index-build.db (--db-path),
    then on success atomically renames it over data/index.db (the final
    convergence proof runs against the swapped db, so readers always see a
    complete index); on any failure index-build.db is deleted and index.db
    is untouched. On success it writes the UTC ISO build timestamp to
    data/last-build (operational freshness metadata beside the index, never
    in it — index determinism is unaffected).

  ${ITALIC}Purge:${RESET}
    \`yaleb purge\` is for consumers who deleted vault notes and want the
    index current without a full rebuild. It runs an extract-only pass (no
    ingest, no JSONL writes): natural keys present in the db but absent from
    the fresh extraction are sent to POST /purge/records|links|sessions via
    the same --body-file chunking as build --apply, then a V-2 convergence
    compare reports whether the db now matches the vault. Unlike \`build\`,
    \`purge\` mutates directly (deletion is its entire purpose); pass
    --dry-run for the report-only form that prints what WOULD be purged
    without spawning any purge call.

  ${ITALIC}Staleness:${RESET}
    Every query verb compares the max mtime of the scanned vault surfaces
    (findings ledger, projects/**/*.md, journals/agent-sessions/**,
    index_surfaces/**) against data/last-build. If the vault changed since
    the last build, TTY output gets a one-line warning header
    "⚠ index may be stale: vault changed since last build (<build time>) — run yaleb build";
    --json gains \`stale: { stale: true, built_at, vault_changed_after_build: true }\`
    (a top-level field on object responses; \`{ results, stale }\` on list
    responses: ask/search/timeline). Absent when fresh. These warnings are
    operational freshness signaling only — index content is unaffected.

  ${ITALIC}Options:${RESET}
    --config <path>             Path to the yaleb config.json
    --json                      Output the value as JSON (search --json is
                                ranked with a numeric \`score\` per row;
                                ask --json stays in route order)
    --kind <k>                  With search: client-side post-filter on the
                                returned rows' \`kind\` column ("*" = no filter)
    --full                      With ask/search: print each hit's complete row
                                text instead of the TTY snippet
    --fuel <n>                  Forward \`--fuel <n>\` to \`belay run\` for this
                                verb (with --apply, forwarded to every batch
                                ingest/purge and compare call). With --apply,
                                the budget is AUTO-SIZED from the extracted
                                counts: 100000 + 400 × (records + links +
                                sessions), applied to every batched call in the
                                run (one program execution shares one budget).
                                An explicit \`--fuel <n>\` overrides the
                                computed value; the report shows
                                \`fuel: { computed, source }\`. Raise --fuel for
                                query verbs that report E_FUEL-1 (e.g. bulk
                                brief/timeline scans over very large indexes);
                                the brief route is single-pass and fits the
                                default budget.
    --apply                     With build: write the streams + ingest +
                                compare + atomic swap (default is dry-run:
                                pure compute, writes nothing)
    --dry-run                   With purge: report what would be purged
                                without spawning purge calls (default purge
                                mutates directly)
    --name <n>                  With surface add: surface name (defaults to
                                basename of the resolved directory)
    --path                      With init: add yaleb to PATH without prompting
                                (~/.local/bin symlink, rc alias fallback)
    --no-path                   With init: skip PATH setup silently
    --env                       With init: persist YALEB_CONFIG in the shell rc
                                without prompting (confirm-gated by default)
    --no-env                    With init: skip YALEB_CONFIG rc setup silently
    --help                      Show this help

  ${ITALIC}TTY snippets vs --json:${RESET}
    ask/search print a shaped snippet per hit (key + kind/topic/date + the first
    ~200 chars of text + "(use --full)"). --full prints the complete text.
    --json returns full untruncated rows; search --json includes \`score\` and
    is already ranked, ask --json stays in route order.

  ${ITALIC}Search model:${RESET}
    tokens + prefix + synonyms (synonyms.json), field-weighted, deterministic
    — no model, no network. One full records fetch (GET /ask '*' '*'), scored
    client-side: query lowercases, splits on non-alphanumerics, drops tokens
    < 3 chars and a fixed English stopword list (keep the raw phrase as an
    alternative token); key 4 > topic 3 > summary 2 > text 1; prefix match
    0.5x field weight; synonym expansion
    0.75x weight; all-query-tokens-matched x1.5; exact raw phrase in text x2.
    Score 0 rows are dropped; sorted by score desc, date desc, key asc.
    config.synonyms_file (optional, relative to config dir; missing file =
    no expansion) is a committed, auditable map of arc/tag names to corpus
    vocabulary. The backend GET /search route is untouched.

  ${ITALIC}Config resolution:${RESET}
    1. --config <path>
    2. $YALEB_CONFIG
    3. ./config.json (current directory)
    4. Walk up parent directories for config.json (up to 6 levels, git-style;
       first match wins; a found config.json is validated, not skipped)
    5. Error listing every searched location (with the --config / env /
       \`yaleb init <dir>\` remedies). No default path is hardcoded.
    Every path inside the config (program, belay_bin, belay_db_bin, belay_repo,
    db_path, ingest_jsonl, synonyms_file, belay_secrets_key_file,
    index_surfaces[].root) resolves relative to the config file's directory
    (bare binary names resolve on PATH); findings_file resolves relative to
    brain_root when relative (absolute paths work for both).
    Optional index_surfaces entries { name, root } index repo directories
    alongside the vault with
    source_path "<name>/<root-relative path>". Manage them with
    \`yaleb surface add/list/remove\` (read-modify-write of the config;
    add defaults to the current working directory and dedupes by resolved
    root). Config paths are not passed through the vault's validatePath sandbox.

  ${ITALIC}Belay binaries:${RESET}
    Uses config.belay_bin and config.belay_db_bin when present (bare names are
    looked up on PATH; paths relative to the config directory are resolved).
    \`build --apply\` builds the trusted go.json foreign binary from this repo's
    tools/gojson into data/bin/gojson (requires Go on PATH); optional
    config.belay_repo can supply custom belay / belay-db sources.

  ${ITALIC}Secrets (headless):${RESET}
    The ingest route needs the db fields-only seal key, auto-delivered by the
    run door from an unlocked .belay-secrets store. On a headless host the
    passphrase is human-only: provision the store once (\`belay secrets init\`)
    and set config.belay_secrets_key_file to a 0600 passphrase file. A locked or
    missing store surfaces Belay's E_SECRET_MISSING diagnostic verbatim. The CLI
    never reads or guesses the passphrase itself.

  ${ITALIC}Examples:${RESET}
    yaleb init ~/notes
    yaleb status --config ~/notes/config.json
    yaleb topics --config ~/notes/config.json
    yaleb ask '*' '*' --json
    yaleb ask spec design --json
    yaleb search upsert_for --json
    yaleb search upsert_for --kind spec --json
    yaleb search upsert_for --full
    yaleb brief --json
    yaleb related projects/example/README.md
    yaleb timeline example --json
    yaleb build --config ~/notes/config.json
    yaleb build --config ~/notes/config.json --apply
    yaleb purge --config ~/notes/config.json --dry-run
    yaleb purge --config ~/notes/config.json
    yaleb surface add --config ~/notes/config.json
    yaleb surface add ~/notes/docs --name custom --config ~/notes/config.json
    yaleb surface list --config ~/notes/config.json --json
    yaleb surface remove custom --config ~/notes/config.json
  `;

export const SURFACE_HELP = `
  ${BOLD}Yaleb - surface${RESET}

  Manage \`index_surfaces\` in the yaleb config without hand-editing JSON.
  All mutations are explicit subcommands; bare \`yaleb\` stays read-only.

  ${ITALIC}Usage:${RESET}
    yaleb surface add [dir] [--name <n>] [--config <path>] [--json]
    yaleb surface list [--config <path>] [--json]
    yaleb surface remove <name-or-root> [--config <path>] [--json]

  ${ITALIC}Rules:${RESET}
    add         dir defaults to the current working directory; resolved to an
                absolute path and checked for existence + directory-ness.
                Name defaults to basename(dir). A resolved root already in
                index_surfaces reports "already indexed as '<name>'" and exits 0.
                A name taken by a different root is an error (use --name).
                If the root is under brain_root inside personal/, projects/,
                or journals/, warns about possible vault double-indexing and
                proceeds anyway. Prints the \`yaleb build --config ... --apply\`
                hint after a successful add.
    list        Shows name, root, and exists-on-disk (--json returns an array).
    remove      Removes by name or resolved root; rows remain in the db until
                the next fresh-baseline build (delete data/, then build --apply).

  Config path: --config <path> or $YALEB_CONFIG (no hardcoded default).
  Writes preserve every other config key and use stable 2-space JSON formatting.
  ${ITALIC}Help:${RESET}
    yaleb surface --help
    yaleb help surface
  `;

// ---------------------------------------------------------------------------
// Config resolution
// ---------------------------------------------------------------------------

const CONFIG_FILENAME = "config.json";
const CONFIG_MAX_PARENTS = 6;

function fail(useJson, message, exitCode = 1, extra = {}) {
  if (useJson) {
    json({ success: false, error: message, ...extra });
  } else {
    error(message);
  }
  process.exitCode = exitCode;
}

function resolveConfigPath(configDir, value) {
  return path.isAbsolute(value) ? value : path.resolve(configDir, value);
}

// Git-style config discovery: cwd/config.json, then ../config.json,
// ../../config.json, ... up to CONFIG_MAX_PARENTS parent levels (or the
// filesystem root). Returns the first existing regular file plus every
// display-form location checked, for the "no config" diagnostic.
export function discoverConfig(startDir = process.cwd(), maxParents = CONFIG_MAX_PARENTS) {
  const cwd = path.resolve(startDir);
  const searched = [];
  let dir = cwd;
  for (let level = 0; level <= maxParents; level++) {
    const candidate = path.join(dir, CONFIG_FILENAME);
    const relDir = path.relative(cwd, dir).split(path.sep).join("/");
    searched.push(level === 0 ? `./${CONFIG_FILENAME}` : `${relDir}/${CONFIG_FILENAME}`);
    try {
      if (fs.statSync(candidate).isFile()) return { configPath: candidate, searched };
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { configPath: null, searched };
}

// Ladder: --config <path> -> $YALEB_CONFIG -> cwd/parent discovery -> error.
// An explicit or env path (relative to cwd) wins over discovery; a discovered
// config.json is validated like any other (no silent fall-through to parents).
function resolveConfigSource(configArg) {
  for (const candidate of [configArg, process.env[CONFIG_ENV]]) {
    const value = candidate == null ? "" : String(candidate).trim();
    if (value) return { configPath: value };
  }
  const found = discoverConfig();
  if (found.configPath) return { configPath: found.configPath };
  return {
    error:
      `No yaleb config: pass --config <path>, set ${CONFIG_ENV}, or run ` +
      `\`yaleb init <dir>\` to create one (searched: ${found.searched.join(", ")})`,
  };
}

function loadConfig(configArg) {
  const source = resolveConfigSource(configArg);
  if (source.error) return source;
  const absConfig = path.resolve(source.configPath);
  const configDir = path.dirname(absConfig);
  let raw;
  try {
    raw = fs.readFileSync(absConfig, "utf8");
  } catch (err) {
    return { error: `Could not read yaleb config ${absConfig}: ${err.message}` };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { error: `Invalid JSON in yaleb config ${absConfig}: ${err.message}` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: `Yaleb config ${absConfig} must be a JSON object` };
  }

  if (!data.program || typeof data.program !== "string") {
    return { error: `Yaleb config ${absConfig} needs a "program" path` };
  }
  if (
    !Object.prototype.hasOwnProperty.call(data, "belay_bin") ||
    data.belay_bin === null ||
    data.belay_bin === ""
  ) {
    if (!data.belay_repo || typeof data.belay_repo !== "string") {
      return {
        error:
          `Yaleb config ${absConfig} needs "belay_bin" (or "belay_repo" ` +
          `for the \`go run ./cmd/belay\` fallback)`,
      };
    }
  }

  const program = resolveConfigPath(configDir, data.program);
  const belayRepo = data.belay_repo ? resolveConfigPath(configDir, data.belay_repo) : null;

  // A bare name (e.g. "belay") is resolved via PATH; a path with a separator
  // resolves relative to the config file's directory.
  const resolveBinary = (key) => {
    const value = data[key];
    if (value === null || value === undefined || value === "") return null;
    if (typeof value !== "string") {
      return { error: `Yaleb config ${absConfig}: "${key}" must be a string` };
    }
    return value.includes(path.sep) || value.includes("/")
      ? resolveConfigPath(configDir, value)
      : value;
  };

  const belayBin = resolveBinary("belay_bin");
  if (belayBin && belayBin.error) return belayBin;
  const belayDbBin = resolveBinary("belay_db_bin");
  if (belayDbBin && belayDbBin.error) return belayDbBin;
  const gojsonBin = resolveBinary("gojson_bin");
  if (gojsonBin && gojsonBin.error) return gojsonBin;

  // Optional build/query paths, each resolved relative to the config dir.
  const resolvePath = (key) => {
    const value = data[key];
    if (typeof value !== "string" || value.trim() === "") return null;
    return resolveConfigPath(configDir, value);
  };

  // findings_file is vault-relative (extract.js joins it to brain_root), so a
  // relative value resolves against brain_root — NOT the config dir, which init
  // deliberately places outside the notes' git repo. Absolute paths still win.
  const findingsValue = typeof data.findings_file === "string" ? data.findings_file.trim() : "";

  // Optional v1.1 surfaces: [{ name, root }], roots resolved relative to the
  // config file's directory (same rule as every other path in the config).
  let indexSurfaces = [];
  if (data.index_surfaces !== undefined && data.index_surfaces !== null) {
    if (!Array.isArray(data.index_surfaces)) {
      return { error: `Yaleb config ${absConfig}: "index_surfaces" must be an array` };
    }
    indexSurfaces = data.index_surfaces.map((surface, i) => {
      if (
        !surface ||
        typeof surface !== "object" ||
        typeof surface.name !== "string" ||
        surface.name.trim() === "" ||
        typeof surface.root !== "string" ||
        surface.root.trim() === ""
      ) {
        return {
          error: `Yaleb config ${absConfig}: index_surfaces[${i}] needs string "name" and "root"`,
        };
      }
      return { name: surface.name.trim(), root: resolveConfigPath(configDir, surface.root) };
    });
    const bad = indexSurfaces.find((s) => s.error);
    if (bad) return bad;
  }

  const brainRoot = resolvePath("brain_root");

  return {
    configPath: absConfig,
    configDir,
    raw,
    program,
    belayRepo,
    belayBin,
    belayDbBin,
    gojsonBin,
    brainRoot,
    dbPath: resolvePath("db_path"),
    ingestJsonl: resolvePath("ingest_jsonl"),
    synonymsFile: resolvePath("synonyms_file"),
    findingsFile: findingsValue
      ? path.isAbsolute(findingsValue) || !brainRoot
        ? findingsValue
        : path.resolve(brainRoot, findingsValue)
      : null,
    secretsKeyFile: resolvePath("belay_secrets_key_file"),
    indexSurfaces,
  };
}

// ---------------------------------------------------------------------------
// Operational freshness signaling (Guard 1) and build-db swap paths (Guard 2).
//
// mtimes/wall-clock here are OPERATIONAL metadata: they signal whether the
// derived index may be behind the vault. They never enter index content; the
// marker lives beside the db, not in it, and extract() remains deterministic.
// ---------------------------------------------------------------------------

// The build marker sits beside the index in data/ (data/last-build for the
// real config). Derived from the configured db/ingest anchor, never hardcoded.
function buildMarkerPath(cfg) {
  const anchor = cfg.dbPath || cfg.ingestJsonl;
  return anchor ? path.join(path.dirname(anchor), "last-build") : null;
}

// Staging db for `build --apply`: data/index-build.db for data/index.db.
function buildDbPath(cfg) {
  if (!cfg.dbPath) return null;
  const ext = path.extname(cfg.dbPath);
  const stem = path.basename(cfg.dbPath, ext);
  return path.join(path.dirname(cfg.dbPath), `${stem}-build${ext}`);
}

// Write the UTC ISO build timestamp only after a successful atomic swap.
function writeBuildMarker(cfg) {
  const markerPath = buildMarkerPath(cfg);
  if (!markerPath) return null;
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const builtAt = new Date().toISOString();
  fs.writeFileSync(markerPath, `${builtAt}\n`, "utf8");
  return builtAt;
}

function removeBuildDb(buildDbPath) {
  if (!buildDbPath) return;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      fs.rmSync(buildDbPath + suffix, { force: true });
    } catch {
      // best-effort cleanup on a failure path
    }
  }
}

// One stat pass over the exact files the extractor scans, compared against the
// build marker. Returns null when fresh, or the JSON `stale` descriptor when
// the vault changed after the last build (or no valid marker exists).
export async function vaultFreshness(cfg) {
  const markerPath = buildMarkerPath(cfg);
  let builtAt = null;
  let builtMs = null;
  if (markerPath) {
    try {
      const raw = fs.readFileSync(markerPath, "utf8").trim();
      if (raw) {
        builtAt = raw;
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed)) builtMs = parsed;
      }
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  const files = cfg.brainRoot
    ? await scannedVaultFiles({ brain_root: cfg.brainRoot, index_surfaces: cfg.indexSurfaces, findings_file: cfg.findingsFile })
    : [];
  let maxMtimeMs = -Infinity;
  for (const file of files) {
    try {
      const mtimeMs = fs.statSync(file).mtimeMs;
      if (mtimeMs > maxMtimeMs) maxMtimeMs = mtimeMs;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  const changedAfterBuild = builtMs === null ? true : maxMtimeMs > builtMs;
  if (!changedAfterBuild) return null;
  return {
    stale: true,
    built_at: builtAt,
    vault_changed_after_build: true,
  };
}

function printStaleWarning(stale) {
  if (!stale) return;
  console.log(`${YELLOW}⚠${RESET} index may be stale: vault changed since last build (${stale.built_at || "no build marker"}) — run yaleb build`);
}

// --json attaches `stale` only when stale. Object responses gain a top-level
// `stale` field; array responses (ask/search/timeline) gain `{ results, stale }`.
function withStale(value, stale) {
  if (!stale) return value;
  if (Array.isArray(value)) return { results: value, stale };
  if (value && typeof value === "object") return { ...value, stale };
  return { value, stale };
}

// ---------------------------------------------------------------------------
// One-shot belay invocation (argv arrays only, never shell strings)
// ---------------------------------------------------------------------------

// The data/bin cache directory: data/ is the parent of db_path / ingest_jsonl,
// and the built belay / belay-db / gojson binaries live under data/bin/.
function binDir(cfg) {
  const anchor = cfg.dbPath || cfg.ingestJsonl;
  return anchor ? path.join(path.dirname(anchor), "bin") : null;
}

// A bare binary name resolves on PATH; a path with a separator is checked
// directly on disk. Used in preflight checks (execFileSync resolves PATH itself).
export function binaryAvailable(bin) {
  if (!bin) return false;
  if (bin.includes(path.sep) || bin.includes("/")) return fs.existsSync(bin);
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

function belayDbBinPath(cfg) {
  if (cfg.belayDbBin) return cfg.belayDbBin;
  return path.join(binDir(cfg), "belay-db");
}

function belayBinPath(cfg) {
  if (cfg.belayBin) return cfg.belayBin;
  // A prior `yaleb build` cached the belay binary under data/bin/; reuse it.
  const built = binDir(cfg) ? path.join(binDir(cfg), "belay") : null;
  return built && fs.existsSync(built) ? built : null;
}

function runRoute(cfg, route, params = [], fuel = null) {
  const argv = ["run", "--route", route];
  for (const [name, value] of params) {
    argv.push("--param", `${name}=${value}`);
  }
  if (fuel) argv.push("--fuel", String(fuel));

  // Persistent-db wiring: when the config names a db path, map the go.sqlite
  // engine so query verbs read the built index instead of the scratch gym db,
  // and unlock the secrets store (fields-only seal key) when a key file is set.
  if (cfg.dbPath) {
    const dbBin = belayDbBinPath(cfg);
    if (!binaryAvailable(dbBin)) {
      throw new Error(
        `belay-db not found (${dbBin}); install the Belay release binaries ` +
          `from https://belay-lang.dev or set belay_db_bin in the config`
      );
    }
    argv.push("--db-path", cfg.dbPath);
    argv.push("--foreign", `go.sqlite=${dbBin}`);
    if (cfg.secretsKeyFile) argv.push("--secrets-key-file", cfg.secretsKeyFile);
  }

  argv.push(cfg.program);

  // stdio[0] = "ignore": never pump stdin into a child process.
  // maxBuffer: the bulk read-back (e.g. GET /ask '*' over a populated db, a
  // multi-MB response) exceeds execFileSync's default 1MB buffer and would
  // otherwise throw ENOBUFS. 64MB is the egress sibling of the argv E2BIG
  // ingress limit — generous headroom for a full-vault read, still bounded
  // (finding 2026-12-26).
  const options = {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  };
  const belay = belayBinPath(cfg);
  if (belay) {
    return execFileSync(belay, argv, { ...options, cwd: cfg.configDir });
  }
  // Fallback: cwd must be the belay repo so `go run ./cmd/belay` finds its module.
  return execFileSync("go", ["run", "./cmd/belay", ...argv], {
    ...options,
    cwd: cfg.belayRepo,
  });
}

// `belay run --route` prints preamble/print lines followed by the route's final
// value rendered in Belay's canonical display syntax (interp.Render). The value
// is always the last non-empty stdout line.
function lastValueLine(stdout) {
  const lines = String(stdout || "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
  return lines.length > 0 ? lines[lines.length - 1].trim() : "";
}

// Split on `sep` at nesting depth 0, respecting quoted strings.
function splitTopLevel(source, sep = ",") {
  const parts = [];
  let depth = 0;
  let inStr = false;
  let start = 0;

  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
    } else if ("[{(".includes(c)) {
      depth++;
    } else if ("]})".includes(c)) {
      depth--;
    } else if (c === sep && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

// Belay's Quote emits \xNN for arbitrary UTF-8 bytes; rebuild those bytes so
// multi-byte characters survive as UTF-8 rather than Latin-1 codepoints.
function decodeBelayString(raw) {
  const inner = raw.slice(1, -1);
  let out = "";
  let bytes = [];
  const flush = () => {
    if (bytes.length > 0) {
      out += Buffer.from(bytes).toString("utf8");
      bytes = [];
    }
  };
  const short = {
    n: "\n",
    t: "\t",
    r: "\r",
    a: "\x07",
    b: "\b",
    f: "\f",
    v: "\v",
    '"': '"',
    "\\": "\\",
  };

  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== "\\") {
      flush();
      out += c;
      continue;
    }
    const e = inner[++i];
    if (e === "x") {
      const hex = inner.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    flush();
    out += Object.prototype.hasOwnProperty.call(short, e) ? short[e] : "\\" + (e || "");
  }
  flush();
  return out;
}

function parseEntry(chunk) {
  const t = chunk.trim();
  const match = t.match(
    /^("(?:[^"\\]|\\.)*"|[A-Za-z_.][A-Za-z0-9_.]*)\s*:\s*([\s\S]+)$/
  );
  if (!match) return null;
  const key = match[1].startsWith('"')
    ? decodeBelayString(match[1])
    : match[1];
  return [key, parseBelayValue(match[2])];
}

// Convert the subset of Belay's Render syntax emitted by the indexer routes
// into plain JSON values: records/rows -> objects, maps -> objects,
// lists/sets -> arrays, strings decoded, ints/decimals -> numbers.
function parseBelayValue(source) {
  const s = String(source == null ? "" : source).trim();
  if (s === "[:]") return {};
  if (s.startsWith('"') && s.endsWith('"')) return decodeBelayString(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const chunks = splitTopLevel(inner);
    const entries = chunks.map(parseEntry);
    if (entries.every(Boolean)) return Object.fromEntries(entries);
    if (entries.some(Boolean)) return s;
    return chunks.map(parseBelayValue);
  }
  const struct = s.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*)\}$/);
  if (struct) {
    const [, name, body] = struct;
    const inner = body.trim();
    if (!inner) return name === "Set" ? [] : {};
    const chunks = splitTopLevel(inner);
    if (name === "Set") return chunks.map(parseBelayValue);
    const entries = chunks.map(parseEntry);
    if (!entries.every(Boolean)) return s;
    return Object.fromEntries(entries);
  }
  if (/^([A-Za-z_][A-Za-z0-9_.]*)\([\s\S]*\)$/.test(s)) return s;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

// ---------------------------------------------------------------------------
// yaleb build — extract (in memory) -> (--apply: write JSONL + ingest) ->
// V-2 compare.
//
// Dry-run is pure compute — reports what WOULD be extracted; writes nothing
// (streams are written by --apply). The dry-run path returns right after the
// in-memory counts report; writeJsonl is called only from the --apply branch.
// ---------------------------------------------------------------------------

// Identity columns the store stamps from the scope (never from the request),
// plus the JSONL `table` control field that go.json consumes for dispatch and
// never emits as a data field. Ignored in the semantic-equality compare.
const IDENTITY_COLUMNS = new Set(["id", "owner", "org", "school", "created_at"]);
const CONTROL_COLUMNS = new Set(["table"]);

// The three stream paths under the ingest directory. These are the --apply
// ingest's read-back input (ingestTable re-reads them from disk), so a dry-run
// must never write them: a dry-run that overwrote the apply's input would not
// be a dry-run. Reported by the dry-run as the paths --apply WOULD write.
function jsonlPaths(cfg) {
  const dir = path.dirname(cfg.ingestJsonl);
  return {
    records: cfg.ingestJsonl,
    links: path.join(dir, "links.jsonl"),
    sessions: path.join(dir, "sessions.jsonl"),
  };
}

// Serialize + write the three JSONL streams. --apply only: dry-run is pure
// compute — reports what WOULD be extracted; writes nothing (streams are
// written by --apply). The streams are the ingest's actual input (ingestTable
// reads them back from disk); the dry-run's report is computed in memory.
function writeJsonl(cfg, extracted) {
  const paths = jsonlPaths(cfg);
  fs.mkdirSync(path.dirname(cfg.ingestJsonl), { recursive: true });
  fs.writeFileSync(paths.records, serialize(extracted.records), "utf8");
  fs.writeFileSync(paths.links, serialize(extracted.links), "utf8");
  fs.writeFileSync(paths.sessions, serialize(extracted.sessions), "utf8");
  return paths;
}

// Build one binary, unconditionally. An existing data/bin/* binary is NOT a
// cache hit: it may be stale relative to the checked-out source tree that
// produced it (finding 2026-12-26 — the old "only if missing" guard silently
// re-ran stale code). go build is seconds; correctness over caching. Returns
// { path, built }.
function ensureBuilt(binPath, cwd, buildArgs) {
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  execFileSync("go", buildArgs, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { path: binPath, built: true };
}

// Root of the installed Yaleb package (contains backend/records.belay,
// .belay-audit, go.mod, and tools/gojson).
export const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

// Resolve a Belay binary from config, an optional local build repo, or the
// data/bin cache. Bare names resolve on PATH.
function resolveBelayBinary(value, name, cfg, bin) {
  if (value) {
    if (binaryAvailable(value)) return { path: value, built: false };
    throw new Error(
      `${name} not found (${value}); install Belay from https://belay-lang.dev ` +
        `or set ${name === "belay" ? "belay_bin" : "belay_db_bin"} in the config`
    );
  }
  if (cfg.belayRepo) {
    return ensureBuilt(path.join(bin, name), cfg.belayRepo, [
      "build", "-o", path.join(bin, name), `./cmd/${name}`,
    ]);
  }
  const cached = path.join(bin, name);
  if (fs.existsSync(cached)) return { path: cached, built: false };
  throw new Error(
    `${name} not found; install Belay from https://belay-lang.dev and set ` +
      `belay_${name === "belay" ? "bin" : "db_bin"} in the config, or set belay_repo`
  );
}

// Build the trusted go.json foreign once per build run (never per record),
// unconditionally (see ensureBuilt). Source lives in this package's tools/gojson.
function ensureBinaries(cfg) {
  const bin = binDir(cfg);
  if (!binaryAvailable("go")) {
    throw new Error(
      "go is required to build the trusted go.json foreign binary; " +
        "install Go or set gojson_bin in the config to a prebuilt binary"
    );
  }
  const gojsonPath = path.join(bin, "gojson");
  return {
    belay: resolveBelayBinary(cfg.belayBin, "belay", cfg, bin),
    belayDb: resolveBelayBinary(cfg.belayDbBin, "belay-db", cfg, bin),
    gojson: cfg.gojsonBin
      ? { path: cfg.gojsonBin, built: false }
      : ensureBuilt(gojsonPath, PACKAGE_ROOT, [
          "build", "-o", gojsonPath, "./tools/gojson",
        ]),
  };
}

// One-shot `belay run` with the db engine mapped, the trusted go.json foreign
// optionally mapped (ingest only), the file-fed body for `body Schema` routes
// (R14), and the fields-only seal key auto-delivered from the unlocked store
// (or the configured passphrase file on headless hosts). `--body-file <path>`
// reads the whole body from disk, so the body itself is not an argv element
// (the 128 KiB E2BIG ceiling is retired); the run door caps one body call at
// serveMaxJSONBytes = 1 MiB and chunking (below) honours that boundary.
function runBelay(cfg, bins, route, params = [], { gojson = false, fuel = null, bodyFile = null } = {}) {
  const argv = ["run", "--route", route];
  for (const [name, value] of params) {
    argv.push("--param", `${name}=${value}`);
  }
  if (bodyFile !== null) argv.push("--body-file", bodyFile);
  if (gojson) argv.push("--foreign", `go.json=${bins.gojson.path}`);
  argv.push("--foreign", `go.sqlite=${bins.belayDb.path}`);
  argv.push("--db-path", cfg.dbPath);
  if (cfg.secretsKeyFile) argv.push("--secrets-key-file", cfg.secretsKeyFile);
  if (fuel) argv.push("--fuel", String(fuel));
  argv.push(cfg.program);

  return execFileSync(bins.belay.path, argv, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // The V-2 compare's bulk read-back (GET /ask '*') is multi-MB and would
    // exceed execFileSync's default 1MB buffer (ENOBUFS); 64MB headroom is the
    // egress sibling of the 1 MiB body-file ingress cap.
    maxBuffer: 64 * 1024 * 1024,
    cwd: cfg.configDir,
  });
}

// R14 (`belay run --body-file <path>`, belay main @ af584f4): the body rides a
// FILE read whole by the run door, so Linux MAX_ARG_STRLEN (~128 KiB) and the
// argv-era 120 KiB chunking are RETIRED. The new boundary is the run door's
// serveMaxJSONBytes = 1 MiB per body call (413 PayloadTooLarge above it) plus
// the body binder's 1024-element array cap. Each chunk is one all-or-nothing
// keyed upsert / scoped keyed delete; because upsert_for is idempotent REPLACE-
// by-natural-key, chunk boundaries converge. A full-vault ~5.7 MiB records
// stream therefore takes ~6 body-file calls instead of ~50 argv-bound calls.
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BODY_ELEMENTS = 1024;

// Split an array of pre-encoded body elements into JSON body strings of the
// form {"<field>":[...]}, each <= MAX_BODY_BYTES UTF-8 bytes and
// <= MAX_BODY_ELEMENTS entries. Values are already exact JSON texts of one
// element (JSON strings for `records` / `keys`).
function chunkBody(values, field, maxBytes = MAX_BODY_BYTES, maxElements = MAX_BODY_ELEMENTS) {
  const overhead = Buffer.byteLength(JSON.stringify({ [field]: [] }), "utf8");
  const bodies = [];
  let current = [];
  let bytes = overhead;
  const flush = () => {
    if (current.length === 0) return;
    bodies.push(JSON.stringify({ [field]: current }));
    current = [];
    bytes = overhead;
  };
  for (const value of values) {
    const encoded = JSON.stringify(value);
    const addition = Buffer.byteLength(encoded, "utf8") + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && (current.length >= maxElements || bytes + addition > maxBytes)) {
      flush();
    }
    current.push(value);
    bytes += addition;
  }
  flush();
  return bodies;
}

// Send all chunks of one body route via `--body-file <path>`, recording a
// wall-clock per call. Each chunk body is written to a disposable file in a
// private temp dir (cleaned in `finally`) so no body ever rides argv.
// Returns { count, calls, reported } where `reported` is the sum of the
// backend's integer result values (number of rows upserted / keys purged).
function sendBodyChunks(cfg, bins, route, values, field, options = {}) {
  const bodies = chunkBody(values, field);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaleb-body-"));
  let reported = 0;
  try {
    for (let i = 0; i < bodies.length; i++) {
      const body = bodies[i];
      const bodyPath = path.join(tmpDir, `body-${i}.json`);
      fs.writeFileSync(bodyPath, body, "utf8");
      const started = performance.now();
      const stdout = runBelay(cfg, bins, route, [], { ...options, bodyFile: bodyPath });
      const wallMs = performance.now() - started;
      const value = parseBelayValue(lastValueLine(stdout));
      if (typeof value === "number") reported += value;
      if (options.timings) {
        options.timings.push({
          route,
          bodyBytes: Buffer.byteLength(body, "utf8"),
          wallMs,
          reported: typeof value === "number" ? value : 0,
        });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return { count: values.length, calls: bodies.length, reported };
}

// Read one JSONL stream into parsed objects. Missing stream = empty table.
function readJsonlObjects(jsonlPath) {
  let content;
  try {
    content = fs.readFileSync(jsonlPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

// Batched per-table ingest: ONE route call per <=1 MiB body-file chunk through
// POST /ingest/<table> with `--body-file <path>` carrying
// `{"records":[...]}` (the backend's `body IngestBatch`).
// Each JSONL line is parsed into an object, then re-serialized as a JSON
// string element — the body binder requires JSON strings for
// List<Tainted<String>>, and go.json validates each string into the declared
// typed row before the collection-form db.upsert_for. Returns records sent.
function ingestTable(cfg, bins, table, jsonlPath, fuel = null, timings = []) {
  const objects = readJsonlObjects(jsonlPath);
  const records = objects.map((obj) => JSON.stringify(obj));
  return sendBodyChunks(cfg, bins, `POST /ingest/${table}`, records, "records", {
    gojson: true,
    fuel,
    timings,
  }).count;
}

// Tombstone pass: send one table's drift "extra" natural keys (db rows absent
// from the fresh extraction) to POST /purge/<table> as `{"keys":[...]}` via
// the same --body-file chunking. R13's scoped `delete_for_key(hits)` handles
// all three tables symmetrically; already-absent keys are filtered by the
// backend into an idempotent no-op. Returns the number of keys purged.
function purgeKeys(cfg, bins, table, keys, fuel = null, timings = []) {
  const result = sendBodyChunks(cfg, bins, `POST /purge/${table}`, keys, "keys", { fuel, timings });
  return typeof result.reported === "number" && result.reported > 0
    ? result.reported
    : result.count;
}

// V-2 semantic-equality map: natural key -> field values, identity columns and
// the JSONL control field ignored; never a byte comparison.
function toFieldMap(rows) {
  const map = new Map();
  for (const row of rows) {
    const fields = {};
    for (const [k, v] of Object.entries(row)) {
      if (IDENTITY_COLUMNS.has(k) || CONTROL_COLUMNS.has(k)) continue;
      // Nullable fields ride the wire as key omission, so null is not a value
      // to compare — the store drops it and the read-back omits it too.
      if (v === null || v === undefined) continue;
      fields[k] = v;
    }
    map.set(row.key, fields);
  }
  return map;
}

function diffTable(expectedRows, actualRows) {
  const expected = toFieldMap(expectedRows);
  const actual = toFieldMap(actualRows);
  const missing = [];
  const extra = [];
  const changed = [];
  let matched = 0;

  for (const [key, fields] of expected) {
    if (!actual.has(key)) {
      missing.push(key);
      continue;
    }
    const act = actual.get(key);
    const diffs = [];
    for (const k of new Set([...Object.keys(fields), ...Object.keys(act)])) {
      const e = fields[k];
      const a = act[k];
      if (String(e) !== String(a)) {
        diffs.push({ field: k, expected: e, actual: a });
      }
    }
    if (diffs.length === 0) matched++;
    else changed.push({ key, fields: diffs });
  }
  for (const key of actual.keys()) {
    if (!expected.has(key)) extra.push(key);
  }

  return { expected: expected.size, actual: actual.size, matched, missing, extra, changed };
}

// Fetch the db's projection for the compare: all three tables field-read
// (GET /ask '*', GET /links, GET /sessions) plus the per-table counts from
// GET /status. Bulk reads on links/sessions give exact natural-key drift sets
// so tombstones cover every table, not just records.
function fetchActual(cfg, bins, fuel = null) {
  const readList = (route, params = []) => {
    const out = runBelay(cfg, bins, route, params, { fuel });
    const value = parseBelayValue(lastValueLine(out));
    return Array.isArray(value) ? value : [];
  };
  const records = readList("GET /ask", [["kind", "*"], ["topic", "*"]]);
  const links = readList("GET /links");
  const sessions = readList("GET /sessions");

  const statusOut = runBelay(cfg, bins, "GET /status", [], { fuel });
  const statusValue = parseBelayValue(lastValueLine(statusOut));
  const num = (k) => (statusValue && typeof statusValue === "object" ? statusValue[k] ?? 0 : 0);
  return {
    records,
    links,
    sessions,
    counts: { records: num("records"), links: num("links"), sessions: num("sessions") },
  };
}

// The V-2 compare runs one fresh extract against two db snapshots:
//   drift  — fresh vs the db BEFORE this build's ingest: what changed since the
//            last build (matched/missing/extra/changed; the gate's terms).
//   verify — fresh vs the db AFTER ingest: the pure-function check; a non-clean
//            verify means the ingest failed to converge (a bug, never patched).
function buildCompare(fresh, before, after) {
  const records = diffTable(fresh.records, before.records);
  const links = diffTable(fresh.links, before.links);
  const sessions = diffTable(fresh.sessions, before.sessions);

  const verifyRecords = diffTable(fresh.records, after.records);
  const verifyLinks = diffTable(fresh.links, after.links);
  const verifySessions = diffTable(fresh.sessions, after.sessions);

  const allClean = (d) => d.missing.length === 0 && d.extra.length === 0 && d.changed.length === 0;
  const verified = allClean(verifyRecords) && allClean(verifyLinks) && allClean(verifySessions);

  // Pre-ingest drift "extra" (stale db rows absent from the fresh extraction)
  // is ACTIONABLE across all three tables — the CLI sends those keys to
  // POST /purge/records|links|sessions and reports "purged N", rather than
  // failing. Field-level "changed" stays fatal (an alarm), "missing" stays
  // non-fatal (normal build work), and post-purge convergence (`verified`)
  // requires 0 changed / 0 extra / 0 missing across every table.
  const clean = verified &&
    records.changed.length === 0 &&
    links.changed.length === 0 &&
    sessions.changed.length === 0;

  return {
    records,
    links,
    sessions,
    verifyRecords,
    verifyLinks,
    verifySessions,
    verified,
    clean,
  };
}

// Shared batch telemetry and V-2 convergence summary for build --apply and
// standalone purge (same compare/purge machinery).
function batchSummary(timings, ingestTimings, purgeTimings) {
  const sumMs = (arr) => arr.reduce((acc, call) => acc + call.wallMs, 0);
  const ingestWallMs = sumMs(ingestTimings);
  const purgeWallMs = sumMs(purgeTimings);
  return {
    calls: timings.length,
    ingestCalls: ingestTimings.length,
    purgeCalls: purgeTimings.length,
    chunks: {
      records: ingestTimings.filter((c) => c.route === "POST /ingest/records").length,
      links: ingestTimings.filter((c) => c.route === "POST /ingest/links").length,
      sessions: ingestTimings.filter((c) => c.route === "POST /ingest/sessions").length,
      purge: purgeTimings.length,
      purgeRecords: purgeTimings.filter((c) => c.route === "POST /purge/records").length,
      purgeLinks: purgeTimings.filter((c) => c.route === "POST /purge/links").length,
      purgeSessions: purgeTimings.filter((c) => c.route === "POST /purge/sessions").length,
    },
    ingestWallMs,
    purgeWallMs,
    bodyWallMs: ingestWallMs + purgeWallMs,
    callWallMs: timings.map((c) => ({ route: c.route, bodyBytes: c.bodyBytes, wallMs: c.wallMs })),
  };
}

function convergenceSummary(compare) {
  return {
    clean: compare.clean,
    verified: compare.verified,
    changed:
      compare.verifyRecords.changed.length +
      compare.verifyLinks.changed.length +
      compare.verifySessions.changed.length,
    extra:
      compare.verifyRecords.extra.length +
      compare.verifyLinks.extra.length +
      compare.verifySessions.extra.length,
    missing:
      compare.verifyRecords.missing.length +
      compare.verifyLinks.missing.length +
      compare.verifySessions.missing.length,
    linksExtra: compare.verifyLinks.extra.length,
    sessionsExtra: compare.verifySessions.extra.length,
  };
}

function buildTextDryRun(result) {
  header("Yaleb build (dry-run — writes nothing, nothing ingested)");
  item("Records", result.counts.records);
  item("Links", result.counts.links);
  item("Sessions", result.counts.sessions);
  section("Would write (--apply only)");
  printList([
    `records  ${result.jsonl.records}`,
    `links    ${result.jsonl.links}`,
    `sessions ${result.jsonl.sessions}`,
  ]);
  text("  Pass --apply to write these streams, ingest them, and run the V-2 compare.");
}

function buildTextApply(result) {
  header(`Yaleb build (applied${result.compare.clean ? "" : " — DIFF DETECTED"})`);
  const chunks = result.batched.chunks;
  const callWord = (n) => (n === 1 ? "call" : "calls");
  item("Records", `${result.counts.records} (${result.ingested.records} ingested, ${chunks.records} ${callWord(chunks.records)})`);
  item("Links", `${result.counts.links} (${result.ingested.links} ingested, ${chunks.links} ${callWord(chunks.links)})`);
  item("Sessions", `${result.counts.sessions} (${result.ingested.sessions} ingested, ${chunks.sessions} ${callWord(chunks.sessions)})`);
  item("Purged", `${result.purged} ${result.purged === 1 ? "key" : "keys"} (${chunks.purge} ${callWord(chunks.purge)})`);
  const autoFuel = FUEL_BASE + FUEL_PER_RECORD * (result.counts.records + result.counts.links + result.counts.sessions);
  item(
    "Fuel",
    result.fuel.source === "auto"
      ? `${result.fuel.computed} steps (auto: 100000 + 400 × ${result.counts.records + result.counts.links + result.counts.sessions})`
      : `${result.fuel.computed} steps (explicit override; auto would be ${autoFuel})`
  );
  if (result.swapped) item("Atomic swap", `${result.staging_db} → ${result.db} (built at ${result.built_at})`);
  item(
    "Wall-clock",
    `${(result.wallMs / 1000).toFixed(2)} s (${result.batched.calls} batch ${callWord(result.batched.calls)}: ` +
      `ingest ${(result.batched.ingestWallMs / 1000).toFixed(2)} s, purge ${(result.batched.purgeWallMs / 1000).toFixed(2)} s)`
  );
  const c = result.compare;
  section("Semantic-equality compare (V-2)");
  for (const table of ["records", "links", "sessions"]) {
    const d = c[table];
    item(
      table[0].toUpperCase() + table.slice(1),
      `matched ${d.matched}, missing ${d.missing.length}, ` +
        `extra ${d.extra.length}, changed ${d.changed.length}`
    );
  }
  for (const table of ["records", "links", "sessions"]) {
    for (const ch of c[table].changed) {
      console.log(`  ${RED}~${RESET} [${table}] ${ch.key}`);
      for (const f of ch.fields) {
        console.log(`      ${f.field}: ${JSON.stringify(f.expected)} -> ${JSON.stringify(f.actual)}`);
      }
    }
  }
  for (const table of ["records", "links", "sessions"]) {
    for (const key of result.purgedKeys[table]) {
      console.log(`  ${GREEN}+${RESET} [${table}] ${key} (stale — purged)`);
    }
    for (const key of c[table].extra) {
      console.log(`  ${RED}+${RESET} [${table}] ${key} (stale — no longer in the vault)`);
    }
  }
  if (c.clean) {
    console.log(`\n  ${GREEN}\u2713 db matches the vault (0 changed / 0 extra; convergence verified).${RESET}`);
  } else if (!c.verified) {
    console.log(`\n  ${RED}\u2717 ingest did not converge — the db is not a pure function of the vault (a bug, never patch).${RESET}`);
  } else {
    console.log(`\n  ${RED}\u2717 diff — a previously-indexed row changed, or a stale row remains.${RESET}`);
  }
}

// Config validation + in-memory extract + counts + auto-sized fuel, shared by
// the dry-run report and the --apply engine. Returns null after emitting
// diagnostics via fail() on any error.
async function planBuild(configArg, { explicitFuel = null, useJson = false, apply = false } = {}) {
  const cfg = loadConfig(configArg);
  if (cfg.error) {
    fail(useJson, cfg.error);
    return null;
  }

  const missing = [];
  if (!cfg.brainRoot) missing.push("brain_root");
  if (!cfg.ingestJsonl) missing.push("ingest_jsonl");
  if (apply && !cfg.dbPath) missing.push("db_path");
  if (missing.length > 0) {
    fail(useJson, `yaleb build needs config keys: ${missing.join(", ")}`);
    return null;
  }

  // 1. Extract.
  let extracted;
  try {
    extracted = await extract({
      brain_root: cfg.brainRoot,
      index_surfaces: cfg.indexSurfaces,
      findings_file: cfg.findingsFile,
    });
  } catch (err) {
    fail(useJson, `extract failed: ${err.message}`);
    return null;
  }

  // The counts come straight from the in-memory extract; the dry-run
  // writes NOTHING (the JSONL streams are --apply's ingest input, not the
  // report — overwriting them in a dry-run would clobber the apply's input).
  const counts = {
    records: extracted.records.length,
    links: extracted.links.length,
    sessions: extracted.sessions.length,
  };
  return { cfg, extracted, counts, fuel: fuelBudget(counts, explicitFuel) };
}

// The shared `build --apply` engine: batched per-table ingest (<=1 MiB body
// file chunks), tombstone purge, V-2 dual-compare, and atomic swap. Both
// `yaleb build --apply` and `yaleb init`'s optional build step call this exact
// path. `onPhase` prints progress commentary for init; `secretsKeyFile` is an
// optional temporary human-supplied unlock for init that is never written to
// config (see src/commands/init.js).
export async function buildApplyFromConfig(configArg, {
  explicitFuel = null,
  useJson = false,
  secretsKeyFile = null,
  onPhase = null,
} = {}) {
  const fuelArg = parseFuelArg(explicitFuel);
  if (fuelArg.error) {
    fail(useJson, fuelArg.error);
    return { ok: false, error: fuelArg.error };
  }
  const plan = await planBuild(configArg, {
    explicitFuel: fuelArg.value,
    useJson,
    apply: true,
  });
  if (!plan) return { ok: false, error: "build plan failed" };

  const { cfg, extracted, counts, fuel } = plan;
  const phase = (name) => {
    if (onPhase) onPhase(name);
  };
  // An init-supplied unlock rides an in-memory config override so config.json
  // is never mutated; otherwise config.belay_secrets_key_file stays authoritative.
  const unlockCfg = secretsKeyFile ? { ...cfg, secretsKeyFile } : cfg;

  const applyStart = performance.now();
  const timings = [];
  const stagingDb = buildDbPath(cfg);
  // All build-phase belay calls use --db-path <stagingDb>; query verbs and the
  // post-swap convergence proof use cfg.dbPath (the published index).
  const buildCfg = { ...unlockCfg, dbPath: stagingDb };
  const prevBackup = path.join(path.dirname(cfg.dbPath), `.index-prev-${process.pid}.db`);
  let bins;
  let paths;
  let before;
  let ingested;
  let ingestTimings = [];
  let purged = 0;
  let purgedKeys = { records: [], links: [], sessions: [] };
  let purgeTimings = [];
  let compare = null;
  let swapped = false;
  let builtAt = null;

  const failPhase = (phaseName, err) => {
    emitBelayFailure(phaseName, err);
    if (useJson) json({ success: false, phase: phaseName, error: `${phaseName} failed` });
    process.exitCode = 1;
    return { ok: false, counts, phase: phaseName, error: `${phaseName} failed` };
  };

  try {
    // 3. Ensure binaries (build once per run, never per record).
    bins = ensureBinaries(cfg);

    // 4. Prepare the staging db. Seeding it from a byte copy of the current
    // index.db keeps the pre-ingest drift and tombstone compares measuring
    // against what readers currently see, while EVERY write goes to
    // index-build.db — readers see the previous complete index.db throughout.
    removeBuildDb(stagingDb);
    if (fs.existsSync(cfg.dbPath)) fs.copyFileSync(cfg.dbPath, stagingDb);

    // Serialize + write the three JSONL streams (--apply only: ingestTable
    // reads them back from disk), snapshot the staging db BEFORE ingest (the
    // drift baseline), then ingest each table in chunked per-table body calls
    // (POST /ingest/records|links|sessions).
    phase("ingest");
    paths = writeJsonl(cfg, extracted);
    before = fetchActual(buildCfg, bins, fuel.computed);
    const t0 = timings.length;
    ingested = {
      records: ingestTable(buildCfg, bins, "records", paths.records, fuel.computed, timings),
      links: ingestTable(buildCfg, bins, "links", paths.links, fuel.computed, timings),
      sessions: ingestTable(buildCfg, bins, "sessions", paths.sessions, fuel.computed, timings),
    };
    ingestTimings = timings.slice(t0);

    // 5. V-2 semantic-equality compare: one fresh extract against the pre-ingest
    // snapshot (drift) and the post-ingest snapshot. Pre-ingest drift "extra"
    // keys (db rows absent from the fresh extraction) are actionable tombstones
    // on ALL THREE tables: send each table's keys to POST /purge/<table>, then
    // re-read the staging db for the pre-swap convergence verdict.
    phase("purge");
    const fresh = await extract({
      brain_root: cfg.brainRoot,
      index_surfaces: cfg.indexSurfaces,
      findings_file: cfg.findingsFile,
    });
    const afterIngest = fetchActual(buildCfg, bins, fuel.computed);
    const drift = buildCompare(fresh, before, afterIngest);
    purgedKeys = {
      records: drift.records.extra,
      links: drift.links.extra,
      sessions: drift.sessions.extra,
    };
    const tp = timings.length;
    let anyPurged = false;
    for (const table of ["records", "links", "sessions"]) {
      if (purgedKeys[table].length > 0) {
        anyPurged = true;
        purged += purgeKeys(buildCfg, bins, table, purgedKeys[table], fuel.computed, timings);
      }
    }
    purgeTimings = timings.slice(tp);
    phase("verify");
    const after = anyPurged ? fetchActual(buildCfg, bins, fuel.computed) : afterIngest;
    const preCompare = buildCompare(fresh, before, after);

    if (!preCompare.clean) {
      // Refuse the swap: leave index.db untouched, delete index-build.db.
      compare = preCompare;
      error("yaleb build --apply refused the atomic swap — convergence failed");
      if (useJson) json({ success: false, phase: "swap", error: "convergence check failed", compare });
      process.exitCode = 1;
      return { ok: false, counts, phase: "swap", error: "convergence check failed", compare };
    }

    // 6. Atomic swap (POSIX rename on the same filesystem). Readers never see
    // a partial db: index.db is either the complete previous index or the
    // complete new one. Keep a byte copy for rollback if any post-swap check
    // fails, so "on ANY failure ... leave index.db untouched" holds.
    if (fs.existsSync(cfg.dbPath)) fs.copyFileSync(cfg.dbPath, prevBackup);
    try {
      fs.renameSync(stagingDb, cfg.dbPath);
    } catch (err) {
      fs.rmSync(prevBackup, { force: true });
      throw err;
    }
    swapped = true;

    // 7. The authoritative convergence proof runs against the SWAPPED db —
    // what readers will see — which also verifies that the sealed rows decrypt
    // under the new filename (the db key binds rows, not the filename).
    const postSwap = fetchActual(unlockCfg, bins, fuel.computed);
    compare = buildCompare(fresh, before, postSwap);
    if (!compare.clean) {
      if (fs.existsSync(prevBackup)) fs.renameSync(prevBackup, cfg.dbPath);
      swapped = false;
      error("yaleb build --apply rolled back the atomic swap — post-swap convergence failed");
      if (useJson) json({ success: false, phase: "swap", error: "post-swap convergence failed", compare });
      process.exitCode = 1;
      return { ok: false, counts, phase: "swap", error: "post-swap convergence failed", compare };
    }
    fs.rmSync(prevBackup, { force: true });
    builtAt = writeBuildMarker(cfg);
  } catch (err) {
    if (swapped && fs.existsSync(prevBackup)) {
      try {
        fs.renameSync(prevBackup, cfg.dbPath);
        swapped = false;
      } catch {
        // keep the original failure as the diagnostic
      }
    }
    fs.rmSync(prevBackup, { force: true });
    const failPhaseName = !bins
      ? "binaries"
      : !paths
        ? "jsonl"
        : !ingested
          ? "ingest"
          : "compare/purge";
    return failPhase(failPhaseName, err);
  } finally {
    // On ANY failure delete index-build.db; on success the rename consumed it.
    if (!swapped) removeBuildDb(stagingDb);
    fs.rmSync(prevBackup, { force: true });
  }

  const sumMs = (arr) => arr.reduce((acc, call) => acc + call.wallMs, 0);
  const ingestWallMs = sumMs(ingestTimings);
  const purgeWallMs = sumMs(purgeTimings);
  const wallMs = performance.now() - applyStart;
  const batched = batchSummary(timings, ingestTimings, purgeTimings);

  const result = {
    applied: true,
    swapped,
    db: cfg.dbPath,
    staging_db: stagingDb,
    built_at: builtAt,
    marker: buildMarkerPath(cfg),
    counts,
    fuel,
    jsonl: paths,
    ingested,
    purged,
    purgedKeys,
    batched,
    wallMs,
    convergence: convergenceSummary(compare),
    binaries: {
      belay: bins.belay.path,
      belayDb: bins.belayDb.path,
      gojson: bins.gojson.path,
      builtFresh: [bins.belay, bins.belayDb, bins.gojson]
        .filter((b) => b.built)
        .map((b) => b.path),
    },
    compare,
  };

  if (useJson) json(result);
  else buildTextApply(result);

  process.exitCode = compare.clean ? 0 : 1;
  return { ok: compare.clean, counts, ingested, purged, compare, fuel, result };
}

async function runBuild(parsed) {
  const useJson = Boolean(parsed.json);
  const fuelArg = parseFuelArg(parsed.fuel);
  if (fuelArg.error) {
    fail(useJson, fuelArg.error);
    return;
  }

  if (Boolean(parsed.apply)) {
    await buildApplyFromConfig(parsed.config, { explicitFuel: fuelArg.value, useJson });
    return;
  }

  const plan = await planBuild(parsed.config, {
    explicitFuel: fuelArg.value,
    useJson,
    apply: false,
  });
  if (!plan) return;

  const result = {
    applied: false,
    counts: plan.counts,
    jsonl: jsonlPaths(plan.cfg),
    plan: "dry-run: nothing written, nothing ingested (pass --apply to write + ingest + compare)",
  };
  if (useJson) json(result);
  else buildTextDryRun(result);
}

// ---------------------------------------------------------------------------
// yaleb purge — extract-only tombstones for deleted vault notes (Guard 3).
//
// No ingest, no JSONL writes, no build marker: computes db keys absent from a
// fresh extraction and sends them to POST /purge/<table> using the same
// compare/purge machinery as build --apply, then reports post-purge convergence.
// Unlike build, purge mutates directly (deletion is its purpose); --dry-run is
// the report-only form.
// ---------------------------------------------------------------------------

function purgeText(result) {
  header(
    `Yaleb purge (${result.dry_run ? "dry-run — nothing purged" : "applied"}` +
      `${result.convergence.clean ? "" : " — DIFF DETECTED"})`
  );
  for (const table of ["records", "links", "sessions"]) {
    item(
      `${table[0].toUpperCase() + table.slice(1)} purged`,
      `${result.purgedByTable[table]} (${result.purgedKeys[table].length} stale keys)`
    );
  }
  item("Purged", `${result.purged} ${result.purged === 1 ? "key" : "keys"}`);
  item(
    "Fuel",
    result.fuel.source === "auto"
      ? `${result.fuel.computed} steps (auto)`
      : `${result.fuel.computed} steps (explicit override)`
  );
  item(
    "Wall-clock",
    `${(result.wallMs / 1000).toFixed(2)} s (${result.batched.purgeCalls} purge ` +
      `${result.batched.purgeCalls === 1 ? "call" : "calls"})`
  );
  if (result.dry_run) text("  Pass without --dry-run to purge these keys.");
  for (const table of ["records", "links", "sessions"]) {
    for (const key of result.purgedKeys[table]) {
      console.log(
        `  ${result.dry_run ? YELLOW + "?" : GREEN + "+"}${RESET} [${table}] ${key} ` +
          `(${result.dry_run ? "stale — would purge" : "stale — purged"})`
      );
    }
  }
  if (result.convergence.clean) {
    console.log(`\n  ${GREEN}\u2713 db matches the vault (0 changed / 0 extra; convergence verified).${RESET}`);
  } else if (!result.convergence.verified) {
    console.log(`\n  ${RED}\u2717 purge did not converge — run \`yaleb build --config ... --apply\`.${RESET}`);
  } else {
    console.log(`\n  ${RED}\u2717 diff — a previously-indexed row changed; purge only removes stale keys.${RESET}`);
  }
}

async function runPurge(parsed) {
  const useJson = Boolean(parsed.json);
  const dryRun = Boolean(parsed["dry-run"]);
  const fuelArg = parseFuelArg(parsed.fuel);
  if (fuelArg.error) {
    fail(useJson, fuelArg.error);
    return;
  }
  const explicitFuel = fuelArg.value;

  const cfg = loadConfig(parsed.config);
  if (cfg.error) {
    fail(useJson, cfg.error);
    return;
  }

  const missing = [];
  if (!cfg.brainRoot) missing.push("brain_root");
  if (!cfg.dbPath) missing.push("db_path");
  if (!cfg.belayRepo && !(cfg.belayBin && cfg.belayDbBin)) {
    missing.push("belay_bin + belay_db_bin (or belay_repo)");
  }
  if (missing.length > 0) {
    fail(useJson, `yaleb purge needs config keys: ${missing.join(", ")}`);
    return;
  }

  const started = performance.now();
  const purgeTimings = [];
  let bins;
  let fresh;
  let fuel;
  let before;
  let purgedKeys;
  let compare;
  try {
    bins = ensureBinaries(cfg);
    // One fresh extraction; no ingest, no JSONL writes.
    fresh = await extract({
      brain_root: cfg.brainRoot,
      index_surfaces: cfg.indexSurfaces,
      findings_file: cfg.findingsFile,
    });
    fuel = fuelBudget(
      {
        records: fresh.records.length,
        links: fresh.links.length,
        sessions: fresh.sessions.length,
      },
      explicitFuel
    );
    before = fetchActual(cfg, bins, fuel.computed);
    const drift = buildCompare(fresh, before, before);
    purgedKeys = {
      records: drift.records.extra,
      links: drift.links.extra,
      sessions: drift.sessions.extra,
    };
    let after = before;
    if (!dryRun) {
      let anyPurged = false;
      for (const table of ["records", "links", "sessions"]) {
        if (purgedKeys[table].length > 0) {
          anyPurged = true;
          purgeKeys(cfg, bins, table, purgedKeys[table], fuel.computed, purgeTimings);
        }
      }
      if (anyPurged) after = fetchActual(cfg, bins, fuel.computed);
    }
    compare = buildCompare(fresh, before, after);
  } catch (err) {
    emitBelayFailure("purge", err);
    if (useJson) json({ success: false, phase: "purge", error: "purge failed" });
    process.exitCode = 1;
    return;
  }

  // Per-table purged counts come from the backend's reported integer result
  // on each POST /purge/<table> call (recorded by sendBodyChunks).
  const purgedByTable = { records: 0, links: 0, sessions: 0 };
  for (const call of purgeTimings) {
    const table = call.route.slice("POST /purge/".length);
    if (Object.prototype.hasOwnProperty.call(purgedByTable, table)) {
      purgedByTable[table] += typeof call.reported === "number" ? call.reported : 0;
    }
  }
  const purged = Object.values(purgedByTable).reduce((acc, n) => acc + n, 0);

  const result = {
    applied: !dryRun,
    dry_run: dryRun,
    purged,
    purgedByTable,
    ...(dryRun
      ? {
          would_purge:
            purgedKeys.records.length + purgedKeys.links.length + purgedKeys.sessions.length,
        }
      : {}),
    purgedKeys,
    fuel,
    convergence: convergenceSummary(compare),
    batched: batchSummary(purgeTimings, [], purgeTimings),
    compare,
    wallMs: performance.now() - started,
  };

  if (useJson) json(result);
  else purgeText(result);

  process.exitCode = dryRun || compare.clean ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Short human digests
// ---------------------------------------------------------------------------

function describeValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

// ASCII-only case fold, mirroring Belay's `String.lower` (mapASCII).
export { asciiLower };

// Collapse whitespace/newlines and clip to ~max chars for the TTY snippet.
export function snippet(value, max = 200) {
  const s = String(value == null ? "" : value)
    .replace(/\s*\r?\n\s*/g, " ")
    .trim();
  return s.length <= max ? s : `${s.slice(0, max)}\u2026`;
}

// Heuristic field-weight score for one search hit: key (4) > topic (3) >
// summary (2) > text (1). q is already ASCII-lowercased. True relevance
// scoring is a language candidate; this is a CLI-side ordering for humans.
export function scoreRow(row, q) {
  if (!q) return 0;
  let score = 0;
  if (row.key && asciiLower(row.key).includes(q)) score += 4;
  if (row.topic && asciiLower(row.topic).includes(q)) score += 3;
  if (row.summary && asciiLower(row.summary).includes(q)) score += 2;
  if (row.text && asciiLower(row.text).includes(q)) score += 1;
  return score;
}

// Deterministic heuristic rank: field weight desc, then recency (date desc,
// empty dates last), then shorter key, then key codepoint order. Only for the
// TTY display — --json stays in route order.
export function rankRows(rows, q) {
  return rows.slice().sort((a, b) => {
    const sa = scoreRow(a, q);
    const sb = scoreRow(b, q);
    if (sa !== sb) return sb - sa;
    const da = a && typeof a === "object" ? a.date || "" : "";
    const db = b && typeof b === "object" ? b.date || "" : "";
    if (da !== db) return db.localeCompare(da);
    const ka = a && typeof a === "object" ? a.key || "" : "";
    const kb = b && typeof b === "object" ? b.key || "" : "";
    if (ka.length !== kb.length) return ka.length - kb.length;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

// One hit as a list of display lines: the head is `key (kind · topic · date)`;
// then either the full text (--full) or a ~200-char snippet + the "--full" hint.
function hitLines(row, full) {
  const key = row && typeof row === "object" ? row.key || row.source_path || "" : "";
  const meta = [row.kind, row.topic, row.date].filter(Boolean).join(" \u00b7 ");
  const score = row && typeof row.score === "number" ? `  [score ${row.score}]` : "";
  const head = `${meta ? `${key} (${meta})` : String(key)}${score}`;
  if (full) {
    const lines = [head];
    if (row && typeof row === "object" && row.text != null) {
      lines.push(...String(row.text).split("\n"));
    }
    return lines;
  }
  return [head, snippet(row && row.text), "(use --full)"];
}

// Print ranked hits with a bullet on the head line and indented continuations.
function printHits(rows, full) {
  for (const row of rows) {
    if (!row || typeof row !== "object") {
      printList([String(row)]);
      continue;
    }
    const lines = hitLines(row, full);
    console.log(`  ${CYAN}\u2022${RESET} ${lines[0]}`);
    for (const extra of lines.slice(1)) {
      console.log(`      ${extra}`);
    }
  }
}

function digestTopics(value) {
  header("Yaleb topics");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    text(describeValue(value));
    return;
  }
  if (value.error) {
    error(String(value.error));
    return;
  }
  const kinds = value.kinds && typeof value.kinds === "object" ? value.kinds : {};
  const topics = value.topics && typeof value.topics === "object" ? value.topics : {};

  section(`Kinds (${Object.keys(kinds).length})`);
  if (Object.keys(kinds).length === 0) text("  No indexed kinds.");
  else for (const [k, n] of Object.entries(kinds)) item(k, n);

  section(`Topics (${Object.keys(topics).length})`);
  if (Object.keys(topics).length === 0) text("  No indexed topics.");
  else for (const [k, n] of Object.entries(topics)) item(k, n);

  section("Counts");
  item("Links", value.links ?? 0);
  item("Sessions", value.sessions ?? 0);
}

function digestStatus(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    text(describeValue(value));
    return;
  }
  if (value.error) {
    error(String(value.error));
    return;
  }
  header("Yaleb status");
  item("Records", value.records ?? 0);
  item("Links", value.links ?? 0);
  item("Sessions", value.sessions ?? 0);
  item("Latest date", value.latest_date ?? "none");
}

function digestAsk(value, kind, topic, full) {
  header(`Yaleb ask (kind=${kind}, topic=${topic})`);
  if (!Array.isArray(value)) {
    text(describeValue(value));
    return;
  }
  if (value.length === 0) {
    text("  No matching records.");
    return;
  }
  // ask is a filter, not a relevance query: order by recency then key.
  const rows = rankRows(value, "");
  section(`${rows.length} record${rows.length === 1 ? "" : "s"}`);
  printHits(rows, full);
}

function digestSearch(rows, term, kind, full) {
  header(`Yaleb search (term=${JSON.stringify(term)}${kind && kind !== "*" ? `, kind=${kind}` : ""})`);
  if (rows.length === 0) {
    text("  No matching records.");
    return;
  }
  section(`${rows.length} hit${rows.length === 1 ? "" : "s"}`);
  printHits(rows, full);
}

function digestBrief(value, topic) {
  header("Yaleb brief" + (topic && topic !== "*" ? ` (${topic})` : ""));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    text(describeValue(value));
    return;
  }
  const counts = value.counts && typeof value.counts === "object" ? value.counts : {};
  const latest = Array.isArray(value.latest_by_topic) ? value.latest_by_topic : [];
  const filter = topic && topic !== "*" ? topic : null;

  const countEntries = Object.entries(counts).filter(([k]) => !filter || k === filter);
  const latestEntries = latest.filter((line) => {
    const key = String(line).split(":")[0];
    return !filter || key === filter;
  });

  section(`Topic counts (${countEntries.length})`);
  if (countEntries.length === 0) {
    text("  No indexed topics.");
  } else {
    for (const [k, n] of countEntries) item(k, n);
  }

  section(`Latest by topic (${latestEntries.length})`);
  if (latestEntries.length === 0) {
    text("  No topic history.");
  } else {
    printList(latestEntries.map(String));
  }
}

function digestRelated(value, relPath) {
  header(`Yaleb related (${relPath})`);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    text(describeValue(value));
    return;
  }
  const links = Array.isArray(value.links) ? value.links : [];
  const records = Array.isArray(value.records) ? value.records : [];
  section(`Links (${links.length})`);
  if (links.length === 0) text("  None.");
  else printList(links.map(String));
  section(`Records (${records.length})`);
  if (records.length === 0) text("  None.");
  else printList(records.map(String));
}

function digestTimeline(value, topic) {
  header(`Yaleb timeline (${topic})`);
  if (!Array.isArray(value)) {
    text(describeValue(value));
    return;
  }
  section(`${value.length} entr${value.length === 1 ? "y" : "ies"}`);
  if (value.length === 0) text("  No timeline entries.");
  else printList(value.map(String));
}

// ---------------------------------------------------------------------------
// yaleb search — one full records fetch, client-side L1+L2 scoring
// ---------------------------------------------------------------------------

// The backend GET /search route stays untouched; all search intelligence lives
// here. One GET /ask '*' '*' read returns the full records view; loadSynonyms
// reads the committed vocabulary map (missing file = no expansion), then
// searchRows scores, filters score-0 rows, and ranks deterministically.
async function runSearch(cfg, term, parsed, stale = null) {
  const useJson = Boolean(parsed.json);
  let synonyms;
  try {
    synonyms = loadSynonyms(cfg.synonymsFile);
  } catch (err) {
    fail(useJson, err.message, 1, stale ? { stale } : {});
    return;
  }

  let stdout;
  try {
    stdout = runRoute(cfg, "GET /ask", [["kind", "*"], ["topic", "*"]], parsed.fuel || null);
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr) : "";
    if (stderr.trim()) {
      process.stderr.write(stderr.endsWith("\n") ? stderr : stderr + "\n");
    } else {
      process.stderr.write(
        `Error: search failed: ${(err && err.message) || String(err)}\n`
      );
    }
    const status = err && typeof err.status === "number" ? err.status : 1;
    process.exitCode = status === 0 ? 1 : status;
    if (useJson && stale) json({ success: false, error: "search failed", stale });
    return;
  }

  const raw = lastValueLine(stdout);
  let value;
  try {
    value = parseBelayValue(raw);
  } catch {
    value = raw;
  }
  let rows = Array.isArray(value) ? value : [];

  const kindFilter = parsed.kind && parsed.kind !== "*" ? parsed.kind : null;
  if (kindFilter) {
    rows = rows.filter((row) => row && typeof row === "object" && row.kind === kindFilter);
  }

  const ranked = searchRows(rows, term, synonyms);
  if (useJson) {
    json(withStale(ranked, stale));
    return;
  }
  digestSearch(ranked, term, parsed.kind, parsed.full);
}

// ---------------------------------------------------------------------------
// yaleb surface — ergonomic index_surfaces management.
//
// Mutation lives behind an explicit subcommand (bare `yaleb` is read-only).
// Every add/remove is a read-modify-write of the config JSON that preserves all
// other keys and stable 2-space formatting. No belay process is spawned.
// ---------------------------------------------------------------------------

// The vault directories extract.js scans on every build. Adding a surface
// inside one of them under brain_root may double-index those notes (under a
// different `<name>/` source_path prefix), so warn — but proceed on explicit
// user choice.
const VAULT_SCANNED_DIRS = ["personal", "projects", "journals"];

function isInsideDir(root, parent) {
  const rel = path.relative(parent, root);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function underVaultScannedDir(root, brainRoot) {
  if (!brainRoot || !isInsideDir(root, brainRoot)) return false;
  const rel = path.relative(brainRoot, root);
  if (rel === "") return true;
  return VAULT_SCANNED_DIRS.includes(rel.split(path.sep)[0]);
}

function formatConfigArg(cfg) {
  return /\s/.test(cfg.configPath) ? JSON.stringify(cfg.configPath) : cfg.configPath;
}

function buildHint(cfg) {
  return `run \`yaleb build --config ${formatConfigArg(cfg)} --apply\` to index it`;
}

function baselineNote(cfg) {
  return (
    `Rows from this surface remain in the db until the next fresh-baseline build ` +
    `(delete data/, then \`yaleb build --config ${formatConfigArg(cfg)} --apply\`).`
  );
}

// Preserve the config's trailing-newline convention; the key order and every
// other key survive because we mutate the parsed object in place.
function saveConfigData(cfg, data) {
  const eol = cfg.raw.endsWith("\n") ? "\n" : "";
  fs.writeFileSync(cfg.configPath, JSON.stringify(data, null, 2) + eol, "utf8");
}

// extract.js refuses names containing these; validate at the write door so a
// `yaleb surface add` can never produce a config that `yaleb build` rejects.
function validSurfaceName(name) {
  return (
    typeof name === "string" &&
    name.trim() !== "" &&
    !name.includes("#") &&
    !name.includes("/") &&
    !name.includes("..")
  );
}

function configSurfaces(data) {
  return Array.isArray(data.index_surfaces) ? data.index_surfaces : [];
}

function entryRoot(cfg, entry) {
  return path.resolve(cfg.configDir, entry.root);
}

function surfaceEntries(cfg) {
  return cfg.indexSurfaces.map((s) => ({
    name: s.name,
    root: s.root,
    exists: fs.existsSync(s.root),
  }));
}

function runSurface(surfaceArgs, parsed, args) {
  const useJson = Boolean(parsed.json);
  const sub = surfaceArgs[0];
  const rest = surfaceArgs.slice(1);

  if (parsed.help || !sub) {
    console.log(SURFACE_HELP);
    return;
  }
  if (sub !== "add" && sub !== "list" && sub !== "remove") {
    fail(useJson, `Unknown yaleb surface subcommand "${sub}". Run "yaleb surface" for usage.`);
    return;
  }
  if (sub === "add" && args.some((a) => a === "--name" || a.startsWith("--name=")) && !parsed.name) {
    fail(useJson, "--name needs a value (--name <name>)");
    return;
  }

  const cfg = loadConfig(parsed.config);
  if (cfg.error) {
    fail(useJson, cfg.error);
    return;
  }

  if (sub === "list") {
    if (rest.length !== 0) {
      fail(useJson, "Usage: yaleb surface list [--config <path>] [--json]");
      return;
    }
    const entries = surfaceEntries(cfg);
    if (useJson) {
      json(entries);
      return;
    }
    header(`Yaleb surfaces (${entries.length})`);
    if (entries.length === 0) {
      text("  No configured surfaces. Add one with `yaleb surface add [dir]`.");
    } else {
      printList(
        entries.map((e) =>
          `${e.name}  ${e.root}  ${e.exists ? GREEN + "[exists]" + RESET : RED + "[missing]" + RESET}`
        )
      );
    }
    return;
  }

  let data;
  try {
    data = JSON.parse(cfg.raw);
  } catch (err) {
    fail(useJson, `Invalid JSON in yaleb config ${cfg.configPath}: ${err.message}`);
    return;
  }
  const surfaces = configSurfaces(data);

  if (sub === "add") {
    if (rest.length > 1) {
      fail(useJson, "Usage: yaleb surface add [dir] [--name <n>] [--config <path>] [--json]");
      return;
    }
    // dir defaults to the CURRENT working directory (owner's rule), never the
    // config dir or BRAIN_ROOT.
    const root = path.resolve(rest[0] || process.cwd());
    let stat;
    try {
      stat = fs.statSync(root);
    } catch {
      fail(useJson, `Surface directory not found: ${root}`);
      return;
    }
    if (!stat.isDirectory()) {
      fail(useJson, `Surface path is not a directory: ${root}`);
      return;
    }

    const name = parsed.name !== undefined ? String(parsed.name).trim() : path.basename(root);
    if (!validSurfaceName(name)) {
      fail(
        useJson,
        `Invalid surface name ${JSON.stringify(name)}: use a non-empty name without "/", "#", or ".."`
      );
      return;
    }

    // Root dedup first: re-adding the same resolved root under a different
    // --name is still an idempotent no-op, not a name collision.
    const byRoot = surfaces.find((s) => entryRoot(cfg, s) === root);
    if (byRoot) {
      const message = `Surface ${root} already indexed as '${byRoot.name}'`;
      if (useJson) {
        json({ success: true, already_indexed: true, name: byRoot.name, root, message });
      } else {
        text(message);
      }
      return;
    }
    const byName = surfaces.find((s) => s.name === name);
    if (byName) {
      fail(
        useJson,
        `Surface name "${name}" is already taken by root ${entryRoot(cfg, byName)}; ` +
          `pass --name <name> to choose a different name`
      );
      return;
    }

    let doubleIndexWarning;
    if (underVaultScannedDir(root, cfg.brainRoot)) {
      doubleIndexWarning =
        `Surface ${root} is under brain_root (${cfg.brainRoot}) inside a vault-scanned ` +
        `directory (personal/, projects/, journals/); the vault scan may double-index ` +
        `those notes — proceeding anyway`;
      warning(doubleIndexWarning);
    }

    data.index_surfaces = [...surfaces, { name, root }];
    try {
      saveConfigData(cfg, data);
    } catch (err) {
      fail(useJson, `Could not write yaleb config ${cfg.configPath}: ${err.message}`);
      return;
    }
    const hint = buildHint(cfg);
    if (useJson) {
      json({
        success: true,
        already_indexed: false,
        name,
        root,
        ...(doubleIndexWarning ? { warning: doubleIndexWarning } : {}),
        hint,
      });
    } else {
      success(`Added surface '${name}' -> ${root}`);
      text("  " + hint);
    }
    return;
  }

  // remove <name-or-root>
  if (rest.length !== 1) {
    fail(useJson, "Usage: yaleb surface remove <name-or-root> [--config <path>] [--json]");
    return;
  }
  const target = rest[0];
  const candidates = new Set([path.resolve(target), path.resolve(cfg.configDir, target)]);
  const idx = surfaces.findIndex(
    (s) => s.name === target || candidates.has(entryRoot(cfg, s))
  );
  if (idx === -1) {
    fail(useJson, `Surface "${target}" not found in ${cfg.configPath} (by name or root)`);
    return;
  }
  const [removed] = surfaces.splice(idx, 1);
  data.index_surfaces = surfaces;
  try {
    saveConfigData(cfg, data);
  } catch (err) {
    fail(useJson, `Could not write yaleb config ${cfg.configPath}: ${err.message}`);
    return;
  }
  const resolvedRoot = entryRoot(cfg, removed);
  const note = baselineNote(cfg);
  if (useJson) {
    json({ success: true, removed: { name: removed.name, root: resolvedRoot }, note });
  } else {
    success(`Removed surface '${removed.name}' (${resolvedRoot})`);
    text("  " + note);
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

const SUBCOMMANDS = {
  status: { route: "GET /status", args: [] },
  topics: { route: "GET /topics", args: [] },
  ask: { route: "GET /ask", args: ["kind", "topic"] },
  search: { route: null, args: ["term"] }, // client-side over one GET /ask '*' '*' fetch
  brief: { route: "GET /brief", args: ["topic"] },
  related: { route: "GET /related", args: ["path"] },
  timeline: { route: "GET /timeline", args: ["topic"] },
};

export async function yalebCommand(verb, args) {
  const parsed = parseArgs(verb !== undefined ? [verb, ...args] : args, {
    flags: {
      config: { kind: "value" },
      json: { kind: "bool" },
      fuel: { kind: "value" },
      apply: { kind: "bool" },
      "dry-run": { kind: "bool" },
      kind: { kind: "value" },
      full: { kind: "bool" },
      name: { kind: "value" },
      help: { kind: "bool" },
    },
  });
  const useJson = Boolean(parsed.json);
  const sub = parsed._positionals[0];

  // --config with no value must not be silently ignored.
  if (args.some((arg) => arg === "--config" || arg.startsWith("--config=")) && !parsed.config) {
    fail(useJson, "--config needs a path (--config <path>)");
    return;
  }
  if (sub === "search" && args.some((arg) => arg === "--kind" || arg.startsWith("--kind=")) && !parsed.kind) {
    fail(useJson, "Usage: yaleb search <term> [--kind <k>] [--config <path>] [--json]\n  Example: yaleb search upsert_for --kind spec --json");
    return;
  }

  if (sub === "surface" && parsed.help) {
    console.log(SURFACE_HELP);
    return;
  }

  if (parsed.help || !sub) {
    console.log(HELP);
    return;
  }

  if (sub === "build") {
    await runBuild(parsed);
    return;
  }

  if (sub === "purge") {
    await runPurge(parsed);
    return;
  }

  if (sub === "surface") {
    runSurface(parsed._positionals.slice(1), parsed, args);
    return;
  }

  const spec = SUBCOMMANDS[sub];
  if (!spec) {
    fail(useJson, `Unknown yaleb subcommand "${sub}". Run "yaleb help".`);
    return;
  }

  // Positional arguments are whatever parseArgs did not consume as flag values.
  const positional = parsed._positionals.slice(1);
  const required = sub === "brief" ? 0 : spec.args.length;
  if (positional.length < required || positional.length > spec.args.length) {
    const usage = {
      status: "yaleb status [--config <path>] [--json]",
      topics: "yaleb topics [--config <path>] [--json]",
      ask: "yaleb ask <kind> <topic> [--config <path>] [--json] [--full]",
      search: "yaleb search <term> [--kind <k>] [--config <path>] [--json] [--full]",
      brief: "yaleb brief [topic] [--config <path>] [--json]",
      related: "yaleb related <path> [--config <path>] [--json]",
      timeline: "yaleb timeline <topic> [--config <path>] [--json]",
    }[sub];
    // Explicit arg-shape hints: the metric test showed arg-order and wildcard
    // quoting are the two most common yaleb usage mistakes.
    const hint =
      sub === "ask"
        ? "\n  Two positionals in order: <kind> then <topic>; quote '*' as the wildcard.\n  Example: yaleb ask '*' '*' --json\n  Not sure what topics exist? run `yaleb topics`."
        : sub === "search"
          ? "\n  One positional <term> (token + prefix + synonym close match); --kind post-filters the returned rows.\n  Example: yaleb search upsert_for --kind spec --json"
          : "";
    fail(useJson, `Usage: ${usage}${hint}`);
    return;
  }

  const cfg = loadConfig(parsed.config);
  if (cfg.error) {
    fail(useJson, cfg.error);
    return;
  }

  // Operational freshness signaling: one stat pass over the scanned vault
  // surfaces vs data/last-build. Runs before the route call so the warning is
  // shown even if belay itself later fails.
  let stale = null;
  try {
    stale = await vaultFreshness(cfg);
  } catch (err) {
    // Freshness is best-effort operational metadata, never a query refusal.
    process.stderr.write(`Warning: freshness check failed: ${err.message}\n`);
  }
  if (!useJson) printStaleWarning(stale);

  // search is the client-side close-matching path: one full records fetch,
  // then deterministic scoring. Every other verb dispatches one route call.
  if (sub === "search") {
    await runSearch(cfg, positional[0], parsed, stale);
    return;
  }

  // GET /brief takes no route parameters; the optional topic is a TTY filter.
  const params = [];
  if (sub === "ask") {
    params.push(["kind", positional[0]], ["topic", positional[1]]);
  } else if (sub === "search") {
    params.push(["term", positional[0]]);
  } else if (sub === "related") {
    params.push(["from_path", positional[0]]);
  } else if (sub === "timeline") {
    params.push(["topic", positional[0]]);
  }

  let stdout;
  try {
    stdout = runRoute(cfg, spec.route, params, parsed.fuel);
  } catch (err) {
    // Surface belay's stderr JSON diagnostic verbatim (code + hints).
    const stderr = err && err.stderr ? String(err.stderr) : "";
    if (stderr.trim()) {
      process.stderr.write(stderr.endsWith("\n") ? stderr : stderr + "\n");
    } else {
      process.stderr.write(
        `Error: ${sub} failed: ${(err && err.message) || String(err)}\n`
      );
    }
    const status = err && typeof err.status === "number" ? err.status : 1;
    process.exitCode = status === 0 ? 1 : status;
    if (useJson && stale) json({ success: false, error: `${sub} failed`, stale });
    return;
  }

  const raw = lastValueLine(stdout);
  let value;
  try {
    value = parseBelayValue(raw);
  } catch {
    value = raw;
  }

  // --kind is a client-side post-filter over GET /search's returned rows.
  const kindFilter = sub === "search" && parsed.kind && parsed.kind !== "*" ? parsed.kind : null;
  if (kindFilter && Array.isArray(value)) {
    value = value.filter((row) => row && typeof row === "object" && row.kind === kindFilter);
  }

  if (useJson) {
    json(withStale(value, stale));
    return;
  }

  if (sub === "status") digestStatus(value);
  else if (sub === "topics") digestTopics(value);
  else if (sub === "ask") digestAsk(value, positional[0], positional[1], parsed.full);
  else if (sub === "brief") digestBrief(value, positional[0]);
  else if (sub === "related") digestRelated(value, positional[0]);
  else if (sub === "timeline") digestTimeline(value, positional[0]);
}

yalebCommand.help = () => console.log(HELP);
