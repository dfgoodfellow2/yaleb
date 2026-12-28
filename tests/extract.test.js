// Golden-file gate for src/lib/extract.js (M2 + v1.1 index_surfaces).
// Runs `extract(config)` against the synthetic fixture vault in
// tests/golden/extract/fixture, plus config-with-surface.json which adds the
// tests/golden/extract/surface directory as the "belay" surface; serializes
// each table and byte-diffs the result against
// tests/golden/extract/{records,links,sessions}.jsonl and
// tests/golden/extract/with-surface/{records,links,sessions}.jsonl.
// Plain script: exits nonzero on any diff. No real vault content is used.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { extract, serialize } from "../src/lib/extract.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.join(HERE, "golden", "extract");
const FIXTURE_ROOT = path.join(GOLDEN_DIR, "fixture");
const SURFACE_CONFIG_PATH = path.join(GOLDEN_DIR, "config-with-surface.json");
const LEDGER_REL = "personal/systems/agent-findings.md";
const TABLES = ["records", "links", "sessions"];
const MAX_RECORD_BYTES = 96 * 1024;

function firstDiff(actual, expected) {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return { offset: i, a, b };
  }
  if (a.length !== b.length) return { offset: len, a, b };
  return null;
}

function showDiff(label, actual, expected) {
  const diff = firstDiff(actual, expected);
  if (!diff) return;
  const aLines = actual.split("\n");
  const bLines = expected.split("\n");
  let line = 1;
  for (let i = 0; i < diff.offset; i++) {
    if (actual[i] === "\n") line++;
  }
  console.error(`FAIL ${label}: byte diff at offset ${diff.offset} (line ${line})`);
  console.error(`  actual  (${diff.a.length} bytes): ${aLines[line - 1] ?? "<EOF>"}`);
  console.error(`  expected(${diff.b.length} bytes): ${bLines[line - 1] ?? "<EOF>"}`);
}

function checkCanonical(rows, table, label = table) {
  const keys = rows.map((row) => row.key);
  const sorted = [...keys].sort();
  assert.deepEqual(keys, sorted, `${label}: keys are not sorted in codepoint order`);
  assert.equal(new Set(keys).size, keys.length, `${label}: duplicate keys`);

  const expectedSegments = table === "sessions" ? 2 : 3;
  for (const row of rows) {
    assert.equal(row.table, table, `${label}: wrong table field`);
    const parts = row.key.split("#");
    const isPart =
      table === "records" && parts.length === 4 && /^part-\d+$/.test(parts[2]);
    assert.ok(
      parts.length === expectedSegments || isPart,
      `${table}: bad key shape ${row.key}`
    );
  }

  for (const line of serialize(rows).trimEnd().split("\n")) {
    assert.ok(
      Buffer.byteLength(line, "utf8") <= MAX_RECORD_BYTES,
      `${table}: serialized line exceeds ${MAX_RECORD_BYTES} bytes`
    );
    const object = JSON.parse(line);
    const fields = Object.keys(object);
    const sortedFields = [...fields].sort();
    assert.deepEqual(fields, sortedFields, `${table}: fields are not in sorted-key order`);
    assert.ok(
      Object.values(object).every((value) => value !== null),
      `${table}: null values (e.g. summary) must be omitted in JSONL`
    );
    if (table === "records") {
      assert.ok(!fields.includes("summary"), "records: null summary must be omitted in JSONL");
    }
  }
}

