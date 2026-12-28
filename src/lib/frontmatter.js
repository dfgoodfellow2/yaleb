// Required keys: classifyNote/isProperForm treat a note missing any of these as
// incomplete, so provenance keys are deliberately kept out of this list.
const FRONTMATTER_KEYS = ["type", "status", "created", "topic", "tags", "author", "edited-by"];
const SCALAR_KEYS = ["type", "status", "created", "topic"];
// Optional scalars: filled when missing, never required for "proper" form.
const OPTIONAL_SCALAR_KEYS = ["author"];
// Keys whose frontmatter value is a list. `field` maps the YAML key to the
// parsed-fields property.
const LIST_KEYS = new Map([
  ["tags", "tags"],
  ["edited-by", "editedBy"],
]);

// Escape special YAML characters to prevent injection. Shared with write.js.
export function escapeYamlValue(value) {
  if (!value) return "";
  const str = String(value);
  if (str.includes(":") || str.includes("#") || str.includes("|") || str.includes(">") ||
      str.includes("'") || str.includes('"') || str.includes("[") || str.includes("]") ||
      str.includes("{") || str.includes("}") || str.startsWith(" ") || str.endsWith(" ")) {
    return '"' + str.replace(/"/g, '\\"') + '"';
  }
  return str;
}

function parseScalar(raw) {
  let value = String(raw == null ? "" : raw).trim();
  if (!value) return "";

  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    value = value.slice(1, -1).replace(/''/g, "'");
  }

  return value;
}

