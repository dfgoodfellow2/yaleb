// `yaleb init [dir]` — onboarding for a new user.
//
// Writes <state-dir>/config.json and creates <state-dir>/data/, points `program`
// and `synonyms_file` at the installed Yaleb package, checks that Belay is on
// PATH, and prints the secrets + first-build guidance. Never reads or copies
// any user's existing notes, config, or secrets.
//
// Interactive (TTY) runs prompt for the notes directory and where config +
// data should live. When the notes dir is inside a git repo (the vault
// footgun), the suggested state dir is OUTSIDE that repo — config.json, data/,
// and the .belay-secrets store are derived files that would churn the notes'
// git backups. Choosing a location inside any git repo other than Yaleb's own
// requires an explicit confirm (`keep this location? [y/N]`); declining
// re-prompts for a state dir. Non-interactive runs never prompt: flags win,
// and an in-repo state dir only produces a warning on stderr.
//
// Secrets setup happens during interactive TTY init: if the backend program's
// `.belay-secrets` store already exists, init skips `belay secrets init` and
// reports its path; otherwise `belay secrets init` runs with cwd =
// dirname(config.program) (the backend program's baseDir) and inherited stdio
// so Belay owns the passphrase prompt and the store lands where `belay run`
// will look for it. Unrelated stores found walking up from the backend dir to
// the repo root and home are reported (one `# note:` line each) and never
// touched or deleted. A declined / failed prompt prints the exact
// `cd <backend dir> && belay secrets init` command and continues init; non-TTY
// runs print that exact command without invoking Belay or scanning for strays.
//
// PATH setup is confirm-gated: interactive TTY runs offer `Add yaleb to your
// PATH? [y/N]` after the secrets guidance and before the next-steps hints;
// non-interactive runs print a copy-paste-safe manual instruction instead.
// `--path` auto-yes (no prompt) and `--no-path` skip silently provide explicit
// non-interactive control. The preferred method is a ~/.local/bin/yaleb symlink
// to this package's JS entrypoint; if ~/.local/bin is not on PATH, a shell rc
// alias is the fallback. When the symlink is verified on PATH the next-steps
// hints print the short `yaleb ...` form (matching src/lib/invocation.js).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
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
  warning,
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

function homeDir() {
  return process.env.HOME || os.homedir();
}

function expandHome(value) {
  const home = homeDir();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~" + path.sep)) {
    return path.join(home, value.slice(2));
  }
  return value;
}

