// Shared helpers for reading sectioned markdown documents (AGENTS.md, the agent
// findings file). Headings are level-2 ("## Title") with an optional "1." number
// prefix; each section is addressable by number, slug, or title.

export function stripFrontmatter(content) {
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content;
  const after = content.indexOf("\n", end + 4);
  return after === -1 ? "" : content.slice(after + 1);
}

export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Parse "## 1. Golden Rules" style headings into addressable sections.
export function parseSections(body) {
  const lines = body.split("\n");
  const sections = [];
  let current = null;

  for (const line of lines) {
    const match = /^##\s+(?:(\d+)\.\s*)?(.+?)\s*$/.exec(line);
    if (match && line.startsWith("## ")) {
      const number = match[1] || null;
      const title = match[2].trim();
      current = {
        number,
        title,
        slug: slugify(title),
        lines: [line],
      };
      sections.push(current);
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  return sections.map((s) => ({
    number: s.number,
    title: s.title,
    slug: s.slug,
    content: s.lines.join("\n").trim(),
  }));
}

export function findSection(sections, query) {
  const raw = String(query == null ? "" : query).trim();
  if (!raw) return null;

  const bare = raw.replace(/^§/, "").replace(/^#+/, "").trim();
  const lower = bare.toLowerCase();
  const slug = slugify(bare);

  return (
    sections.find((s) => s.number && s.number === bare) ||
    sections.find((s) => s.slug === slug) ||
    sections.find((s) => s.title.toLowerCase() === lower) ||
    sections.find((s) => s.slug.includes(slug) && slug.length > 0) ||
    sections.find((s) => s.title.toLowerCase().includes(lower)) ||
    null
  );
}

export function sectionIndex(sections) {
  return sections.map(({ number, title, slug }) => ({ number, title, slug }));
}
