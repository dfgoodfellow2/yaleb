// Pure, deterministic vault -> normalized JSONL extraction for `yaleb build`
// (docs/design-v1.md §1-§2). Takes a config object as its only input;
// no absolute paths, clock, filesystem mtimes, locale-dependent collation, or
// randomness enter the output. Same vault bytes -> same JSONL bytes, always.
//
// Surfaces (all relative to config.brain_root unless configured otherwise):
//   1. personal/systems/findings.md (config.findings_file) — "- YYYY-MM-DD: text"
//      bullets. The enclosing "## " heading maps "Spec Preferences" -> "spec",
//      "Operational Findings" -> "operational", anything else -> slugified heading.
//      date = the entry's date; text = the bullet minus the "- YYYY-MM-DD: " prefix.
//      Anchors are numbered PER SECTION: "<section-slug>-entry-<n>", where n is
//      the 1-based index of the entry within that "## " section in file order
//      (e.g. "operational-entry-31", "spec-entry-12").
//   2. projects/**/*.md — per-heading records (owner ruling, 2026-12-26):
//      - Notes WITH H1/H2 headings: one record per H1/H2 section. `text` is the
//        heading-path line + body ("## H1 › H2\n\n<body>"; a lone H1 renders
//        just the H1). `anchor` is the heading slug (lowercase, non-alphanumeric
//        runs → '-', collision-suffixed -2, -3... within the note).
//      - Notes WITHOUT any H1/H2: one whole-note record, anchor = "note".
//      - Oversized section (serialized record above 96KB — a safety margin under
//        Linux MAX_ARG_STRLEN = 128KB for `yaleb build --apply` argv): descend
//        into H3 subsections; if still oversized (or no H3), split by line
//        ranges with anchor suffixes #part-1, #part-2, ... (fixed max lines per
//        part, plus a byte-ceiling guard so no line ever exceeds 96KB).
//      - Frontmatter (type/status/created/topic/author) inherits to every
//        section record of that note; `status` has no column in the v1 records
//        schema, so only type→kind, created→date, topic, author are emitted.
//        topic = frontmatter topic, else first path segment under projects/
//        (or the basename without .md for a flat projects/*.md note).
//        Wikilinks remain per-note in the links surface, never per-section.
//   3. journals/agent-sessions/**/* — one session record per file, walked
//      recursively (the real vault nests session notes under architecture/).
//   4. config.index_surfaces (v1.1) — optional list of { name, root } entries
//      (additional Markdown directories), walked in config order with the
//      exact project-note code path (per-heading, headingless whole-note,
//      oversized H3/line-range fallbacks). Records get
//      source_path = "<surface-name>/" + root-relative POSIX path, topic =
//      surface name (frontmatter topic overrides), and frontmatter
//      author/created/type honored. Wikilinks in surface notes land in the
//      links rows with from_path in the same "<surface-name>/..." form.
//   5. [[target]] wikilinks in every scanned note, resolved against the vault's
//      markdown paths via lib/parser.js's shared resolver (code and frontmatter
//      are masked out, matching CLI conventions).
//
// Author-field rule (EXPLICIT):
//   Findings entries are written as "- YYYY-MM-DD: <text>" and carry no per-entry
//   author. Author names mentioned in the prose are topics of the finding, NOT
//   its signer, so we never infer an author from entry text. Instead:
//     - findings records: frontmatter `author` of the findings ledger;
//     - project-note records: frontmatter `author` of that note;
//     - missing author -> "" (never an env var, never "ai", never a clock).
//   Sessions use the `agent` field instead; it is derived from frontmatter
//   `agent` / an explicit **Agent:** line, else a known agent-role token in the
//   filename then content (fixed role order), else "".
//
// Keys (canonical composite strings, segments joined with '#' in FIXED order):
//   records:  source_path#anchor#kind     (findings: "<section-slug>-entry-<n>",
//                                          n 1-based within that "## " section;
//                                          projects: heading slug, "note", or
//                                          "<heading-slug>#part-N")
//   links:    from_path#to_path#rel
//   sessions: source_path#session-id      (session-id: filename without extension)
// Paths are vault-relative POSIX paths, so keys do not depend on where the vault
// is mounted. All output arrays are sorted by key using codepoint order.
// serialize(rows) emits one JSON object per line with fields in a FIXED,
// alphabetically sorted key order; null/undefined values (notably summary) are
// omitted so nullable wire fields ride as key omission per design §2.
//
// Anchor stability rule (owner ruling, M2.2): findings-ledger numbering never
// crosses a "## " section boundary, and project-note / session anchors derive
// from heading slugs / filenames, not from file position. Because the ledger is
// append-only, appending entries to the end of any section extends ONLY that
// section's own sequence (+1, +2, ...); every earlier anchor in that section
// AND in every other section remains byte-identical. No mtimes, clocks, or
// global counters enter the output, so a non-fresh index build does not churn
// unaffected rows. Re-keying is a one-time cost of adopting per-section anchors;
// prose citing old global "entry-N" keys becomes stale.

