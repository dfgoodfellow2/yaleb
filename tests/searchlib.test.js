// Unit gate for src/lib/searchlib.js — deterministic L1+L2 close matching.
// Pure functions only: no belay spawn, no real index, no model.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  asciiLower,
  htmlEscape,
  normalize,
  tokenize,
  synonymTokens,
  loadSynonyms,
  buildQuery,
  prepareRow,
  tokenFieldFactor,
  scorePreparedRow,
  searchRows,
} from "../src/lib/searchlib.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const synMap = (entries) => new Map(Object.entries(entries));

test("normalization mirrors Belay String.html().lower()", () => {
  assert.equal(asciiLower("Agent-Records-INDEXER"), "agent-records-indexer");
  assert.equal(asciiLower("Agent-records-indexer \u2014 project seed"), "agent-records-indexer \u2014 project seed");
  assert.equal(htmlEscape(`<b>&"'</b>`), "&lt;b&gt;&amp;&#34;&#39;&lt;/b&gt;");
  // One pass: &amp; escapes to &amp;amp;, never double-escaped.
  assert.equal(normalize("&amp; A"), "&amp;amp; a");
  assert.equal(normalize("UPPER_CASE"), "upper_case");
});

test("tokenizer lowercases, splits on non-alphanumerics, drops <3 chars + stopwords", () => {
  assert.deepEqual(tokenize("Storage-Generalization: DB + upsert_for!"), [
    "storage",
    "generalization",
    "upsert",
  ]);
  assert.deepEqual(tokenize("a ab abc ABC abc"), ["abc"]);
  assert.deepEqual(tokenize("the and for"), []);
  assert.deepEqual(tokenize("the and for", 3, false), ["the", "and", "for"]);
  assert.deepEqual(tokenize(""), []);
  assert.deepEqual(tokenize("--- 9 12"), []);
  // Synonym values keep standalone 2-char domain tokens ("db") but not
  // 2-char stopwords inside multiword values ("in-flight" -> flight).
  assert.deepEqual(synonymTokens("db"), ["db"]);
  assert.deepEqual(synonymTokens("in-flight"), ["flight"]);
  assert.deepEqual(synonymTokens("C tier"), ["tier"]);
});

test("field weights key 4 > topic 3 > summary 2 > text 1 and prefix = 0.5x", () => {
  // Unmatched sentinel token suppresses the all-tokens-matched bonus here.
  const q = buildQuery("belay zzzqqq", synMap({}));
  assert.equal(scorePreparedRow(prepareRow({ key: "BELAY/x", topic: "t", text: "y" }), q), 4);
  assert.equal(scorePreparedRow(prepareRow({ key: "x", topic: "belay", text: "y" }), q), 3);
  assert.equal(scorePreparedRow(prepareRow({ key: "x", topic: "t", summary: "belay", text: "y" }), q), 2);
  assert.equal(scorePreparedRow(prepareRow({ key: "x", topic: "t", text: "mentions belay" }), q), 1);

  // Prefix tier: any row token starting with the token scores 0.5x field
  // weight; substring scores 1.0x and takes precedence (prefix is a subset of
  // substring for alphanumeric tokens). Exercise the fallback tier directly.
  const prefixOnly = {
    fields: { key: "zz" },
    rowTokens: { key: new Set(["concurrency"]) },
  };
  assert.equal(tokenFieldFactor(prefixOnly, "key", "concurr"), 0.5);
  assert.equal(tokenFieldFactor(prepareRow({ key: "concurrency.md#a", text: "" }), "key", "concurr"), 1);
  assert.equal(tokenFieldFactor(prefixOnly, "key", "zzz"), 0);
  const pq = buildQuery("concurr zzzqqq", synMap({}));
  assert.equal(scorePreparedRow(prepareRow({ key: "concurrency.md#a", text: "" }), pq), 4);
});