// Walk up from `start` looking for a .git marker (directory or worktree file).
// Returns the repo root, or null when `start` is not inside a git repo.
export function findGitRepoRoot(start) {
  let dir = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function yalebRepoRoot() {
  return findGitRepoRoot(PACKAGE_ROOT);
}

// Suggest where config.json + data/ should live:
//   - notes dir outside any git repo -> current directory
//   - notes dir inside a git repo    -> a sibling `yaleb-state` OUTSIDE that
//     repo (falling back to ~/yaleb-state when the repo sits directly under
//     home or root). Avoids landing inside an unrelated enclosing git repo.
export function suggestStateDir(notesDir, cwd = process.cwd(), home = homeDir()) {
  const resolvedCwd = path.resolve(cwd);
  const notesRoot = findGitRepoRoot(notesDir);
  if (!notesRoot) return resolvedCwd;

  const ownRoot = yalebRepoRoot();
  let parent = path.dirname(notesRoot);
  while (parent !== path.dirname(parent)) {
    const enclosing = findGitRepoRoot(parent);
    if (!enclosing || enclosing === ownRoot) {
      const candidate = path.join(parent, "yaleb-state");
      if (findGitRepoRoot(candidate) !== notesRoot) return candidate;
    }
    parent = path.dirname(parent);
  }
  return path.join(path.resolve(home), "yaleb-state");
}

// Non-null git repo root when either state path would live inside a git repo
// other than Yaleb's own checkout (the footgun guard's predicate).
export function stateInOtherGitRepo(
  stateDir,
  dataDir = stateDir,
  ownRoot = yalebRepoRoot()
) {
  for (const dir of [stateDir, dataDir]) {
    const root = findGitRepoRoot(dir);
    if (root && root !== ownRoot) return root;
  }
  return null;
}

async function ask(rl, prompt) {
  try {
    return await rl.question(prompt);
  } catch {
    return null; // stdin closed / cancelled
  }
}

// Interactive notes-dir + state-dir selection. `askQuestion` and `emit` are
// injectable so the flow can be driven by a PTY or a unit test. Returns null
// on cancelled stdin.
export async function resolveInteractiveDirs({
  cwd = process.cwd(),
  home = homeDir(),
  notesDefault = cwd,
  askQuestion,
  emit = { text, error, warning },
}) {
  let notesDir = null;
  while (notesDir === null) {
    const label =
      path.resolve(notesDefault) === path.resolve(cwd)
        ? "current directory"
        : notesDefault;
    const answer = await askQuestion(`Notes directory (your markdown files) [${label}]: `);
    if (answer === null) return null;
    const candidate = path.resolve(cwd, expandHome(String(answer).trim()) || notesDefault);
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(candidate).isDirectory();
    } catch {
      // Missing path — reported below.
    }
    if (isDirectory) {
      notesDir = candidate;
    } else {
      emit.error(`Not a directory: ${candidate} — try again`);
    }
  }

  const notesRoot = findGitRepoRoot(notesDir);
  const suggested = suggestStateDir(notesDir, cwd, home);
  const ownRoot = yalebRepoRoot();
  if (notesRoot) {
    emit.text("# config + data are derived files — keep them out of your notes' git repo");
  }

  let stateDir = null;
  while (stateDir === null) {
    const answer = await askQuestion(
      `State directory (config + data) [${suggested}]: `
    );
    if (answer === null) return null;
    const candidate = path.resolve(cwd, expandHome(String(answer).trim()) || suggested);
    const repoRoot = stateInOtherGitRepo(candidate, path.join(candidate, "data"), ownRoot);
    if (!repoRoot) {
      stateDir = candidate;
      break;
    }
    emit.warning(
      `derived files (config.json, data/, .belay-secrets) inside git repo ${repoRoot} ` +
        `would create churn in that repo's backups`
    );
    const confirm = await askQuestion("keep this location? [y/N] ");
    if (confirm === null) return null;
    if (isYesAnswer(confirm)) stateDir = candidate;
    // Otherwise re-prompt Prompt 2; the suggestion stays available.
  }

  return { notesDir, stateDir, suggested, notesRoot };
}

// Absolute path to this package's executable JS entrypoint, independent of how
// the current process was launched (direct `node bin/yaleb.js` or a symlink).
function absBinPath() {
  const argv1 = typeof process.argv[1] === "string" ? process.argv[1] : "";
  if (/\.(?:m?js|cjs)$/i.test(path.basename(argv1))) return path.resolve(argv1);
  return path.join(PACKAGE_ROOT, "bin", "yaleb.js");
}

// Parse PATH for <home>/.local/bin in `~` form or any resolved/realpathed form.
export function localBinOnPath(envPath = process.env.PATH || "", home = homeDir()) {
  const localBin = path.join(home, ".local", "bin");
  const target = path.resolve(localBin);
  let realTarget = null;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    // Directory may not exist yet; raw resolution still applies.
  }
  return String(envPath)
    .split(path.delimiter)
    .filter(Boolean)
    .some((entry) => {
      if (entry === "~/.local/bin" || entry === "~" + path.sep + ".local" + path.sep + "bin") {
        return true;
      }
      const expanded = expandHome(entry);
      if (expanded === localBin) return true;
      const resolved = path.resolve(expanded);
      if (resolved === target) return true;
      if (realTarget) {
        try {
          return fs.realpathSync(resolved) === realTarget;
        } catch {
          return false;
        }
      }
      return false;
    });
}