import fs from "node:fs/promises";
import path from "node:path";

import { parseFrontmatterFields } from "./frontmatter.js";
import { slugify } from "./sections.js";
import { extractLinks, normalizeLinkTarget, buildLinkResolver } from "./parser.js";

const DEFAULT_FINDINGS_REL = "personal/systems/findings.md";
const PROJECTS_REL = "projects";
const SESSIONS_REL = "journals/agent-sessions";

const DATED_ENTRY_RE = /^-\s+(\d{4}-\d{2}-\d{2}):\s*(.*)$/;
const H2_RE = /^##\s+(?:(\d+)\.\s*)?(.+?)\s*$/;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;

// Project-note heading detection (level 1/2 grain, H3 only for oversized
// descent). Fenced code is masked so "# comment" in a code block never splits
// a section.
const H12_HEADING_RE = /^#{1,2}[ \t]+/;
const H1_LINE_RE = /^#[ \t]+(.+?)\s*$/;
const H2_LINE_RE = /^##[ \t]+(.+?)\s*$/;
const H3_HEADING_RE = /^###[ \t]+/;
const H3_LINE_RE = /^###[ \t]+(.+?)\s*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const HEADING_PATH_SEP = " › ";

// 96KB ceiling on a serialized record line; 128KB is Linux MAX_ARG_STRLEN.
const MAX_RECORD_BYTES = 96 * 1024;
const MAX_PART_LINES = 100; // deterministic fixed line count per fallback part
const MAX_LONG_LINE_SLICE = 8000; // chars, only if one line alone exceeds the cap

// Fixed role order for agent detection (content order is ignored on purpose).
const KNOWN_AGENTS = Object.freeze([
  "architect",
  "builder",
  "reviewer",
  "librarian",
  "assistant",
]);

// Fixed, sorted-key field order per table. Alphabetical order satisfies both
// "fields in a FIXED order" and "sorted-key style" simultaneously.
const FIELD_ORDER = Object.freeze({
  records: ["author", "date", "key", "kind", "source_path", "summary", "table", "text", "topic"],
  links: ["from_path", "key", "rel", "table", "to_path"],
  sessions: ["agent", "date", "key", "source_path", "summary", "table"],
});

function clean(value) {
  return value == null ? "" : String(value).trim();
}

function compareKeys(a, b) {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function relPosix(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join("/");
}

async function readIfExists(absPath) {
  try {
    return await fs.readFile(absPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "EISDIR") return null;
    throw err;
  }
}

// Sorted depth-first walk; dot-directories and node_modules are skipped,
// matching lib/vault.js's VAULT_SKIP_DIRS convention.
async function walkFiles(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
    throw err;
  }

  const files = [];
  const dirs = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) dirs.push(full);
    else if (entry.isFile()) files.push(full);
  }

  for (const sub of dirs.sort()) {
    files.push(...await walkFiles(sub));
  }
  return files.sort();
}

function isMarkdown(absPath) {
  return path.extname(absPath).toLowerCase() === ".md";
}

function headingKind(title) {
  if (title === "Spec Preferences") return "spec";
  if (title === "Operational Findings") return "operational";
  return slugify(title);
}

// The findings ledger is a configurable vault-relative path (or absolute path);
// default is generic so no particular note name is hardcoded.
function findingsRel(config) {
  const value = config && config.findings_file;
  if (typeof value === "string" && value.trim() !== "") {
    return path.isAbsolute(value) ? value : value.trim().split(path.sep).join("/");
  }
  return DEFAULT_FINDINGS_REL;
}

