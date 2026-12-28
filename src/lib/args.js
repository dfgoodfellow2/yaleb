// Shared argument parser used by commands whose flags accept values.
//
// spec = {
//   flags: {
//     name: { kind: "value" | "bool", short?: "n", default?: any },
//   },
// }
//
// Value flags consume the following token, so their values are never treated
// as positionals. Unknown flags are skipped and do not consume the next token
// (matching the historical filter-before-parse behavior of the CLI).
export function parseArgs(args, spec = {}) {
  const flags = spec.flags || {};
  const lookup = new Map();

  for (const [name, def] of Object.entries(flags)) {
    lookup.set(name, { key: name, def });
    if (def.short) lookup.set(def.short, { key: name, def });
  }

  const result = { _positionals: [] };

  for (const [name, def] of Object.entries(flags)) {
    if (def.kind === "bool") {
      result[name] = false;
    } else if (Object.prototype.hasOwnProperty.call(def, "default")) {
      result[name] = def.default;
    } else {
      result[name] = undefined;
    }
  }

  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    let name;
    let inline;
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      name = eq === -1 ? body : body.slice(0, eq);
      inline = eq === -1 ? undefined : body.slice(eq + 1);
    } else if (arg.startsWith("-") && arg.length === 2) {
      name = arg.slice(1);
    } else {
      result._positionals.push(arg);
      i++;
      continue;
    }

    const entry = lookup.get(name);
    if (!entry) {
      // Unknown flag: skip it only (next token remains a positional).
      i++;
      continue;
    }

    if (entry.def.kind === "bool") {
      result[entry.key] = inline === undefined ? true : inline !== "false";
      i++;
    } else if (inline !== undefined) {
      result[entry.key] = inline;
      i++;
    } else {
      // Value flag at end of argv: keep the initialized default instead of
      // clobbering it with undefined.
      const next = args[i + 1];
      if (next === undefined) break;
      result[entry.key] = next;
      i += 2;
    }
  }

  return result;
}