// Interactive confirm: y/yes (case-insensitive); anything else is a skip.
export function isYesAnswer(answer) {
  return /^(?:y|yes)$/i.test(String(answer || "").trim());
}

// $SHELL decides which rc file gets the fallback alias (~/.zshrc for zsh,
// ~/.bashrc otherwise).
export function shellRcPath(home = homeDir(), shell = process.env.SHELL || "") {
  return path.join(home, path.basename(shell) === "zsh" ? ".zshrc" : ".bashrc");
}

export function manualPathInstruction(absBin = absBinPath()) {
  return `# add to PATH manually: ln -s ${shellQuote(absBin)} ~/.local/bin/yaleb   (or: npm link)`;
}

// Exact cwd-sensitive command for provisioning the per-user secrets store where
// the backend program's baseDir will resolve it. `belay secrets init` creates
// `.belay-secrets` at the nearest ancestor with a .belay-policy, .belay-audit,
// or .git marker (else the cwd) — the same resolution `belay run` uses from
// dirname(program). Copy-paste-safe: bare command, shell-quoted cwd.
export function manualSecretsInstruction(backendDir, belayBin = "belay") {
  return `cd ${shellQuote(backendDir)} && ${shellQuote(belayBin)} secrets init`;
}

// Secrets guidance for --json reports (always non-TTY: init never runs the
// interactive passphrase prompt itself).
export function secretsGuidance(backendDir, belayBin = "belay") {
  return (
    `Run ${manualSecretsInstruction(backendDir, belayBin)} once (fields-only ` +
    "seal key for records.owner_note). On a headless host, set " +
    "config.belay_secrets_key_file to a 0600 passphrase file; do not commit it."
  );
}

const SECRETS_STORE_NAME = ".belay-secrets";

// Path of the secrets store owned by the backend program's baseDir.
export function secretsStorePath(backendDir) {
  return path.join(backendDir, SECRETS_STORE_NAME);
}

// Parent-directory walk (backend dir → repo root → home) for unrelated stores.
// Stat only: never read, rename, overwrite, or delete any stray store.
export function findStraySecretsStores(backendDir, home = homeDir()) {
  const activeDir = path.resolve(backendDir);
  const stopAt = path.resolve(home);
  const strays = [];
  let dir = path.dirname(activeDir);
  while (dir !== path.dirname(dir)) {
    const candidate = path.join(dir, SECRETS_STORE_NAME);
    try {
      if (fs.statSync(candidate)) strays.push(candidate);
    } catch {
      // Absent or unreadable: not our store to diagnose.
    }
    if (dir === stopAt) break;
    dir = path.dirname(dir);
  }
  return strays;
}

// One copy-paste-safe awareness line per stray store, naming the active path.
export function straySecretsNote(strayPath, backendDir) {
  return (
    `# note: an unrelated ${SECRETS_STORE_NAME} exists at ${strayPath} — ` +
    `the backend uses ${secretsStorePath(backendDir)}`
  );
}

// TTY-only: let Belay own the interactive passphrase prompt with inherited
// stdio, from the backend program's directory. Ignore SIGINT in the parent so
// Ctrl-C at the prompt reaches only the child and init can print the manual
// instruction and continue (build --apply fails closed later if skipped).
function provisionSecrets(belayBin, backendDir) {
  const ignoreSigint = () => {};
  process.on("SIGINT", ignoreSigint);
  try {
    const child = spawnSync(belayBin, ["secrets", "init"], {
      cwd: backendDir,
      stdio: "inherit",
    });
    if (child.error) return { ok: false, error: child.error.message };
    return { ok: child.status === 0, status: child.status, signal: child.signal };
  } finally {
    process.off("SIGINT", ignoreSigint);
  }
}