async function extractFindings(root, rel, state) {
  const absPath = path.isAbsolute(rel) ? rel : path.join(root, rel);
  const raw = await readIfExists(absPath);
  if (raw === null) return [];
  state.notes.push({ rel, content: raw });

  const fm = parseFrontmatterFields(raw);
  const topic = clean(fm.fields.topic) || "agent-findings";
  const author = clean(fm.fields.author);
  const records = [];
  const sectionUse = new Map(); // slug -> number of sections that claimed it
  let kind = "";
  let sectionSlug = "section";
  let entryNo = 0;

  for (const line of fm.body.split(/\r?\n/)) {
    const h2 = H2_RE.exec(line);
    if (h2 && line.startsWith("## ")) {
      kind = headingKind(clean(h2[2])) || "section";
      const seen = sectionUse.get(kind) || 0;
      sectionUse.set(kind, seen + 1);
      // Deterministic -2, -3, ... suffix if two headings share a slug.
      sectionSlug = seen === 0 ? kind : `${kind}-${seen + 1}`;
      entryNo = 0;
      continue;
    }

    const entry = DATED_ENTRY_RE.exec(line);
    if (!entry) continue;

    entryNo++;
    const anchor = `${sectionSlug}-entry-${entryNo}`;
    records.push({
      table: "records",
      key: `${rel}#${anchor}#${kind}`,
      kind,
      topic,
      date: entry[1],
      author,
      text: entry[2].trim(),
      source_path: rel,
      summary: null,
    });
  }

  return records;
}

function trimLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start++;
  while (end > start && lines[end - 1].trim() === "") end--;
  return lines.slice(start, end);
}

// Track fenced code blocks (backtick or tilde) across lines. Returns the
// active fence after this line, or null when outside a fence.
function nextFence(line, fence) {
  const match = FENCE_RE.exec(line);
  if (!match) return fence;
  const mark = match[1];
  if (!fence) return { char: mark[0], len: mark.length };
  if (mark[0] === fence.char && mark.length >= fence.len) return null;
  return fence;
}

// Line numbers of real headings outside fenced code blocks.
function headingIndices(lines, re) {
  const indices = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    fence = nextFence(lines[i], fence);
    if (fence === null && re.test(lines[i])) indices.push(i);
  }
  return indices;
}

// Split a note body into H1/H2 sections, carrying the current H1 into H2's
// heading path ("H1 › H2"). Each section's heading line includes its level.
function parseTopSections(lines) {
  const indices = headingIndices(lines, H12_HEADING_RE);
  const sections = [];
  let h1Title = "";

  for (let i = 0; i < indices.length; i++) {
    const line = lines[indices[i]];
    const h1 = H1_LINE_RE.exec(line);
    const level = h1 ? 1 : 2;
    const title = (h1 || H2_LINE_RE.exec(line))[1].trim();
    if (level === 1) h1Title = title;
    const path = level === 1 ? [title] : h1Title ? [h1Title, title] : [title];
    const end = i + 1 < indices.length ? indices[i + 1] : lines.length;

    sections.push({
      title,
      path,
      headingLine: `${"#".repeat(level)} ${path.join(HEADING_PATH_SEP)}`,
      bodyLines: trimLines(lines.slice(indices[i] + 1, end)),
    });
  }
  return sections;
}

// Split an oversized section's body into H3 subsections under the parent path,
// plus any preamble lines before the first H3.
function parseH3Subsections(lines, parentPath) {
  const indices = headingIndices(lines, H3_HEADING_RE);
  const preamble = indices.length > 0 ? trimLines(lines.slice(0, indices[0])) : [];
  const subs = [];

  for (let i = 0; i < indices.length; i++) {
    const title = H3_LINE_RE.exec(lines[indices[i]])[1].trim();
    const path = [...parentPath, title];
    const end = i + 1 < indices.length ? indices[i + 1] : lines.length;
    subs.push({
      title,
      path,
      headingLine: `### ${path.join(HEADING_PATH_SEP)}`,
      bodyLines: trimLines(lines.slice(indices[i] + 1, end)),
    });
  }
  return { preamble, subs };
}

function sectionText(headingLine, bodyLines) {
  return bodyLines.length > 0 ? `${headingLine}\n\n${bodyLines.join("\n")}` : headingLine;
}

// Frontmatter metadata bundled once per note and inherited by every record
// extracted from it (including H3 / line-range fallback parts).
function makeProjectRecord(rel, meta, anchor, text) {
  return {
    table: "records",
    key: `${rel}#${anchor}#${meta.kind}`,
    kind: meta.kind,
    topic: meta.topic,
    date: meta.date,
    author: meta.author,
    text,
    source_path: rel,
    summary: null,
  };
}