function checkFixtureRules(rows) {
  const byKey = new Map(rows.map((row) => [row.key, row]));

  // Findings anchors are numbered per section, not globally by file position.
  assert.ok(byKey.has(`${LEDGER_REL}#operational-entry-1#operational`), "first operational entry");
  assert.ok(byKey.has(`${LEDGER_REL}#operational-entry-2#operational`), "second operational entry");
  assert.ok(byKey.has(`${LEDGER_REL}#spec-entry-1#spec`), "first spec entry resets to 1");
  assert.ok(!byKey.has(`${LEDGER_REL}#entry-3#spec`), "global entry-3 anchor must be gone");

  // Headingless note -> whole-note record with anchor "note".
  assert.ok(byKey.has("projects/demo/beta.md#note#note"), "headingless note must use anchor 'note'");
  assert.equal(
    byKey.get("projects/demo/beta.md#note#note").text,
    "A synthetic project note without frontmatter, exercising fallback topic and author."
  );

  // H1 + three H2s -> 4 records, heading-path lines, inherited frontmatter,
  // deterministic collision suffix, and fenced-code heading masking.
  assert.equal(
    "## Multi-Section Note › Schema Design\n\nFirst H2 body under the note's H1.",
    byKey.get("projects/demo/multi-section.md#schema-design#project").text
  );
  assert.equal(
    "# Multi-Section Note\n\nOverview body inheriting frontmatter across section records.",
    byKey.get("projects/demo/multi-section.md#multi-section-note#project").text
  );
  assert.ok(byKey.has("projects/demo/multi-section.md#decisions#project"), "first Decisions H2");
  assert.ok(byKey.has("projects/demo/multi-section.md#decisions-2#project"), "collision -2 H2");
  for (const [key, row] of byKey) {
    if (!key.startsWith("projects/demo/multi-section.md#")) continue;
    assert.equal(row.author, "example-user", `${key}: inherited author`);
    assert.equal(row.date, "2026-01-07", `${key}: inherited created`);
    assert.equal(row.topic, "demo-topic", `${key}: inherited topic`);
    assert.equal(row.kind, "project", `${key}: inherited type`);
  }
  assert.ok(
    !byKey.has("projects/demo/multi-section.md#not-a-real-heading-inside-a-fenced-code-block#project"),
    "fenced-code heading must not create a section"
  );

  // Oversized H2 descends to H3; oversized H3 splits into deterministic parts.
  assert.ok(byKey.has("projects/demo/oversized.md#oversized-note#reference"), "oversized H1 section");
  assert.ok(
    byKey.has("projects/demo/oversized.md#light-subsection#reference"),
    "H3 descent produced the light subsection"
  );
  assert.equal(
    byKey.get("projects/demo/oversized.md#light-subsection#reference").text,
    "### Oversized Note › Giant Section › Light Subsection\n\nShort H3 body following the oversized H3."
  );
  const parts = rows.filter((row) =>
    row.key.startsWith("projects/demo/oversized.md#heavy-subsection#part-")
  );
  assert.ok(parts.length > 1, "oversized H3 must split into line-range parts");
  assert.deepEqual(
    parts.map((row) => row.key),
    [...parts.map((row) => row.key)].sort(),
    "parts sorted"
  );
  for (const part of parts) {
    assert.equal(part.author, "example-user", `${part.key}: inherited author`);
    assert.ok(part.text.startsWith("### Oversized Note › Giant Section › Heavy Subsection\n\n"));
  }
}

function checkSurfaceRules(records, links, base) {
  const byKey = new Map(records.map((row) => [row.key, row]));
  const surfaceRecords = records.filter((r) => r.source_path.startsWith("belay/"));
  assert.equal(surfaceRecords.length, 4, "surface must yield 3 headed + 1 headingless records");

  // Headed surface note: H1 + two H2s, inherited frontmatter, source_path prefix.
  const headed = byKey.get("belay/headed.md#belay-surface-headed-note#design");
  assert.ok(headed, "surface H1 section record");
  assert.equal(headed.source_path, "belay/headed.md");
  assert.equal(headed.topic, "redteam-surface", "frontmatter topic overrides surface name");
  assert.equal(headed.author, "agent:example");
  assert.equal(headed.date, "2026-12-24");
  assert.equal(headed.kind, "design");
  assert.ok(byKey.has("belay/headed.md#upsert-design#design"), "surface H2 section");
  assert.ok(byKey.has("belay/headed.md#another-section#design"), "second surface H2 section");
  assert.ok(
    byKey.get("belay/headed.md#upsert-design#design").text.includes("upsert_for"),
    "surface prose carries upsert_for for the cross-corpus search gate"
  );

  // Headingless surface note: whole-note record, surface name as fallback topic.
  const plain = byKey.get("belay/plain.md#note#note");
  assert.ok(plain, "headingless surface note uses anchor 'note'");
  assert.equal(plain.source_path, "belay/plain.md");
  assert.equal(plain.topic, "belay", "fallback topic is the surface name");
  assert.equal(plain.author, "");
  assert.ok(plain.text.startsWith("A synthetic headingless repo-side surface note"));

  // Wikilinks in surface notes carry from_path in the "<surface>/..." form;
  // base vault links are untouched (superset).
  const surfaceLinks = links.filter((l) => l.from_path.startsWith("belay/"));
  assert.equal(surfaceLinks.length, 3, "3 wikilinks across the 2 surface notes");
  assert.ok(surfaceLinks.every((l) => l.key.startsWith(`${l.from_path}#`)));
  for (const baseLink of base.links) {
    assert.ok(links.some((l) => l.key === baseLink.key), `base link dropped: ${baseLink.key}`);
  }
  assert.deepEqual(
    records.filter((r) => !r.source_path.startsWith("belay/")),
    base.records,
    "vault records must be unchanged by adding a surface"
  );
  assert.deepEqual(
    links.filter((l) => !l.from_path.startsWith("belay/")),
    base.links,
    "vault links must be unchanged by adding a surface"
  );
}

// Append one dated entry to the END of a named "## " section in ledger content.
function appendEntryToSection(content, heading, entryLine) {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `## ${heading}`);
  assert.ok(start !== -1, `fixture section not found: ${heading}`);
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  lines.splice(end, 0, entryLine);
  return lines.join("\n");
}