test("synonym expansion scores at 0.75x and phrase lookup matches hyphenated keys", () => {
  const synonyms = synMap({
    "storage-generalization": ["storage", "db", "schema"],
    tenancy: ["tenant", "kind"],
  });
  const q = buildQuery("storage-generalization", synonyms);
  assert.deepEqual(q.phraseExpansions, ["db", "schema"]);
  assert.deepEqual(q.allSynonymTokens, ["db", "schema"]);
  assert.equal(scorePreparedRow(prepareRow({ key: "db/notes.md#a", text: "" }), q), 4 * 0.75);
  // Direct token still outranks synonym-only hit.
  assert.ok(
    scorePreparedRow(prepareRow({ key: "storage/notes.md#a", text: "" }), q) >
      scorePreparedRow(prepareRow({ key: "db/notes.md#a", text: "" }), q)
  );

  const tq = buildQuery("tenancy", synonyms);
  assert.deepEqual(tq.expansions.get("tenancy"), ["tenant", "kind"]);
  assert.equal(scorePreparedRow(prepareRow({ key: "tenant.md#a", text: "" }), tq), 3); // 4 * 0.75
});

test("all-query-tokens-matched x1.5 and exact raw phrase in text x2", () => {
  const synonyms = synMap({});
  const one = { key: "a.md#1", topic: "t", text: "kind" };
  const two = { key: "b.md#2", topic: "t", text: "kind and clause" };
  const q = buildQuery("kind clause", synonyms);
  // one: only "kind" in text (1), no all-token bonus; two: all tokens (2) -> x1.5 = 3.
  assert.equal(scorePreparedRow(prepareRow(one), q), 1);
  assert.equal(scorePreparedRow(prepareRow(two), q), 3);

  const phraseQ = buildQuery("tenancy kind clause", synonyms);
  const exact = { key: "z.md#3", topic: "t", text: "the tenancy kind clause ships" };
  // 3 token text hits (3) + phrase text hit (1) = 4; all matched x1.5; phrase in text x2 = 12.
  assert.equal(scorePreparedRow(prepareRow(exact), phraseQ), 12);
});

test("empty query returns no hits, no noise", () => {
  const rows = [{ key: "a.md#1", text: "anything" }];
  assert.deepEqual(searchRows(rows, "", synMap({ tenancy: ["tenant"] })), []);
  assert.deepEqual(searchRows(rows, "   ", synMap({ tenancy: ["tenant"] })), []);
  assert.deepEqual(searchRows(rows, "---", synMap({ tenancy: ["tenant"] })), []);
  assert.deepEqual(searchRows(rows, "zzzqqq", synMap({ tenancy: ["tenant"] })), []);
});

test("determinism: score desc, date desc, key asc; input never mutated", () => {
  const rows = [
    { key: "b.md#x", date: "2026-12-20", text: "upsert_for" },
    { key: "a.md#x", date: "2026-12-20", text: "upsert_for" },
    { key: "c.md#x", date: "2026-12-01", text: "upsert_for" },
    { key: "d.md#x", date: "", text: "upsert_for" },
    { key: "e.md#x", date: "2026-12-25", text: "unrelated" },
  ];
  const before = JSON.stringify(rows);
  const first = searchRows(rows, "upsert_for", synMap({}));
  const second = searchRows(rows, "upsert_for", synMap({}));
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(rows), before);
  assert.deepEqual(first.map((r) => r.key), ["a.md#x", "b.md#x", "c.md#x", "d.md#x"]);
  assert.ok(first.every((r) => typeof r.score === "number" && r.score > 0));
  // Descending score, deterministic tie order.
  for (let i = 1; i < first.length; i++) assert.ok(first[i - 1].score >= first[i].score);
});

test("loadSynonyms: missing file = no expansion, valid file = normalized map", async () => {
  assert.equal(loadSynonyms(null).size, 0);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "searchlib-syn-"));
  try {
    const missing = path.join(dir, "does-not-exist.json");
    assert.equal(loadSynonyms(missing).size, 0);
    const file = path.join(dir, "synonyms.json");
    await fs.writeFile(file, JSON.stringify({ "storage-generalization": ["db", "db", "schema"] }));
    const map = loadSynonyms(file);
    assert.deepEqual(map.get("storage-generalization"), ["db", "schema"]);
    assert.equal(searchRows([{ key: "db/notes.md#a", text: "" }], "storage-generalization", map).length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