function fitsLimit(record) {
  return Buffer.byteLength(serialize([record]), "utf8") <= MAX_RECORD_BYTES;
}

// Deterministic slug with collision suffixes (-2, -3, ...) within a note.
function uniqueAnchor(title, used) {
  const base = slugify(title) || "section";
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  const anchor = `${base}-${n}`;
  used.add(anchor);
  return anchor;
}

function emitLineParts(ctx, headingLine, bodyLines, baseAnchor) {
  const { rel, meta, records } = ctx;
  const partFits = (lines) =>
    fitsLimit(
      makeProjectRecord(rel, meta, `${baseAnchor}#part-1`, sectionText(headingLine, lines))
    );

  const chunks = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
    }
  };

  for (const line of bodyLines) {
    if (current.length > 0 && (current.length >= MAX_PART_LINES || !partFits([...current, line]))) {
      flush();
    }
    if (partFits([line])) {
      current.push(line);
    } else {
      flush();
      // A single line too large on its own is sliced deterministically.
      for (let i = 0; i < line.length; i += MAX_LONG_LINE_SLICE) {
        chunks.push([line.slice(i, i + MAX_LONG_LINE_SLICE)]);
      }
    }
  }
  flush();
  if (chunks.length === 0) chunks.push([]);

  chunks.forEach((chunk, index) => {
    const record = makeProjectRecord(
      rel,
      meta,
      `${baseAnchor}#part-${index + 1}`,
      sectionText(headingLine, chunk)
    );
    if (!fitsLimit(record)) {
      throw new Error(`extract: ${record.key} exceeds the ${MAX_RECORD_BYTES}-byte record limit`);
    }
    records.push(record);
  });
}

// Emit one section, descending into H3s and then line-range parts only when
// the serialized record exceeds MAX_RECORD_BYTES.
function emitSection(ctx, section, { descend = true } = {}) {
  const { rel, meta, used, records } = ctx;
  const anchor = uniqueAnchor(section.title, used);
  const full = makeProjectRecord(rel, meta, anchor, sectionText(section.headingLine, section.bodyLines));
  if (fitsLimit(full)) {
    records.push(full);
    return;
  }

  if (descend) {
    const { preamble, subs } = parseH3Subsections(section.bodyLines, section.path);
    if (subs.length > 0) {
      if (preamble.length > 0) {
        const preambleRecord = makeProjectRecord(
          rel,
          meta,
          anchor,
          sectionText(section.headingLine, preamble)
        );
        if (fitsLimit(preambleRecord)) records.push(preambleRecord);
        else emitLineParts(ctx, section.headingLine, preamble, anchor);
      } else {
        used.add(anchor); // reserve the parent slug even when no parent record is emitted
      }
      for (const sub of subs) emitSection(ctx, sub, { descend: false });
      return;
    }
  }

  emitLineParts(ctx, section.headingLine, section.bodyLines, anchor);
}

// One shared note-extraction code path for project notes and index surfaces.
// `relFor` produces the canonical source_path; `defaultTopicFor` produces the
// fallback topic when frontmatter has none.
async function extractNotes(absRoot, relFor, defaultTopicFor, state) {
  const files = (await walkFiles(absRoot)).filter(isMarkdown);
  const records = [];

  for (const absPath of files) {
    const rel = relFor(absPath);
    const raw = await fs.readFile(absPath, "utf8");
    state.notes.push({ rel, content: raw });

    const fm = parseFrontmatterFields(raw);
    const meta = {
      kind: clean(fm.fields.type) || "note",
      topic: clean(fm.fields.topic) || defaultTopicFor(rel),
      date: clean(fm.fields.created),
      author: clean(fm.fields.author),
      status: clean(fm.fields.status),
    };

    const sections = parseTopSections(fm.body.split(/\r?\n/));
    if (sections.length === 0) {
      records.push(makeProjectRecord(rel, meta, "note", fm.body.trim()));
      continue;
    }

    const ctx = { rel, meta, used: new Set(), records };
    for (const section of sections) emitSection(ctx, section);
  }

  return records;
}

async function extractProjectNotes(root, state) {
  return extractNotes(
    path.join(root, PROJECTS_REL),
    (absPath) => relPosix(root, absPath),
    (rel) => {
      const segments = rel.split("/").slice(1);
      return segments.length > 1 ? segments[0] : path.basename(segments[0] || "", ".md");
    },
    state
  );
}

