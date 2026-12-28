// `yaleb init [dir]` — interactive-free onboarding for a new user.
//
// Writes <dir>/config.json and creates <dir>/data/, points `program` and
// `synonyms_file` at the installed Yaleb package, checks that Belay is on PATH,
// and prints the secrets + first-build guidance. Never reads or copies any
// user's existing notes, config, or secrets.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "../lib/args.js";
import {
  json,
  text,
  item,
  header,
  section,
  hintSection,
  hintComment,
  hintCommand,
  printHints,
  error,
  success,
  CYAN,
  RESET,
} from "../lib/output.js";
import { cliInvocation, shellQuote } from "../lib/invocation.js";
import { binaryAvailable, PACKAGE_ROOT, VERSION } from "./yaleb.js";

const BELAY_INSTALL_DOCS = "https://belay-lang.dev";

function relConfigPath(configDir, absPath) {
  const rel = path.relative(configDir, absPath).split(path.sep).join("/");
  return rel && !rel.startsWith("../") && !path.isAbsolute(rel) ? rel : absPath;
}

export async function init(args) {
  const parsed = parseArgs(args, {
    flags: {
      "notes-dir": { kind: "value" },
      "data-dir": { kind: "value" },
      json: { kind: "bool" },
      help: { kind: "bool" },
    },
  });

  if (parsed.help) {
    text(`
  ${CYAN}yaleb init${RESET} [dir] [--notes-dir <path>] [--data-dir <path>] [--json]

  Create config.json + data/ in [dir] (defaults to the current directory).
  --notes-dir   Vault root to index (defaults to [dir])
  --data-dir    Derived index directory (defaults to [dir]/data)
  --json        Emit a JSON report
`);
    return;
  }

  if (parsed._positionals.length > 1) {
    error("Usage: yaleb init [dir] [--notes-dir <path>] [--data-dir <path>] [--json]");
    process.exitCode = 1;
    return;
  }

  const useJson = Boolean(parsed.json);
  const targetDir = path.resolve(parsed._positionals[0] || process.cwd());
  const notesDir = parsed["notes-dir"] ? path.resolve(targetDir, parsed["notes-dir"]) : targetDir;
  const dataDir = parsed["data-dir"] ? path.resolve(targetDir, parsed["data-dir"]) : path.join(targetDir, "data");

  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const configPath = path.join(targetDir, "config.json");
  const config = {
    brain_root: notesDir,
    program: path.join(PACKAGE_ROOT, "backend", "records.belay"),
    db_path: relConfigPath(targetDir, path.join(dataDir, "index.db")),
    ingest_jsonl: relConfigPath(targetDir, path.join(dataDir, "records.jsonl")),
    index_surfaces: [],
    synonyms_file: path.join(PACKAGE_ROOT, "synonyms.json"),
    belay_bin: "belay",
    belay_db_bin: "belay-db",
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");

  const belayOnPath = binaryAvailable("belay");
  const belayDbOnPath = binaryAvailable("belay-db");
  const goOnPath = binaryAvailable("go");

  const secretsGuidance =
    "Run `belay secrets init` once (fields-only seal key for records.owner_note). " +
    "On a headless host, set config.belay_secrets_key_file to a 0600 passphrase file; " +
    "do not commit it.";

  // Use the exact invocation form that works in this process's setup (see
  // src/lib/invocation.js), and quote paths so hints paste verbatim into bash.
  const cli = cliInvocation();
  const configArg = shellQuote(configPath);
  const nextSteps = [
    { comment: "build the index:", command: `${cli} build --config ${configArg} --apply` },
    { comment: "check status:", command: `${cli} status --config ${configArg}` },
    { comment: "list topics:", command: `${cli} topics --config ${configArg}` },
    {
      comment: "search the index (replace 'belay' with your term):",
      command: `${cli} search belay --config ${configArg}`,
    },
  ];

  if (useJson) {
    json({
      success: belayOnPath,
      version: VERSION,
      config: configPath,
      config_data: config,
      data_dir: dataDir,
      belay_on_path: belayOnPath,
      belay_db_on_path: belayDbOnPath,
      go_on_path: goOnPath,
      ...(belayOnPath
        ? { secrets: secretsGuidance, next_steps: nextSteps.map((s) => s.command) }
        : {
            error:
              `belay not found on PATH; install Belay from ${BELAY_INSTALL_DOCS} ` +
              `(release binaries: belay, belay-db) and re-run yaleb init`,
            install_docs: BELAY_INSTALL_DOCS,
          }),
    });
    if (!belayOnPath) process.exitCode = 1;
    return;
  }

  header(`Yaleb init (v${VERSION})`);
  item("Config", configPath);
  item("Notes (brain_root)", notesDir);
  item("Data dir", dataDir);
  item("Program", config.program);
  item("belay on PATH", belayOnPath ? "yes" : "NO");
  item("belay-db on PATH", belayDbOnPath ? "yes" : "NO");
  item("go on PATH (gojson foreign)", goOnPath ? "yes" : "NO");

  if (!belayOnPath) {
    section("Belay is required");
    error(
      `belay not found on PATH. Install the Belay release binaries (belay, belay-db) ` +
        `from ${BELAY_INSTALL_DOCS}, then re-run yaleb init.`
    );
    process.exitCode = 1;
    return;
  }

  success(`Created ${configPath} and ${dataDir}`);
  hintSection("Secrets setup");
  hintComment("run once (fields-only seal key for records.owner_note):");
  hintCommand("belay secrets init");
  hintComment("on a headless host, set config.belay_secrets_key_file to a 0600 passphrase file; do not commit it.");
  hintSection("Next steps");
  printHints(nextSteps);
}