// Regression for M2.2: the findings ledger is append-only, so appending an
// entry to the end of ONE section must leave every other record byte-identical.
// Under the original global `entry-N` numbering, appending to Operational
// Findings (which precedes Spec Preferences) shifted every spec anchor by +1.
async function checkAnchorStability() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "extract-stability-"));
  try {
    await fs.cp(FIXTURE_ROOT, tmpRoot, { recursive: true });
    const ledgerPath = path.join(tmpRoot, LEDGER_REL);
    const original = await fs.readFile(ledgerPath, "utf8");
    const before = await extract({ brain_root: tmpRoot, findings_file: LEDGER_REL });

    const cases = [
      {
        heading: "Operational Findings",
        line: "- 2026-01-05: Appended to the end of the operational section.",
        key: `${LEDGER_REL}#operational-entry-3#operational`,
        text: "Appended to the end of the operational section.",
      },
      {
        heading: "Spec Preferences",
        line: "- 2026-01-06: Appended to the end of the spec section.",
        key: `${LEDGER_REL}#spec-entry-2#spec`,
        text: "Appended to the end of the spec section.",
      },
    ];

    for (const item of cases) {
      await fs.writeFile(ledgerPath, appendEntryToSection(original, item.heading, item.line));
      const after = await extract({ brain_root: tmpRoot, findings_file: LEDGER_REL });

      assert.equal(after.records.length, before.records.length + 1, "append must add exactly one record");
      const added = after.records.filter((row) => !before.records.some((old) => old.key === row.key));
      assert.equal(added.length, 1, "exactly one new key");
      assert.equal(added[0].key, item.key, "new entry uses its section's next index");
      assert.equal(added[0].text, item.text, "new entry text");

      const afterKeys = new Set(after.records.map((row) => row.key));
      for (const old of before.records) {
        assert.ok(afterKeys.has(old.key), `append re-keyed an existing anchor: ${old.key}`);
      }
      assert.equal(
        serialize(after.records.filter((row) => row.key !== item.key)),
        serialize(before.records),
        `${item.heading} append must leave all prior records byte-identical`
      );
      assert.equal(serialize(after.links), serialize(before.links), "links unchanged by append");
      assert.equal(serialize(after.sessions), serialize(before.sessions), "sessions unchanged by append");
      console.log(`PASS anchor stability — append to ${item.heading}: +1 (${item.key}), all ${before.records.length} prior records byte-identical`);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const config = { brain_root: FIXTURE_ROOT, findings_file: LEDGER_REL };
  const base = await extract(config);
  const baseAgain = await extract(config);
  assert.deepEqual(Object.keys(base).sort(), ["links", "records", "sessions"]);
  assert.deepEqual(base, baseAgain, "extract(config) is not deterministic across runs");

  // Negative check: no surface rows leak when index_surfaces is absent.
  assert.ok(
    base.records.every((r) => !r.source_path.startsWith("belay/")),
    "base config must not emit surface records"
  );
  assert.ok(
    base.links.every((l) => !l.from_path.startsWith("belay/")),
    "base config must not emit surface links"
  );

  checkFixtureRules(base.records);
  await checkAnchorStability();

  // config-with-surface: resolve its relative paths against the config file's dir.
  const rawSurfaceConfig = JSON.parse(await fs.readFile(SURFACE_CONFIG_PATH, "utf8"));
  const surfaceConfig = {
    brain_root: path.resolve(GOLDEN_DIR, rawSurfaceConfig.brain_root),
    findings_file: LEDGER_REL,
    index_surfaces: rawSurfaceConfig.index_surfaces.map((s) => ({
      name: s.name,
      root: path.resolve(GOLDEN_DIR, s.root),
    })),
  };
  const withSurface = await extract(surfaceConfig);
  assert.deepEqual(withSurface, await extract(surfaceConfig), "surface extract not deterministic");
  assert.deepEqual(withSurface.sessions, base.sessions, "sessions unchanged by surfaces");

  checkSurfaceRules(withSurface.records, withSurface.links, base);

  const gates = [
    { label: "base", dir: GOLDEN_DIR, result: base },
    { label: "with-surface", dir: path.join(GOLDEN_DIR, "with-surface"), result: withSurface },
  ];
  let failed = false;

  for (const gate of gates) {
    for (const table of TABLES) {
      const rows = gate.result[table];
      checkCanonical(rows, table, `${gate.label}/${table}`);

      const actual = serialize(rows);
      const expected = await fs.readFile(path.join(gate.dir, `${table}.jsonl`), "utf8");
      if (actual === expected) {
        console.log(`PASS ${gate.label}/${table}.jsonl — byte-identical (${Buffer.byteLength(actual, "utf8")} bytes, ${rows.length} rows)`);
      } else {
        showDiff(`${gate.label}/${table}.jsonl`, actual, expected);
        failed = true;
      }
    }
    assert.equal(serialize(gate.result.records), serialize(gate.result.records));
    assert.equal(serialize(gate.result.links), serialize(gate.result.links));
    assert.equal(serialize(gate.result.sessions), serialize(gate.result.sessions));
  }
  assert.equal(serialize([]), "");

  if (failed) {
    console.error("Golden gate FAILED");
    process.exit(1);
  }
  console.log("PASS golden gate — all 6 files byte-identical, no diff");
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