// v1.1 index_surfaces: specific directories indexed alongside the vault, in
// config order. The surface name prefixes every source_path (and therefore
// every record/link key), so surface rows can never collide with vault rows.
async function extractSurfaces(config, state) {
  const surfaces = config.index_surfaces;
  if (surfaces === undefined || surfaces === null) return [];
  if (!Array.isArray(surfaces)) {
    throw new Error("extract(config): index_surfaces must be an array");
  }

  const records = [];
  const names = new Set();
  for (const surface of surfaces) {
    if (!surface || typeof surface !== "object") {
      throw new Error("extract(config): each index_surfaces entry must be an object");
    }
    const name = clean(surface.name);
    const root = clean(surface.root);
    if (!name || !root) {
      throw new Error("extract(config): each index_surfaces entry needs name and root");
    }
    if (name.includes("#") || name.includes("/") || name.includes("..")) {
      throw new Error(`extract(config): invalid index_surfaces name ${JSON.stringify(name)}`);
    }
    if (names.has(name)) {
      throw new Error(`extract(config): duplicate index_surfaces name ${JSON.stringify(name)}`);
    }
    names.add(name);

    const absRoot = path.resolve(root);
    records.push(
      ...await extractNotes(
        absRoot,
        (absPath) => `${name}/${relPosix(absRoot, absPath)}`,
        () => name,
        state
      )
    );
  }
  return records;
}

// Date precedence is content-only: frontmatter -> bold Date/Time or Date line ->
// H1 title -> early body -> filename -> "". No stat/mtime is ever consulted.
function sessionDate(rel, fields, body) {
  for (const value of [fields.created, fields.date]) {
    const match = DATE_RE.exec(clean(value));
    if (match) return match[1];
  }

  const labels = /\*\*(?:date\/time|date|created)\*\*\s*:\s*(\d{4}-\d{2}-\d{2})/im.exec(body);
  if (labels) return labels[1];

  const h1 = /^#\s+(.+)$/m.exec(body);
  if (h1) {
    const inTitle = DATE_RE.exec(h1[1]);
    if (inTitle) return inTitle[1];
  }

  const early = DATE_RE.exec(body.split(/\r?\n/).slice(0, 50).join("\n"));
  if (early) return early[1];

  const inName = DATE_RE.exec(path.basename(rel));
  return inName ? inName[1] : "";
}