// Interactive TTY secrets decision, injectable for unit tests. An existing
// backend store short-circuits before any belay spawn; otherwise Belay runs
// `secrets init` in the backend dir. Parent-walk strays are reported only.
export function planInteractiveSecrets({
  belayBin = "belay",
  backendDir,
  home = homeDir(),
  storeExists = (p) => fs.existsSync(p),
  spawnSecrets = provisionSecrets,
}) {
  const storePath = secretsStorePath(backendDir);
  const notes = findStraySecretsStores(backendDir, home).map((stray) =>
    straySecretsNote(stray, backendDir)
  );
  const manual = manualSecretsInstruction(backendDir, belayBin);

  if (storeExists(storePath)) {
    return { status: "already-initialized", storePath, notes, manual, spawned: false };
  }

  const result = spawnSecrets(belayBin, backendDir);
  if (result.ok) {
    return { status: "created", storePath, notes, manual, spawned: true, result };
  }
  const reason = result.error || `exit ${result.status ?? result.signal}`;
  return {
    status: "failed",
    storePath,
    notes,
    manual,
    spawned: true,
    result,
    warningText:
      `belay secrets init did not complete (${reason}); secrets are required for ` +
      "build --apply — provision the store with the command below",
  };
}

function removalNote(rcDisplay = "<rc>") {
  return `# to undo: rm ~/.local/bin/yaleb (or remove the alias line from ${rcDisplay})`;
}

function setupSymlink(absBin, localBinDir, emit) {
  const linkPath = path.join(localBinDir, "yaleb");
  const commandLine = `ln -s ${shellQuote(absBin)} ~/.local/bin/yaleb`;
  emit.hintComment(commandLine);

  let status;
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() && fs.readlinkSync(linkPath) === absBin) {
      status = "already-linked";
    } else {
      return { status: "conflict", linkPath, commandLine, onPath: false };
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      return { status: "conflict", linkPath, commandLine, onPath: false };
    }
    fs.mkdirSync(localBinDir, { recursive: true });
    fs.symlinkSync(absBin, linkPath, "file");
    status = "linked";
  }

  return { status, linkPath, commandLine, onPath: localBinOnPath() };
}

