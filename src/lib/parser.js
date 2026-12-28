import fs from "node:fs/promises";
import path from "node:path";

export function parseFrontmatter(content) {
  const result = {
    type: null,
    status: null,
    topic: null,
    tags: [],
    created: null,
    managed: null,
  };

  if (!content.startsWith("---")) {
    return { ...result, raw: content };
  }

  const endIndex = content.indexOf("---", 3);
  if (endIndex === -1) {
    return { ...result, raw: content };
  }

  const frontmatter = content.slice(3, endIndex).trim();
  const body = content.slice(endIndex + 3).trim();

  const lines = frontmatter.split("\n");
  let inTags = false;
  const tags = [];

  for (const line of lines) {
    if (inTags) {
      if (line.match(/^\s{2,}-/)) {
        tags.push(line.replace(/^\s+-\s*/, "").trim());
      } else if (line.match(/^\S/) || line.trim() === "") {
        inTags = false;
      }
      continue;
    }

    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) continue;

    const key = line.slice(0, colonIndex).trim().toLowerCase();
    let value = line.slice(colonIndex + 1).trim();

    if (key === "tags") {
      if (value && value !== "") {
        const stripped = value.replace(/^\[\s*|\s*\]$/g, "");
        stripped.split(",").forEach((t) => {
          const tag = t.trim().replace(/^["']|["']$/g, "").trim();
          if (tag) tags.push(tag);
        });
      } else {
        inTags = true;
      }
      result.tags = tags;
    } else if (key === "created" || key === "type" || key === "status" || key === "topic" || key === "managed") {
      result[key] = value;
    }
  }

  return { ...result, raw: body };
}

export function extractTitle(content, filename) {
  const h1Match = content.match(/^#\s+(.+)$/m);
  if (h1Match) {
    return h1Match[1].trim();
  }
  return path.basename(filename, ".md");
}

export function extractHeaders(content) {
  const headers = [];
  const headerRegex = /^##?\s+(.+)$/gm;
  let match;
  while ((match = headerRegex.exec(content)) !== null) {
    headers.push(match[1].trim());
  }
  return headers;
}

// Links that only *look* like wikilinks (documentation, examples, code) are not
// graph edges. Every consumer of extractLinks must therefore see the prose with
// three things masked out: the YAML frontmatter block, fenced code blocks, and
// inline code spans. Masking (not rewriting) keeps the regexes below simple.
export function stripCodeAndFrontmatter(content) {
  if (!content) return "";

  let text = String(content);

  // Leading YAML frontmatter block, closing delimiter included. Anchored at
  // offset 0 so a horizontal rule later in the note is never mistaken for the
  // opening delimiter.
  text = text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");

  // Fenced code blocks (backtick or tilde fences, 3+ long, matching delimiter).
  // The `[\s\S]*?` inside the tempered loop is non-greedy AND the negative
  // lookahead stops at the first matching close fence, so consecutive fenced
  // blocks are masked independently instead of being swallowed into one span.
  // The closing alternation also accepts end-of-string: an UNCLOSED fence runs
  // to EOF, so a truncated note cannot leak the code sample's wikilinks.
  text = text.replace(
    /^[ \t]*(`{3,}|~{3,})[^\n]*\r?\n(?:(?!^[ \t]*\1[ \t]*(?:\r?\n|$))[\s\S])*(?:^[ \t]*\1[ \t]*(?:\r?\n|$)|$)/gm,
    ""
  );

  // Inline code spans.
  text = text.replace(/(`+)([^`\r\n]+?)\1/g, "");

  return text;
}

// One left-to-right pass that yields either a masked region (fenced code, inline
// code span) or a wikilink, so callers can REWRITE wikilinks while leaving code
// byte-identical. Frontmatter is split off FIRST, so a `---` horizontal rule in
// the middle of a note can never be confused with the YAML block. Capturing
// groups, in order:
//   1 fence run (backtick or tilde)   2 inline backtick run
//   3 wikilink target   4 anchor   5 alias
// A backtick fence closes only on a backtick fence and a tilde fence only on a
// tilde fence; the tempered loop masks each fenced block separately (never
// merging consecutive blocks) and an unclosed fence masks to EOF. When 3 is
// undefined the match was code, and the caller hands it back untouched.
const CODE_OR_WIKILINK_RE =
  /^[ \t]*(`{3,}|~{3,})[^\n]*\r?\n(?:(?!^[ \t]*\1[ \t]*(?:\r?\n|$))[\s\S])*(?:^[ \t]*\1[ \t]*(?:\r?\n|$)|$)|(`+)[^`\r\n]+?\2|\[\[([^\]|#]+)(#[^\]|]*)?(\|[^\]]*)?\]\]/gm;

/**
 * Replace wikilink tokens in note prose, leaving masked regions untouched.
 *
 * Only links outside YAML frontmatter, fenced code blocks (backtick-to-backtick
 * or tilde-to-tilde, or to EOF when unclosed), and inline code spans reach the
 * replacer. `replacer(match, rawTarget, anchor, alias)` must return the text to
 * substitute; returning `match` is a no-op.
 *
 * @param {string} content
 * @param {(match: string, rawTarget: string, anchor?: string, alias?: string) => string} replacer
 * @returns {string}
 */
export function replaceWikilinks(content, replacer) {
  if (!content) return "";
  const text = String(content);

  // Split leading YAML frontmatter (offset 0 only) from the body so the fenced
  // code / wikilink scan below never sees it.
  const fmMatch = text.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  const prefix = fmMatch ? fmMatch[0] : "";
  const body = fmMatch ? text.slice(prefix.length) : text;

  const rewritten = body.replace(
    CODE_OR_WIKILINK_RE,
    (match, _fence, _inlineBt, rawTarget, anchor, alias) => {
      if (rawTarget === undefined) return match;
      return replacer(match, rawTarget, anchor, alias);
    }
  );

  return prefix + rewritten;
}

export function extractLinks(content) {
  const links = new Set();
  const masked = stripCodeAndFrontmatter(content);
  // `*` (not `+`) on the anchor/alias groups so links with empty anchors or
  // aliases ([[note#]], [[note|]]) still extract the target.
  const linkRegex = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let match;
  while ((match = linkRegex.exec(masked)) !== null) {
    const target = match[1].trim();
    if (target) links.add(target);
  }
  return Array.from(links);
}

const MARKDOWN_EXT_RE = /\.md$/i;

// Normalize a wikilink target (or a vault-relative path) into a comparable key:
// alias/anchor stripped, backslashes -> slashes, one leading ./ or / removed, .md
// dropped, trailing slashes dropped, lowercased. Vault link resolution is
// case-insensitive, so every key is lowercase.
export function normalizeLinkTarget(linkText) {
  if (linkText === null || linkText === undefined) return "";

  let value = String(linkText).trim();
  if (!value) return "";

  // Tolerate raw wikilink delimiters and the anchor/alias separators.
  value = value.replace(/^\[\[/, "").replace(/\]\]$/, "");
  const separator = value.search(/[|#]/);
  if (separator !== -1) value = value.slice(0, separator);

  value = value.replace(/\\/g, "/");
  value = value.replace(/^\.?\//, "");
  value = value.replace(/^\/+/, "");
  value = value.replace(MARKDOWN_EXT_RE, "");
  value = value.replace(/\/+$/, "");

  return value.trim().toLowerCase();
}

function compareMatches(a, b) {
  return a.length - b.length || a.localeCompare(b);
}

// Vault-wide link resolver. Vault conventions tolerate path links, bare basenames, and
// case differences; every command that needs to know "what does this link
// point at" must agree, so the resolution rules live here once.
//
//   buildLinkResolver(files, vaultRoot) -> resolve(linkText)
//
// `files` are markdown file paths (absolute when `vaultRoot` is given, already
// vault-relative otherwise). `resolve()` returns a vault-relative POSIX path or
// null; `resolve.all(linkText)` returns every candidate, which is what
// orphan/backlink counting needs when two notes share a basename.
//
// Matching precedence:
//   1. exact vault-relative path match (case-insensitive, .md optional)
//   2. longest path-suffix match ("biology/taxonomy" -> "topics/science/biology/taxonomy.md")
//   3. bare-basename match; basename collisions match every candidate
//   4. space <-> hyphen fallback, last: filenames use hyphens
//      (allele-frequency.md) while prose links often use spaces
//      ([[Allele Frequency]]). Literal matches always win first, so the fallback
//      can never steal a link from a real note whose name has spaces.
export function buildLinkResolver(files, vaultRoot = null) {
  const relPaths = [];
  const byExact = new Map(); // normalized rel path -> first rel path seen
  const bySuffix = new Map(); // normalized path suffix -> Set<rel path>
  const byExactHyphen = new Map(); // hyphen-collapsed key -> first rel path seen
  const bySuffixHyphen = new Map(); // hyphen-collapsed suffix -> Set<rel path>

  const registerExact = (map, key, rel) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, rel);
  };

  const registerSuffix = (map, suffix, rel) => {
    if (!suffix) return;
    let bucket = map.get(suffix);
    if (!bucket) {
      bucket = new Set();
      map.set(suffix, bucket);
    }
    bucket.add(rel);
  };

  const indexKeys = (key, rel) => {
    registerExact(byExact, key, rel);
    const segments = key.split("/");
    for (let i = 0; i < segments.length; i++) {
      registerSuffix(bySuffix, segments.slice(i).join("/"), rel);
    }

    // Secondary, hyphen-collapsed index: filenames carry hyphens, prose links
    // carry spaces (and sometimes both: "Goodfellow Class - Unit 1" vs
    // goodfellow-class-unit-1.md). Every run of whitespace and/or hyphens
    // collapses to one hyphen, and the key is registered UNCONDITIONALLY --
    // gating it on `hyphenKey !== key` would leave a hyphen-named file
    // (allele-frequency.md) absent from the fallback index entirely.
    const hyphenKey = key.replace(/[\s-]+/g, "-");
    registerExact(byExactHyphen, hyphenKey, rel);
    const hyphenSegments = hyphenKey.split("/");
    for (let i = 0; i < hyphenSegments.length; i++) {
      registerSuffix(bySuffixHyphen, hyphenSegments.slice(i).join("/"), rel);
    }
  };

  for (const file of files || []) {
    const relRaw = vaultRoot ? path.relative(vaultRoot, file) : file;
    const rel = String(relRaw).split(path.sep).join("/");
    // Outside-the-vault or empty paths can never be link targets.
    if (!rel || rel === "." || rel.startsWith("../")) continue;

    relPaths.push(rel);

    const key = normalizeLinkTarget(rel);
    if (!key) continue;

    indexKeys(key, rel);
  }

  // One lookup pass: literal exact, then literal suffix, then the hyphen form of
  // the same query against the secondary index.
  function lookup(key) {
    if (!key) return [];

    const exact = byExact.get(key);
    if (exact) return [exact];

    const bucket = bySuffix.get(key);
    if (bucket && bucket.size > 0) {
      // Every suffix-sharing candidate is equally specific by construction, so
      // a basename collision legitimately resolves to all of them.
      return Array.from(bucket).sort(compareMatches);
    }

    // Fallback: collapse every whitespace/hyphen run to a single hyphen on the
    // query and re-check the hyphen index. This is what lets ANY combination of
    // spaces and hyphens in the filename or the link resolve:
    //   file "Allele Frequency.md"  <-  [[allele-frequency]]
    //   file allele-frequency.md    <-  [[Allele Frequency]], [[Example Class - Unit 1]]
    const hyphenKey = key.replace(/[\s-]+/g, "-");
    const exactHyphen = byExactHyphen.get(hyphenKey);
    if (exactHyphen) return [exactHyphen];

    const hyphenBucket = bySuffixHyphen.get(hyphenKey);
    if (hyphenBucket && hyphenBucket.size > 0) {
      return Array.from(hyphenBucket).sort(compareMatches);
    }

    return [];
  }

  function resolveAll(linkText) {
    const key = normalizeLinkTarget(linkText);
    if (!key) return [];

    // lookup() itself covers both planes: literal exact/suffix first, then the
    // hyphen-collapsed exact/suffix fallback. So one call handles path links,
    // bare basenames, case differences, spaces, hyphens, and any mix of the two
    // ([[Example Class - Unit 1]] -> example-class-unit-1.md).
    return lookup(key);
  }

  function resolve(linkText) {
    const matches = resolveAll(linkText);
    return matches.length > 0 ? matches[0] : null;
  }

  resolve.all = resolveAll;
  resolve.files = relPaths.slice().sort();

  return resolve;
}

export async function parseMarkdownFile(filePath, vaultRoot) {
  try {
    const content = await fs.readFile(filePath, "utf8");
    const relativePath = path.relative(vaultRoot, filePath);
    const frontmatter = parseFrontmatter(content);
    const title = extractTitle(frontmatter.raw || content, relativePath);
    const headers = extractHeaders(frontmatter.raw || content);
    const links = extractLinks(frontmatter.raw || content);

    return {
      path: relativePath,
      title,
      type: frontmatter.type || "research",
      status: frontmatter.status || "active",
      topic: frontmatter.topic || "General",
      tags: frontmatter.tags || [],
      headers,
      links,
      body: frontmatter.raw || content,
      error: null,
    };
  } catch (error) {
    return {
      path: path.relative(vaultRoot, filePath),
      error: error.message,
    };
  }
}
