// Deriving a runnable CLI invocation for printed hints.
//
// Hints must be copy-pasteable into bash from any working directory, so the
// entrypoint form is derived from how *this* process was launched:
//
//   - `node bin/yaleb.js ...` (or `./bin/yaleb.js ...`): process.argv[1] is the
//     JavaScript entrypoint, often relative. Resolve it with path.resolve() and
//     print `node <absolute bin path>` — that works from any cwd and never
//     relies on `yaleb` being linked onto PATH.
//   - `yaleb ...` via a symlink / npm link: process.argv[1] is the link path
//     (typically ~/.local/bin/yaleb, with no .js suffix), and bare `yaleb` is
//     genuinely on PATH. Print `yaleb`.
//
// Never print `yaleb <verb>` for a direct `node` invocation, and never print a
// relative `node bin/yaleb.js` path that breaks when pasted elsewhere.

import fs from "node:fs";
import path from "node:path";

// Quote a shell argument only when it contains characters bash would interpret.
export function shellQuote(value) {
  const str = String(value);
  return /^[A-Za-z0-9_./:@+=,-]+$/.test(str)
    ? str
    : `'${str.replace(/'/g, "'\\''")}'`;
}

export function cliInvocation() {
  const argv1 = typeof process.argv[1] === "string" ? process.argv[1] : "";
  const bin = path.basename(argv1);
  const isJsEntrypoint = /\.(?:m?js|cjs)$/i.test(bin);

  if (!isJsEntrypoint) {
    let isLink = false;
    if (argv1) {
      try {
        isLink = fs.lstatSync(argv1).isSymbolicLink();
      } catch {
        // Bare command name resolved via PATH: fall through to the name check.
      }
    }
    if (isLink || bin === "yaleb") return "yaleb";
  }

  return `node ${shellQuote(path.resolve(argv1 || "bin/yaleb.js"))}`;
}