function sessionAgent(rel, fields, body) {
  const explicit = clean(fields.agent);
  if (explicit) return explicit;

  const line = /^\*\*Agent\*\*\s*:\s*(.+)$/im.exec(body);
  if (line) return clean(line[1]).replace(/^["']|["']$/g, "");

  // Collapse whitespace and hyphens so "System Architect" and "system-architect"
  // resolve to the same canonical role token.
  const haystacks = [path.basename(rel), body].map((text) =>
    text.toLowerCase().replace(/[\s-]+/g, "-")
  );
  for (const role of KNOWN_AGENTS) {
    const re = new RegExp(`(?<![a-z0-9])${role}(?![a-z0-9])`);
    if (haystacks.some((text) => re.test(text))) return role;
  }
  return "";
}

function sessionSummary(body) {
  const h1 = /^#\s+(.+)$/m.exec(body);
  if (h1) return clean(h1[1]);
  const firstLine = body.split(/\r?\n/).find((line) => clean(line) !== "");
  return firstLine ? clean(firstLine) : "";
}

async function extractSessions(root, state) {
  const files = await walkFiles(path.join(root, SESSIONS_REL));
  const sessions = [];

  for (const absPath of files) {
    const rel = relPosix(root, absPath);
    const raw = await fs.readFile(absPath, "utf8");
    state.notes.push({ rel, content: raw });

    const fm = parseFrontmatterFields(raw);
    const sessionId = path.basename(rel, path.extname(rel));
    sessions.push({
      table: "sessions",
      key: `${rel}#${sessionId}`,
      agent: sessionAgent(rel, fm.fields, fm.body),
      date: sessionDate(rel, fm.fields, fm.body),
      summary: sessionSummary(fm.body),
      source_path: rel,
    });
  }

  return sessions;
}

function ensureMd(target) {
  return /\.md$/i.test(target) ? target : `${target}.md`;
}

// Unresolved targets keep their original case so a future note named
// "Shared Reference.md" matches their literal spelling.
function fallbackTarget(rawTarget) {
  const value = String(rawTarget == null ? "" : rawTarget)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  return value ? ensureMd(value) : "";
}

async function collectLinks(root, state) {
  const allMarkdown = (await walkFiles(root))
    .filter(isMarkdown)
    .map((absPath) => relPosix(root, absPath));
  const resolve = buildLinkResolver(allMarkdown);
  const links = new Map();

  // state.notes is gathered in sorted surface order; dedupe by canonical key.
  for (const note of state.notes) {
    if (!isMarkdown(note.rel)) continue;
    for (const rawTarget of extractLinks(note.content)) {
      const normalized = normalizeLinkTarget(rawTarget);
      if (!normalized) continue;
      const toPath = resolve(normalized) || fallbackTarget(rawTarget) || ensureMd(normalized);
      const rel = "wikilink";
      const key = `${note.rel}#${toPath}#${rel}`;
      if (!links.has(key)) {
        links.set(key, {
          table: "links",
          key,
          from_path: note.rel,
          to_path: toPath,
          rel,
        });
      }
    }
  }

  return Array.from(links.values());
}

/**
 * List the exact files the extractor scans, without reading or parsing any of
 * them. Operational freshness signaling (data/last-build vs vault mtimes) uses
 * this single walker so the staleness check covers the same surfaces as a
 * build: the findings ledger, projects/**\/*.md, journals/agent-sessions/**,
 * and every configured index_surfaces root. No mtime or clock enters index
 * content — this is purely an operational metadata check.
 *
 * @param {{ brain_root: string, index_surfaces?: Array<{name: string, root: string}> }} config
 * @returns {Promise<string[]>} absolute file paths
 */
export async function scannedVaultFiles(config) {
  const brainRoot = config && config.brain_root;
  if (typeof brainRoot !== "string" || brainRoot.trim() === "") {
    throw new Error("scannedVaultFiles(config) requires config.brain_root");
  }
  const root = path.resolve(brainRoot);
  const files = [];

  const rel = findingsRel(config);
  const ledger = path.isAbsolute(rel) ? rel : path.join(root, rel);
  try {
    const st = await fs.stat(ledger);
    if (st.isFile()) files.push(ledger);
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
  }

  files.push(...(await walkFiles(path.join(root, PROJECTS_REL))).filter(isMarkdown));
  files.push(...await walkFiles(path.join(root, SESSIONS_REL)));

  const surfaces = config.index_surfaces;
  if (Array.isArray(surfaces)) {
    for (const surface of surfaces) {
      if (!surface || typeof surface.root !== "string" || surface.root.trim() === "") continue;
      files.push(...await walkFiles(path.resolve(surface.root)));
    }
  }
  return files;
}

/**
 * Extract normalized records, links, and sessions from a vault plus any
 * configured index_surfaces.
 *
 * @param {{ brain_root: string, index_surfaces?: Array<{name: string, root: string}> }} config
 * @returns {Promise<{ records: object[], links: object[], sessions: object[] }>}
 */
export async function extract(config) {
  const brainRoot = config && config.brain_root;
  if (typeof brainRoot !== "string" || brainRoot.trim() === "") {
    throw new Error("extract(config) requires config.brain_root");
  }
  const root = path.resolve(brainRoot);
  const state = { notes: [] };

  // Sequential so state.notes is assembled in a fixed, sorted order:
  // findings, projects, sessions, then surfaces in config order (files sorted).
  const findings = await extractFindings(root, findingsRel(config), state);
  const projects = await extractProjectNotes(root, state);
  const sessions = await extractSessions(root, state);
  const surfaces = await extractSurfaces(config, state);
  const links = await collectLinks(root, state);

  return {
    records: [...findings, ...projects, ...surfaces].sort(compareKeys),
    links: links.sort(compareKeys),
    sessions: sessions.sort(compareKeys),
  };
}

/**
 * Serialize rows to canonical JSONL: one JSON object per line, fields in a
 * FIXED sorted-key order, null/undefined values omitted. Does not re-sort rows;
 * extract() already returns each array sorted by key.
 *
 * @param {object[]} rows
 * @returns {string}
 */
export function serialize(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return "";

  const lines = rows.map((row) => {
    const order =
      FIELD_ORDER[row.table] ||
      Object.keys(row)
        .filter((key) => row[key] != null)
        .sort();
    const canonical = {};
    for (const key of order) {
      if (row[key] === null || row[key] === undefined) continue;
      canonical[key] = row[key];
    }
    return JSON.stringify(canonical);
  });

  return `${lines.join("\n")}\n`;
}
