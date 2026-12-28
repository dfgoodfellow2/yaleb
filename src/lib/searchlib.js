// Deterministic, model-free close matching for `yaleb search` (search L1+L2).
//
// The backend route GET /search is untouched: this library scores one full
// records fetch (GET /ask '*' '*') entirely client-side. Given a committed
// synonyms.json, the result is a pure function of (records, query, synonyms):
// no model, no network, no clock, no randomness.
//
// Normalization mirrors Belay's `String.html().lower()` (backend/records.belay
// GET /search): html-escape the five metacharacters in one pass, then fold
// ASCII A-Z only. Both the query and the row fields take the same path.

import fs from "node:fs";

export const FIELD_WEIGHTS = Object.freeze({
  key: 4,
  topic: 3,
  summary: 2,
  text: 1,
});

export const FIELD_ORDER = Object.freeze(["key", "topic", "summary", "text"]);
export const MIN_TOKEN_LENGTH = 3;

// Fixed, auditable English function-word list (no model, no corpus statistics).
// 3-letter words like "for"/"the"/"and" survive the length cutoff but occur in
// ~70% of records; dropping them keeps the exact phrase and content tokens
// decisive instead of drowning every query in common-word hits.
export const STOPWORDS = new Set([
  "all", "and", "any", "are", "been", "both", "but", "can", "could", "does",
  "for", "from", "had", "has", "have", "how", "into", "its", "not", "only",
  "our", "out", "over", "per", "same", "should", "that", "the", "their",
  "them", "then", "they", "this", "two", "was", "were", "what", "when",
  "where", "which", "who", "why", "will", "with", "would", "one",
]);

// Belay's `String.lower` = mapASCII (non-ASCII bytes pass through untouched).
export function asciiLower(value) {
  return String(value == null ? "" : value).replace(/[A-Z]/g, (c) =>
    c.toLowerCase()
  );
}

const HTML_ESCAPES = Object.freeze({
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
  '"': "&#34;",
  "'": "&#39;",
});