function setupAlias(absBin, rcPath, rcDisplay, emit) {
  const aliasLine = `alias yaleb='${absBin.replace(/'/g, "'\\''")}'`;
  emit.hintCommand(aliasLine);

  let content = "";
  try {
    content = fs.readFileSync(rcPath, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  const alreadyPresent = content.split(/\r?\n/).some((line) => line.trim() === aliasLine);
  if (alreadyPresent) {
    emit.text(`alias already in ${rcDisplay} — run: source ${rcDisplay} (or open a new shell)`);
    return { aliasLine, rcPath, appended: false };
  }

  const prefix = content && !content.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(rcPath, `${prefix}${aliasLine}\n`, "utf8");
  emit.text(`added alias to ${rcDisplay} — run: source ${rcDisplay} (or open a new shell)`);
  return { aliasLine, rcPath, appended: true };
}

async function setupPath({ mode, absBin, quiet = false, rl = null }) {
  const emit = quiet
    ? { text() {}, hintCommand() {}, hintComment() {}, success() {}, warning() {} }
    : { text, hintCommand, hintComment, success, warning };

  if (mode === "skip") return { attempted: false, succeeded: false };
  if (mode === "manual") {
    emit.text(manualPathInstruction(absBin));
    return { attempted: false, succeeded: false };
  }

  if (mode === "prompt") {
    const ownRl = !rl;
    const line = rl || readline.createInterface({ input: process.stdin, output: process.stdout });
    let answer = "";
    try {
      answer = await line.question("Add yaleb to your PATH? [y/N] ");
    } catch {
      answer = "";
    } finally {
      if (ownRl) line.close();
    }
    if (!isYesAnswer(answer)) {
      emit.text(manualPathInstruction(absBin));
      return { attempted: false, succeeded: false };
    }
  }

  const home = homeDir();
  const localBinDir = path.join(home, ".local", "bin");
  const rcPath = shellRcPath(home);
  const rcDisplay = `~/${path.basename(rcPath)}`;

  const symlink = setupSymlink(absBin, localBinDir, emit);
  if (symlink.status === "already-linked") {
    emit.text(`already linked: ~/.local/bin/yaleb -> ${absBin}`);
  } else if (symlink.status === "conflict") {
    emit.warning("~/.local/bin/yaleb already exists and points elsewhere; leaving it untouched");
  }

  if (symlink.status !== "conflict" && symlink.onPath) {
    emit.success("yaleb is now on PATH — try: yaleb --version");
    emit.hintComment("future inits will print short 'yaleb ...' hints (see src/lib/invocation.js)");
    emit.text(removalNote());
    return {
      attempted: true,
      succeeded: true,
      method: "symlink",
      status: symlink.status,
      on_path: true,
    };
  }

  if (symlink.status !== "conflict") {
    emit.hintComment("~/.local/bin is not on PATH; adding a shell alias instead");
  }
  const alias = setupAlias(absBin, rcPath, rcDisplay, emit);
  emit.text(removalNote(rcDisplay));
  return {
    attempted: true,
    succeeded: false,
    method: "alias",
    status: symlink.status,
    on_path: symlink.onPath,
    alias_appended: alias.appended,
  };
}

export async function init(args) {
  const parsed = parseArgs(args, {
    flags: {
      "notes-dir": { kind: "value" },
      "data-dir": { kind: "value" },
      json: { kind: "bool" },
      path: { kind: "bool" },
      "no-path": { kind: "bool" },
      help: { kind: "bool" },
    },
  });

  if (parsed.help) {
    text(`
  ${CYAN}yaleb init${RESET} [dir] [--notes-dir <path>] [--data-dir <path>] [--json] [--path] [--no-path]

  Interactive (TTY): prompt for the notes directory and where config + data
  live. If the notes dir is inside a git repo, suggest a state dir OUTSIDE it
  (derived files inside the notes' git repo churn its backups) and require an
  explicit confirm to keep an in-repo location.
  Non-interactive (no TTY, --json, or --data-dir): no prompts — flags win;
  [dir] (default cwd) holds config.json + data/, and the outside-repo
  suggestions are skipped (an in-repo location only prints a warning).
  --notes-dir   Vault root to index (default: [dir] or cwd / prompt)
  --data-dir    Derived index directory (default: <state dir>/data)
  --json        Emit a JSON report (never prompts)
  --path        Add yaleb to PATH without prompting (~/.local/bin symlink, rc alias fallback)
  --no-path     Skip PATH setup silently
`);
    return;
  }

  const usage = "Usage: yaleb init [dir] [--notes-dir <path>] [--data-dir <path>] [--json] [--path] [--no-path]";
  if (parsed._positionals.length > 1) {
    error(usage);
    process.exitCode = 1;
    return;
  }

  const useJson = Boolean(parsed.json);
  const cwd = process.cwd();
  const ownRoot = yalebRepoRoot();
  const interactive = Boolean(process.stdin.isTTY && !useJson && !parsed["data-dir"]);
  let rl = null;

  try {
    let targetDir = path.resolve(parsed._positionals[0] || cwd);
    let dataDir = parsed["data-dir"]
      ? path.resolve(targetDir, parsed["data-dir"])
      : path.join(targetDir, "data");
    let notesDir = parsed["notes-dir"] ? path.resolve(targetDir, parsed["notes-dir"]) : targetDir;

    if (interactive) {
      rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const notesDefault = parsed["notes-dir"]
        ? notesDir
        : parsed._positionals[0]
          ? targetDir
          : cwd;
      const dirs = await resolveInteractiveDirs({
        cwd,
        notesDefault,
        askQuestion: (prompt) => ask(rl, prompt),
        emit: { text, error, warning },
      });
      if (!dirs) {
        error("init cancelled (stdin closed)");
        process.exitCode = 1;
        return;
      }
      notesDir = dirs.notesDir;
      targetDir = dirs.stateDir;
      dataDir = path.join(targetDir, "data");
    } else {
      const repoRoot = stateInOtherGitRepo(targetDir, dataDir, ownRoot);
      if (repoRoot) {
        warning(
          `derived files (config.json, data/, .belay-secrets) inside git repo ${repoRoot} ` +
            `would create churn in that repo's backups; prefer a state dir outside it`
        );
      }
    }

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

    const backendDir = path.dirname(config.program);
    const belayBin = config.belay_bin || "belay";
    const manualSecrets = manualSecretsInstruction(backendDir, belayBin);

    if (useJson) {
      const pathMode = parsed["no-path"] ? "skip" : parsed.path ? "yes" : "skip";
      const pathResult = await setupPath({ mode: pathMode, absBin: absBinPath(), quiet: true });
      // Exact invocation form that works in this process's setup, unless PATH
      // setup just verified the short form (see src/lib/invocation.js).
      const cli = pathResult.succeeded ? "yaleb" : cliInvocation();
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

      json({
        success: belayOnPath,
        version: VERSION,
        config: configPath,
        config_data: config,
        data_dir: dataDir,
        belay_on_path: belayOnPath,
        belay_db_on_path: belayDbOnPath,
        go_on_path: goOnPath,
        path_setup: pathResult,
        ...(belayOnPath
          ? {
              secrets: secretsGuidance(backendDir, belayBin),
              next_steps: nextSteps.map((s) => s.command),
            }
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
    let secrets = null;
    if (interactive) {
      // Release readline before inheriting stdio: Belay reads the passphrase
      // from /dev/tty, and an active readline on stdin would race those bytes.
      if (rl) {
        rl.close();
        rl = null;
      }
      secrets = planInteractiveSecrets({ belayBin, backendDir });
      if (secrets.status === "already-initialized") {
        text(`✓ secrets store already initialized at ${secrets.storePath}`);
      }
      if (secrets.warningText) warning(secrets.warningText);
    }

    hintSection("Secrets setup");
    // Notes already carry the `# ` comment prefix (copy-paste-safe).
    for (const note of secrets?.notes ?? []) text(note);
    if (interactive) {
      if (secrets.status === "already-initialized") {
        hintComment(
          "build prompts for this store's passphrase (or uses config.belay_secrets_key_file)"
        );
      } else if (secrets.status === "created") {
        hintComment("secrets store ready during init");
      } else {
        hintComment(
          "run once (fields-only seal key for records.owner_note), from the backend program's directory:"
        );
        hintCommand(secrets.manual);
      }
    } else {
      hintComment(
        "run once (fields-only seal key for records.owner_note), from the backend program's directory:"
      );
      hintCommand(manualSecrets);
    }
    hintComment(
      "on a headless host, set config.belay_secrets_key_file to a 0600 passphrase file; do not commit it."
    );

    const pathMode = parsed["no-path"]
      ? "skip"
      : parsed.path
        ? "yes"
        : process.stdin.isTTY
          ? "prompt"
          : "manual";
    const pathResult = await setupPath({ mode: pathMode, absBin: absBinPath(), rl: null });

    // Use the exact invocation form that works in this process's setup (see
    // src/lib/invocation.js), or the short form when PATH setup succeeded:
    // ~/.local/bin/yaleb is genuinely on PATH, so `yaleb` is runnable.
    const cli = pathResult.succeeded ? "yaleb" : cliInvocation();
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

    hintSection("Next steps");
    printHints(nextSteps);
  } finally {
    if (rl) rl.close();
  }
}