// Split an inline YAML array body on commas, respecting quoted strings.
function splitInlineList(value) {
  const parts = [];
  let current = "";
  let quote = null;

  for (let i = 0; i < value.length; i++) {
    const char = value[i];

    if (quote) {
      if (char === "\\" && quote === '"' && i + 1 < value.length) {
        current += char + value[i + 1];
        i++;
      } else if (char === quote) {
        quote = null;
        current += char;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ",") {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }

  parts.push(current);
  return parts;
}

function normalizeIncomingTags(tags) {
  let list = tags;

  if (typeof list === "string") {
    list = list.split(",");
  }

  if (!Array.isArray(list)) return [];

  const result = [];
  for (const tag of list) {
    const clean = String(tag == null ? "" : tag).trim().replace(/^#+/, "");
    if (clean) result.push(clean);
  }
  return result;
}

function canonicalTag(tag) {
  return String(tag == null ? "" : tag).trim().replace(/^#+/, "").toLowerCase();
}

// Same normalization for list values that are not tags (edited-by contributors).
function canonicalListValue(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function isMeaningful(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function withPresentKeys(fields, present) {
  Object.defineProperty(fields, "_present", {
    value: new Set(present),
    enumerable: false,
    configurable: true,
  });
  return fields;
}

export function serializeFrontmatter(fields) {
  const values = fields || {};
  const tags = Array.isArray(values.tags) ? values.tags : [];
  const editedBy = Array.isArray(values.editedBy) ? values.editedBy : [];

  const lines = [
    "---",
    `type: ${escapeYamlValue(values.type)}`,
    `status: ${escapeYamlValue(values.status)}`,
    `created: ${escapeYamlValue(values.created)}`,
  ];

  if (isMeaningful(values.author)) {
    lines.push(`author: ${escapeYamlValue(values.author)}`);
  }

  lines.push(`topic: ${escapeYamlValue(values.topic)}`, "tags:");

  for (const tag of tags) {
    lines.push(`  - ${escapeYamlValue(tag)}`);
  }

  if (editedBy.length > 0) {
    lines.push("edited-by:");
    for (const contributor of editedBy) {
      lines.push(`  - ${escapeYamlValue(contributor)}`);
    }
  }

  lines.push("---");
  return lines.join("\n") + "\n\n";
}

export function parseFrontmatterFields(content) {
  const source = content == null ? "" : String(content);
  const fields = {
    type: null,
    status: null,
    created: null,
    topic: null,
    tags: [],
    author: null,
    editedBy: [],
  };
  const present = new Set();

  let hasFrontmatter = false;
  let body = source;
  let bodyStart = 0;
  let frontmatter = "";

  const openMatch = source.match(/^---[ \t]*\r?\n/);

  if (openMatch) {
    const innerStart = openMatch[0].length;
    const rest = source.slice(innerStart);
    const closeMatch = rest.match(/^---[ \t]*(?:\r?\n|$)/m);

    if (closeMatch) {
      hasFrontmatter = true;
      bodyStart = innerStart + closeMatch.index + closeMatch[0].length;
      body = source.slice(bodyStart);
      frontmatter = source.slice(0, bodyStart);

      const inner = rest.slice(0, closeMatch.index);
      const lines = inner.split(/\r?\n/);
      let listField = null;

      for (const line of lines) {
        if (listField) {
          const item = line.match(/^\s+-\s*(.*)$/);
          if (item) {
            const value = parseScalar(item[1]);
            if (value) fields[listField].push(value);
            continue;
          }
          if (line.trim() === "") continue;
          listField = null;
        }

        const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!keyMatch) continue;

        const key = keyMatch[1].toLowerCase();
        if (!FRONTMATTER_KEYS.includes(key)) continue;

        const rawValue = keyMatch[2];
        present.add(key);

        if (LIST_KEYS.has(key)) {
          const field = LIST_KEYS.get(key);
          const value = rawValue.trim();

          if (value === "") {
            listField = field;
          } else if (value.startsWith("[") && value.endsWith("]")) {
            const innerList = value.slice(1, -1).trim();
            if (innerList) {
              for (const part of splitInlineList(innerList)) {
                const entry = parseScalar(part);
                if (entry) fields[field].push(entry);
              }
            }
          } else {
            for (const part of value.split(",")) {
              const entry = parseScalar(part);
              if (entry) fields[field].push(entry);
            }
          }
        } else {
          fields[key] = parseScalar(rawValue) || null;
        }
      }
    }
  }

  withPresentKeys(fields, present);

  return {
    fields,
    hasFrontmatter,
    body,
    bodyStart,
    frontmatter,
  };
}

// listUpdates: Map<yamlKey, { added: string[], merged: string[], created: boolean, emitWhenEmpty: boolean }>
//   added         -- values to append to an existing block list
//   merged        -- full list to write when the key exists in inline/flow form
//   created       -- the key was absent from the original block (create it)
//   emitWhenEmpty -- write the bare key even when nothing was added (tags)
function rewriteFrontmatterBlock(parsed, added, listUpdates) {
  const prefix = parsed.frontmatter;
  const openMatch = prefix.match(/^---[ \t]*\r?\n/);
  if (!openMatch) return prefix;

  const open = openMatch[0];
  const eol = open.includes("\r\n") ? "\r\n" : "\n";
  const rest = prefix.slice(open.length);
  const closeMatch = rest.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closeMatch) return prefix;

  const innerText = rest.slice(0, closeMatch.index);
  const closing = rest.slice(closeMatch.index);
  const lines = innerText.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const out = [];
  let activeList = null;
  const handled = new Set();

  const pushNewItems = (key) => {
    const update = listUpdates.get(key);
    if (!update) return;
    for (const value of update.added) out.push(`  - ${escapeYamlValue(value)}`);
  };

  const pushMergedItems = (key) => {
    const update = listUpdates.get(key);
    if (!update) return;
    for (const value of update.merged) out.push(`  - ${escapeYamlValue(value)}`);
  };

  for (const line of lines) {
    if (activeList) {
      if (/^\s+-\s*/.test(line)) {
        out.push(line);
        continue;
      }
      if (line.trim() === "") {
        out.push(line);
        continue;
      }
      pushNewItems(activeList);
      activeList = null;
    }

    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    const key = keyMatch ? keyMatch[1].toLowerCase() : null;

    if (key && listUpdates.has(key)) {
      handled.add(key);
      const update = listUpdates.get(key);
      const colonIndex = line.indexOf(":");
      const keyText = line.slice(0, colonIndex + 1);
      const value = line.slice(colonIndex + 1).trim();

      if (value === "") {
        out.push(line);
        activeList = key;
      } else if (update.added.length > 0) {
        out.push(keyText);
        pushMergedItems(key);
      } else {
        out.push(line);
      }
      continue;
    }

    out.push(line);
  }

  if (activeList) pushNewItems(activeList);

  for (const [key, update] of listUpdates) {
    if (handled.has(key)) continue;
    if (!update.created) continue;
    if (update.merged.length === 0 && !update.emitWhenEmpty) continue;
    out.push(`${key}:`);
    pushMergedItems(key);
  }

  for (const key of SCALAR_KEYS) {
    if (added[key] !== undefined) {
      out.push(`${key}: ${escapeYamlValue(added[key])}`);
    }
  }

  for (const key of OPTIONAL_SCALAR_KEYS) {
    if (added[key] !== undefined) {
      out.push(`${key}: ${escapeYamlValue(added[key])}`);
    }
  }

  const inner = out.length > 0 ? out.join(eol) + eol : "";

  return open + inner + closing;
}

export function mergeFrontmatter(content, defaults = {}) {
  const source = content == null ? "" : String(content);
  const parsed = parseFrontmatterFields(source);
  const existing = parsed.fields;
  const present = new Set(existing._present || []);

  const next = {
    type: existing.type,
    status: existing.status,
    created: existing.created,
    topic: existing.topic,
    tags: Array.isArray(existing.tags) ? [...existing.tags] : [],
    author: existing.author,
    editedBy: Array.isArray(existing.editedBy) ? [...existing.editedBy] : [],
  };

  const added = {};
  const addedKeys = [];

  for (const key of SCALAR_KEYS) {
    if (isMeaningful(existing[key])) continue;
    if (!isMeaningful(defaults[key])) continue;

    next[key] = String(defaults[key]).trim();
    added[key] = next[key];
    addedKeys.push(key);
    present.add(key);
  }

  // Provenance: author is fill-if-missing only (an existing author is never
  // rewritten), and edited-by accumulates contributors that are neither the
  // author nor already listed.
  for (const key of OPTIONAL_SCALAR_KEYS) {
    if (isMeaningful(existing[key])) continue;
    if (!isMeaningful(defaults[key])) continue;

    next[key] = String(defaults[key]).trim();
    added[key] = next[key];
    addedKeys.push(key);
    present.add(key);
  }

  const tagsAdded = [];
  const seen = new Set(next.tags.map(canonicalTag).filter(Boolean));

  for (const tag of normalizeIncomingTags(defaults.tags)) {
    const key = canonicalTag(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    tagsAdded.push(tag);
    next.tags.push(tag);
  }

  const hadTagsKey = present.has("tags");
  const tagsKeyAdded = !hadTagsKey;

  if (tagsKeyAdded) {
    addedKeys.push("tags");
    present.add("tags");
    if (tagsAdded.length > 0) added.tags = tagsAdded;
  } else if (tagsAdded.length > 0) {
    addedKeys.push("tags");
    added.tags = tagsAdded;
  }

  const editedByAdded = [];
  const seenContributors = new Set(
    [next.author, ...next.editedBy].map(canonicalListValue).filter(Boolean)
  );

  for (const contributor of normalizeIncomingTags(defaults.editedBy)) {
    const key = canonicalListValue(contributor);
    if (!key || seenContributors.has(key)) continue;
    seenContributors.add(key);
    editedByAdded.push(contributor);
    next.editedBy.push(contributor);
  }

  const editedByKeyAdded = !present.has("edited-by");

  if (editedByAdded.length > 0) {
    added["edited-by"] = editedByAdded;
    addedKeys.push("edited-by");
    present.add("edited-by");
  }

  const listUpdates = new Map([
    ["tags", { added: tagsAdded, merged: next.tags, created: tagsKeyAdded, emitWhenEmpty: true }],
    [
      "edited-by",
      {
        added: editedByAdded,
        merged: next.editedBy,
        created: editedByKeyAdded,
        emitWhenEmpty: false,
      },
    ],
  ]);

  const finalFields = withPresentKeys(next, present);

  if (!parsed.hasFrontmatter) {
    const block = serializeFrontmatter(finalFields);
    return {
      content: block + source,
      prefix: block,
      body: source,
      fields: finalFields,
      added,
      addedKeys,
      tagsAdded,
      mergedTags: next.tags,
      editedByAdded,
      mergedEditedBy: next.editedBy,
      createdFrontmatter: true,
      mergedFrontmatter: false,
      changed: true,
    };
  }

  const changed = addedKeys.length > 0;

  if (!changed) {
    return {
      content: source,
      prefix: parsed.frontmatter,
      body: parsed.body,
      fields: finalFields,
      added,
      addedKeys,
      tagsAdded,
      mergedTags: next.tags,
      editedByAdded,
      mergedEditedBy: next.editedBy,
      createdFrontmatter: false,
      mergedFrontmatter: false,
      changed: false,
    };
  }

  const prefix = rewriteFrontmatterBlock(parsed, added, listUpdates);
  const body = parsed.body;

  return {
    content: prefix + body,
    prefix,
    body,
    fields: finalFields,
    added,
    addedKeys,
    tagsAdded,
    mergedTags: next.tags,
    editedByAdded,
    mergedEditedBy: next.editedBy,
    createdFrontmatter: false,
    mergedFrontmatter: true,
    changed: true,
  };
}

// In-place frontmatter editing for updates: replaces scalar values and appends
// list items while preserving every line it does not need to touch (unknown
// keys, ordering, comments, existing formatting). This is what lets write.js
// record provenance on an existing note without reformatting it.
//   scalars:       Map<yamlKey, value>      -- replace the value, append the key when absent
//   listAdditions: Map<yamlKey, string[]>   -- append unique items, append the key when absent
export function editFrontmatter(content, options = {}) {
  const source = content == null ? "" : String(content);
  const parsed = parseFrontmatterFields(source);
  const unchanged = {
    content: source,
    prefix: parsed.frontmatter,
    body: parsed.body,
    changed: false,
    fields: parsed.fields,
  };

  if (!parsed.hasFrontmatter) return unchanged;

  const prefix = parsed.frontmatter;
  const openMatch = prefix.match(/^---[ \t]*\r?\n/);
  if (!openMatch) return unchanged;

  const open = openMatch[0];
  const eol = open.includes("\r\n") ? "\r\n" : "\n";
  const rest = prefix.slice(open.length);
  const closeMatch = rest.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closeMatch) return unchanged;

  const innerText = rest.slice(0, closeMatch.index);
  const closing = rest.slice(closeMatch.index);
  const lines = innerText.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const pendingScalars = new Map();
  for (const [key, value] of options.scalars || []) {
    if (!isMeaningful(value)) continue;
    pendingScalars.set(String(key).toLowerCase(), String(value).trim());
  }

  const pendingLists = new Map();
  const existingLists = new Map([
    ["tags", parsed.fields.tags],
    ["edited-by", parsed.fields.editedBy],
  ]);

  for (const [key, values] of options.listAdditions || []) {
    const yamlKey = String(key).toLowerCase();
    const canonical = yamlKey === "tags" ? canonicalTag : canonicalListValue;
    const seen = new Set(
      (existingLists.get(yamlKey) || []).map(canonical).filter(Boolean)
    );
    const fresh = [];

    for (const value of normalizeIncomingTags(values)) {
      const identity = canonical(value);
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      fresh.push(value);
    }

    if (fresh.length > 0) pendingLists.set(yamlKey, fresh);
  }

  const out = [];
  let activeList = null;

  const flushList = (key) => {
    const items = pendingLists.get(key);
    if (!items || items.length === 0) return;
    for (const item of items) out.push(`  - ${escapeYamlValue(item)}`);
    pendingLists.delete(key);
  };

  for (const line of lines) {
    if (activeList) {
      if (/^\s+-\s*/.test(line)) {
        out.push(line);
        continue;
      }
      if (line.trim() === "") {
        out.push(line);
        continue;
      }
      flushList(activeList);
      activeList = null;
    }

    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) {
      out.push(line);
      continue;
    }

    const key = keyMatch[1].toLowerCase();
    const colonIndex = line.indexOf(":");
    const keyText = line.slice(0, colonIndex + 1);
    const value = line.slice(colonIndex + 1).trim();

    if (pendingScalars.has(key)) {
      out.push(`${keyText} ${escapeYamlValue(pendingScalars.get(key))}`);
      pendingScalars.delete(key);
      continue;
    }

    if (pendingLists.has(key)) {
      if (value === "") {
        out.push(line);
        activeList = key;
      } else {
        // Inline/flow form: rewrite as a block list of existing + new items.
        const canonical = key === "tags" ? canonicalTag : canonicalListValue;
        const merged = [];
        const seen = new Set();

        for (const item of [...(existingLists.get(key) || []), ...pendingLists.get(key)]) {
          const identity = canonical(item);
          if (!identity || seen.has(identity)) continue;
          seen.add(identity);
          merged.push(item);
        }

        out.push(keyText);
        for (const item of merged) out.push(`  - ${escapeYamlValue(item)}`);
        pendingLists.delete(key);
      }
      continue;
    }

    out.push(line);
  }

  if (activeList) flushList(activeList);

  for (const [key, items] of pendingLists) {
    out.push(`${key}:`);
    for (const item of items) out.push(`  - ${escapeYamlValue(item)}`);
  }

  for (const [key, value] of pendingScalars) {
    out.push(`${key}: ${escapeYamlValue(value)}`);
  }

  const inner = out.length > 0 ? out.join(eol) + eol : "";
  const nextPrefix = open + inner + closing;

  if (nextPrefix === prefix) {
    return { ...unchanged, changed: false };
  }

  const reparsed = parseFrontmatterFields(nextPrefix + parsed.body);

  return {
    content: nextPrefix + parsed.body,
    prefix: nextPrefix,
    body: parsed.body,
    changed: true,
    fields: reparsed.fields,
  };
}

export function ensureH1(body, title) {
  const source = body == null ? "" : String(body);

  if (/^#\s/m.test(source)) {
    return { body: source, inserted: false };
  }

  const label = title == null ? "" : String(title);
  // Drop at most one leading newline so the inserted heading is not separated
  // from the body by a blank line (common "\nBody" case), while preserving the
  // author's intentional blank lines.
  let rest = source;
  if (rest.startsWith("\r\n")) {
    rest = rest.slice(2);
  } else if (rest.startsWith("\n")) {
    rest = rest.slice(1);
  }
  return { body: `# ${label}\n\n${rest}`, inserted: true };
}

export function isProperForm(fields, body) {
  const values = fields || {};
  const present = values._present;

  const missing = [];
  const allMissingFields = [];

  for (const key of SCALAR_KEYS) {
    if (!isMeaningful(values[key])) {
      missing.push(`frontmatter:${key}`);
      allMissingFields.push(key);
    }
  }

  const hasTagsKey = present ? present.has("tags") : Array.isArray(values.tags);
  if (!hasTagsKey) {
    missing.push("frontmatter:tags");
    allMissingFields.push("tags");
  }

  if (!/^#\s/m.test(body == null ? "" : String(body))) {
    missing.push("title");
    allMissingFields.push("title");
  }

  return { proper: missing.length === 0, missing, allMissingFields };
}

export function classifyNote(parsed) {
  const body = parsed && parsed.body != null ? String(parsed.body) : "";
  const proper = isProperForm(parsed && parsed.fields, body);

  if (body.trim() === "") {
    return { fileStatus: "empty", ...proper };
  }

  if (!parsed || !parsed.hasFrontmatter) {
    return { fileStatus: "missing", ...proper };
  }

  return { fileStatus: proper.proper ? "proper" : "incomplete", ...proper };
}