// Belay's `String.html` = one-pass html.EscapeString over five metacharacters.
export function htmlEscape(value) {
  return String(value == null ? "" : value).replace(/[<>&"']/g, (c) => HTML_ESCAPES[c]);
}

// The exact normalization applied by GET /search to both needle and haystack.
export function normalize(value) {
  return asciiLower(htmlEscape(value));
}

// Unique lowercase alphanumeric tokens of length >= minLength, in first-seen
// order. Hyphens/underscores/punctuation are separators, so "storage-generalization"
// yields ["storage", "generalization"].
export function tokenize(value, minLength = MIN_TOKEN_LENGTH, dropStopwords = true) {
  const out = [];
  const seen = new Set();
  for (const token of normalize(value).split(/[^a-z0-9]+/)) {
    if (token.length < minLength || seen.has(token)) continue;
    if (dropStopwords && STOPWORDS.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

// Synonym values are tokenized like query tokens, with one intentional
// exception: standalone 2-character domain tokens such as "db" are kept
// (otherwise the seeded "db" expansion would be dropped), while 2-character
// English stopwords inside multiword values ("in-flight" -> "in") are not.
export function synonymTokens(value) {
  const raw = normalize(value).trim();
  if (/^[a-z0-9]{2}$/.test(raw)) return [raw];
  return tokenize(raw, MIN_TOKEN_LENGTH);
}

// Read the committed synonym map. Missing file is legal and means "no
// expansion"; malformed JSON or a non-object map is a hard error so a broken
// vocabulary file is never silently ignored.
export function loadSynonyms(filePath) {
  if (!filePath) return new Map();
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return new Map();
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in synonyms file ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Synonyms file ${filePath} must be a JSON object`);
  }
  const map = new Map();
  for (const [key, values] of Object.entries(parsed)) {
    if (!Array.isArray(values)) {
      throw new Error(`Synonyms file ${filePath}: "${key}" must be an array of strings`);
    }
    const normalizedKey = normalize(key).trim();
    const tokens = [];
    const seen = new Set();
    for (const value of values) {
      if (typeof value !== "string") {
        throw new Error(`Synonyms file ${filePath}: "${key}" entries must be strings`);
      }
      for (const t of synonymTokens(value)) {
        if (t === normalizedKey || seen.has(t)) continue;
        seen.add(t);
        tokens.push(t);
      }
    }
    if (tokens.length > 0) map.set(normalizedKey, tokens);
  }
  return map;
}

// Build the query plan once per search. Hyphenated/phrase synonym keys (e.g.
// "storage-generalization") look up the normalized raw phrase as well as each
// individual query token, so arc names in synonyms.json expand even though the
// tokenizer splits them into words. Each expanded token is scored at most once
// across the whole query (phrase-key expansions are attributed to all tokens
// for coverage, but never double-counted in the score).
export function buildQuery(rawTerm, synonyms) {
  const raw = normalize(rawTerm).trim();
  const tokens = tokenize(raw, MIN_TOKEN_LENGTH);
  const activeTokens = tokens.length > 0 ? tokens : raw ? [raw] : [];
  const expansions = new Map();
  const phraseExpansions = [];
  const allSynonymTokens = [];
  const claimed = new Set(activeTokens);

  if (synonyms && typeof synonyms.get === "function") {
    for (const token of activeTokens) {
      const list = [];
      for (const v of synonyms.get(token) || []) {
        if (claimed.has(v)) continue;
        claimed.add(v);
        list.push(v);
        allSynonymTokens.push(v);
      }
      if (list.length > 0) expansions.set(token, list);
    }
    // A phrase key (arc/tag name) expands the phrase as a whole; its tokens
    // are attributed to every query token for coverage, never double-scored.
    for (const v of synonyms.get(raw) || []) {
      if (claimed.has(v)) continue;
      claimed.add(v);
      phraseExpansions.push(v);
      allSynonymTokens.push(v);
    }
  }
  return { raw, tokens: activeTokens, expansions, phraseExpansions, allSynonymTokens, phrase: raw };
}

// Normalize a row's four searchable fields and tokenize each field ONCE per
// row, so prefix matching is O(1) per (row, token) rather than re-splitting.
export function prepareRow(row) {
  const fields = {};
  const rowTokens = {};
  for (const field of FIELD_ORDER) {
    const value = row && typeof row === "object" ? row[field] : null;
    const norm = normalize(value);
    fields[field] = norm;
    rowTokens[field] = norm ? new Set(tokenize(norm, 1, false)) : new Set();
  }
  return { fields, rowTokens };
}

// Boolean match of one token in one field: substring (1.0) or any row token
// starting with the query token (0.5). Never double-counts both levels.
// Note: for alphanumeric query tokens, prefix-match is a subset of substring
// (every row token is a contiguous substring of the normalized field), so the
// prefix tier is a fallback that documents the L1+L2 rule without downgrading
// a full substring hit.
export function tokenFieldFactor(prepared, field, token) {
  const norm = prepared.fields && prepared.fields[field];
  if (!norm || !token) return 0;
  if (norm.includes(token)) return 1;
  const rowTokens = prepared.rowTokens && prepared.rowTokens[field];
  if (rowTokens) {
    for (const rowToken of rowTokens) {
      if (rowToken.startsWith(token)) return 0.5;
    }
  }
  return 0;
}

function fieldSum(prepared, token, factor) {
  let sum = 0;
  for (const field of FIELD_ORDER) {
    const f = tokenFieldFactor(prepared, field, token);
    if (f > 0) sum += FIELD_WEIGHTS[field] * f * factor;
  }
  return sum;
}

// Score one prepared row against a built query. Returns 0 for no match.
// Field weights key 4 > topic 3 > summary 2 > text 1; prefix = 0.5x weight;
// synonym expansion = 0.75x weight; all-tokens-matched = x1.5; exact raw
// phrase in text = x2. All multipliers are binary fractions (exact in IEEE754).
export function scorePreparedRow(prepared, query) {
  if (!query || !query.raw || query.tokens.length === 0) return 0;

  let base = 0;
  let anyDirect = false;
  const matchedSynonyms = new Set();

  // Direct query tokens at 1.0x; each unique expansion at 0.75x.
  for (const token of query.tokens) {
    const s = fieldSum(prepared, token, 1);
    if (s > 0) anyDirect = true;
    base += s;
  }
  for (const syn of query.allSynonymTokens || []) {
    const s = fieldSum(prepared, syn, 0.75);
    if (s > 0) {
      matchedSynonyms.add(syn);
      base += s;
    }
  }

  // A query token is covered by a direct hit, by its own synonym expansion,
  // or by a phrase-key expansion (arc vocabulary covers the whole phrase).
  let allMatched = query.tokens.length > 0;
  for (const token of query.tokens) {
    const own = query.expansions.get(token) || [];
    const covered =
      fieldSum(prepared, token, 1) > 0 ||
      own.some((syn) => matchedSynonyms.has(syn)) ||
      (query.phraseExpansions || []).some((syn) => matchedSynonyms.has(syn));
    if (!covered) {
      allMatched = false;
      break;
    }
  }

  // Exact raw-phrase scoring keeps exact-phrase hits above token-only hits.
  // Skip double-counting when the phrase is identical to its only token.
  if (query.phrase && !(query.tokens.length === 1 && query.tokens[0] === query.phrase)) {
    base += fieldSum(prepared, query.phrase, 1);
  }

  if (base === 0) return 0;
  let score = base;
  // The coverage bonus requires the query to be anchored by at least one
  // direct hit, so pure synonym expansion can never outrank direct matching.
  if (allMatched && anyDirect) score *= 1.5;
  if (query.phrase && prepared.fields.text.includes(query.phrase)) score *= 2;
  return score;
}

// Plain codepoint comparison (locale-independent) for deterministic order.
function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Full search: score every row once, drop score-0 rows, sort score desc,
// date desc (empty last), key asc. Returns shallow copies augmented with a
// numeric `score` field; never mutates the input rows.
export function searchRows(rows, rawTerm, synonyms = new Map()) {
  const query = buildQuery(rawTerm, synonyms);
  if (!query.raw) return [];

  const hits = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const score = scorePreparedRow(prepareRow(row), query);
    if (score > 0) hits.push({ row, score });
  }

  hits.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const da = a.row.date || "";
    const db = b.row.date || "";
    if (da !== db) {
      if (!da) return 1;
      if (!db) return -1;
      return compareStrings(db, da);
    }
    return compareStrings(a.row.key || "", b.row.key || "");
  });

  return hits.map(({ row, score }) => ({ ...row, score }));
}
