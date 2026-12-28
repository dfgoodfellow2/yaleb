// End-to-end + unit tests for the yaleb CLI.
//
// Layers:
//   1. pure-function tests for the search/digest helpers (src/lib/searchlib.js,
//      src/commands/yaleb.js)
//   2. CLI tests that spawn `node bin/yaleb.js` with throwaway configs and the
//      synthetic fixture vault under tests/golden/extract/fixture, exercising
//      init, build dry-run sentinel + guard behavior, config resolution,
//      staleness signaling, and the surface management commands.
//
// Every fixture is created by makeVault()/makeConfigDir() and removed by
// t.after(), so a failed assertion never leaves a temp directory behind.
// No personal vault, real index, or secrets store is ever touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  snippet,
  scoreRow,
  rankRows,
  asciiLower,
  discoverConfig,
  PACKAGE_ROOT,
  VERSION,
} from "../src/commands/yaleb.js";
import { asciiLower as libAsciiLower } from "../src/lib/searchlib.js";
import { binaryAvailable, vaultFreshness } from "../src/commands/yaleb.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.join(HERE, "..", "bin", "yaleb.js");
const PTY_RUNNER = path.join(HERE, "helpers", "pty_runner.py");
const FIXTURE_ROOT = path.join(HERE, "golden", "extract", "fixture");
const LEDGER_REL = "personal/systems/agent-findings.md";
const TMP_BASE = "/tmp/opencode";

// Run the CLI as a real child process so env handling, exit codes, and JSON
// output are all covered. Never rejects: non-zero exits are returned as data.
// `env` overrides individual variables on top of the inherited environment.
function runCli(args, { env = {}, cwd = undefined } = {}) {
  return new Promise((resolve) => {
    execFile(
      "node",
      [CLI_BIN, ...args],
      { cwd, env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        resolve({
          code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout,
          stderr,
          error: err || null,
        });
      }
    );
  });
}

function parseJson(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `${label}: CLI did not emit parseable JSON\n` +
        `exit=${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }
}

async function baseDir() {
  try {
    await fs.mkdir(TMP_BASE, { recursive: true });
    return TMP_BASE;
  } catch {
    return os.tmpdir();
  }
}

async function makeDir(t, prefix) {
  const root = await fs.mkdtemp(path.join(await baseDir(), prefix));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

// files: { "relative/path.md": "content" }; dirs: ["empty/directory", ...]
async function makeVault(t, files = {}, dirs = []) {
  const root = await makeDir(t, "yaleb-vault-");
  for (const dir of dirs) await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  return root;
}

// Drive a real CLI on a PTY (readline prompts + belay's /dev/tty passphrase
// prompt) using the Python pty helper. Answers are sent when their prompt
// substring appears in the stripped terminal output.
function runPty(argv, { cwd, env = {}, expect = [], timeout = 30 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [PTY_RUNNER], {
      cwd: HERE,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`pty runner exited ${code}: ${stderr}`));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`pty runner emitted invalid JSON: ${stdout}\n${stderr}`));
      }
    });
    child.stdin.end(JSON.stringify({ argv, cwd, env, expect, timeout }));
  });
}

// Isolated checkout copy for interactive secrets tests: PACKAGE_ROOT follows
// the copied src/, so `<sandbox>/backend` is the backend dir without ever
// touching the real checkout's stores or PATH symlink. No .git / .belay-audit
// markers are copied, so `belay secrets init` creates the store at cwd.
async function makeInitSandbox(t) {
  const root = await makeDir(t, "yaleb-init-pty-");
  const home = path.join(root, "home");
  // Mirror the real layout: HOME → yaleb checkout → backend, so the parent
  // walk visits repo root then home (backend → repo root → home).
  const sandbox = path.join(home, "yaleb");
  const notes = path.join(root, "notes");
  const state = path.join(root, "state");
  for (const dir of [home, sandbox, notes, state]) {
    await fs.mkdir(dir, { recursive: true });
  }
  for (const rel of ["package.json", "bin", "src", "backend", "synonyms.json"]) {
    await fs.cp(path.join(PACKAGE_ROOT, rel), path.join(sandbox, rel), { recursive: true });
  }
  return { root, home, sandbox, notes, state, backendDir: path.join(sandbox, "backend") };
}

const ENV_CONFIRM = "Set YALEB_CONFIG in your shell rc so every yaleb command finds this config?";

function initPtyExpect(notes, state, passphrase = null, findingsReply = "") {
  const expect = [
    { prompt: "Notes directory (your markdown files) [", reply: notes },
    { prompt: "State directory (config + data) [", reply: state },
    {
      prompt: "Findings ledger file (optional, relative to notes dir, enter to skip):",
      reply: findingsReply,
    },
  ];
  if (passphrase !== null) {
    expect.push(
      { prompt: "New passphrase: ", reply: passphrase },
      { prompt: "Confirm passphrase: ", reply: passphrase }
    );
  }
  // Decline YALEB_CONFIG persistence and the optional first build (secrets-only PTY tests).
  expect.push({ prompt: ENV_CONFIRM, reply: "n" });
  expect.push({ prompt: "Build the index now? [y/N] ", reply: "n" });
  return expect;
}

function secretsHintBlock(output) {
  const lines = output.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("# Secrets setup (safe to paste):"));
  assert.notEqual(start, -1, "secrets setup hint block present");
  // The secrets block ends where interactive init moves on to PATH / env setup /
  // the optional build step, or where Next steps begins in non-TTY runs.
  const end = lines.findIndex(
    (line, i) =>
      i > start &&
      (line.startsWith("# Next steps (safe to paste):") ||
        line.startsWith("Add yaleb to your PATH?") ||
        line.startsWith(ENV_CONFIRM) ||
        line.startsWith("# add YALEB_CONFIG manually:") ||
        line.startsWith("# about to index "))
  );
  return lines.slice(start, end === -1 ? undefined : end).filter((line) => line.trim() !== "");
}

async function readConfig(configPath) {
  return JSON.parse(await fs.readFile(configPath, "utf8"));
}

async function makeConfigDir(t, overrides = {}) {
  const dir = await makeDir(t, "yaleb-cfg-");
  const configPath = path.join(dir, "config.json");
  const config = {
    brain_root: FIXTURE_ROOT,
    findings_file: path.join(FIXTURE_ROOT, LEDGER_REL),
    program: path.join(PACKAGE_ROOT, "backend", "records.belay"),
    db_path: "data/index.db",
    ingest_jsonl: "data/records.jsonl",
    index_surfaces: [],
    synonyms_file: path.join(PACKAGE_ROOT, "synonyms.json"),
    belay_bin: "belay",
    belay_db_bin: "belay-db",
    custom_key: "preserve-me",
    ...overrides,
  };
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  return { dir, configPath, config };
}

// ---------------------------------------------------------------------------
// 1. Pure helper parity (no belay spawn)
// ---------------------------------------------------------------------------

test("yaleb snippet collapses newlines, trims, and clips at ~200 chars", () => {
  assert.equal(snippet("single line"), "single line");
  assert.equal(snippet("  padded  \n\n body  "), "padded body");
  assert.equal(snippet("a\nb\nc"), "a b c");
  assert.equal(snippet("x".repeat(250)), `${"x".repeat(200)}\u2026`);
  assert.equal(snippet(""), "");
  assert.equal(snippet(null), "");
});

test("yaleb scoreRow weights key > topic > summary > text", () => {
  const q = "belay";
  const keyHit = { key: "belay/index.md#note", topic: "x", text: "y" };
  const topicHit = { key: "a.md#note", topic: "belay", text: "y" };
  const summaryHit = { key: "a.md#note", topic: "x", summary: "belay", text: "y" };
  const textHit = { key: "a.md#note", topic: "x", text: "mentions belay" };
  assert.equal(scoreRow(keyHit, q), 4);
  assert.equal(scoreRow(topicHit, q), 3);
  assert.equal(scoreRow(summaryHit, q), 2);
  assert.equal(scoreRow(textHit, q), 1);
  // ASCII-only fold, mirroring Belay's String.lower.
  assert.equal(scoreRow({ key: "BELAY/index.md", topic: "", text: "" }, q), 4);
  assert.equal(scoreRow(textHit, ""), 0);
});

test("yaleb rankRows orders by field weight, then recency, then shorter key", () => {
  const q = "belay";
  const ranked = rankRows(
    [
      { key: "long-text-hit.md#a", topic: "x", date: "2026-12-20", text: "belay" },
      { key: "k.md#b", topic: "belay", date: "", text: "" },
      { key: "belay/index.md#c", topic: "x", date: "2026-12-01", text: "" },
    ],
    q
  );
  assert.deepEqual(ranked.map((r) => r.key), [
    "belay/index.md#c",
    "k.md#b",
    "long-text-hit.md#a",
  ]);

  const dated = rankRows(
    [
      { key: "old.md#x", topic: "x", date: "2026-12-01", text: "belay" },
      { key: "new.md#x", topic: "x", date: "2026-12-20", text: "belay" },
    ],
    q
  );
  assert.deepEqual(dated.map((r) => r.key), ["new.md#x", "old.md#x"]);

  const shorted = rankRows(
    [
      { key: "a-longer-key.md#x", topic: "x", date: "2026-12-20", text: "belay" },
      { key: "short.md#x", topic: "x", date: "2026-12-20", text: "belay" },
    ],
    q
  );
  assert.deepEqual(shorted.map((r) => r.key), ["short.md#x", "a-longer-key.md#x"]);
});

test("yaleb asciiLower folds A-Z only (non-ASCII passes through)", () => {
  assert.equal(asciiLower("Vault-INDEX"), "vault-index");
  assert.equal(asciiLower("Example note \u2014 seed"), "example note \u2014 seed");
  assert.equal(asciiLower, libAsciiLower);
  assert.equal(VERSION, "1.0.0");
});

// ---------------------------------------------------------------------------
// 2. Help, version, and dispatch diagnostics
// ---------------------------------------------------------------------------

test("yaleb --help, help surface, --version, and unknown command", async (t) => {
  const vault = await makeVault(t);
  const help = await runCli(["--help"], { env: { BRAIN_ROOT: vault } });
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /yaleb <command>/);
  assert.match(help.stdout, /init \[dir\]/);
  assert.match(help.stdout, /--path/);
  assert.match(help.stdout, /--no-path/);
  assert.match(help.stdout, /surface <sub>/);

  // Full help (yaleb help init / yaleb --help on a verb) documents the ladder
  // and the init --env/--no-env flags.
  const fullHelp = await runCli(["help", "init"], { env: { BRAIN_ROOT: vault } });
  assert.equal(fullHelp.code, 0, fullHelp.stderr);
  assert.match(fullHelp.stdout, /--env\s+With init: persist YALEB_CONFIG/);
  assert.match(fullHelp.stdout, /--no-env\s+With init: skip YALEB_CONFIG/);
  assert.match(fullHelp.stdout, /\.\/config\.json \(current directory\)/);
  assert.match(fullHelp.stdout, /Walk up parent directories for config\.json/);

  const initHelp = await runCli(["init", "--help"]);
  assert.equal(initHelp.code, 0, initHelp.stderr);
  assert.match(initHelp.stdout, /--path\s+Add yaleb to PATH without prompting/);
  assert.match(initHelp.stdout, /--no-path\s+Skip PATH setup silently/);
  assert.match(initHelp.stdout, /--env\s+Set YALEB_CONFIG in the shell rc without prompting/);
  assert.match(initHelp.stdout, /--no-env\s+Skip YALEB_CONFIG rc setup silently/);

  const version = await runCli(["--version"], { env: { BRAIN_ROOT: vault } });
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.stdout.trim(), `yaleb v${VERSION}`);

  const surfaceHelp = await runCli(["help", "surface"], { env: { BRAIN_ROOT: vault } });
  assert.equal(surfaceHelp.code, 0, surfaceHelp.stderr);
  assert.match(surfaceHelp.stdout, /yaleb surface add \[dir\]/);

  const detail = await runCli(["surface", "--help"], { env: { BRAIN_ROOT: vault } });
  assert.equal(detail.code, 0, detail.stderr);
  assert.equal(detail.stdout, surfaceHelp.stdout);

  const unknown = await runCli(["bogus"], { env: { BRAIN_ROOT: vault } });
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /Unknown command: "bogus"/);
});

// ---------------------------------------------------------------------------
// 3. yaleb init — onboarding writes config.json + data/
// ---------------------------------------------------------------------------

test("yaleb init creates config + data and points at the installed package", async (t) => {
  const root = await makeDir(t, "yaleb-init-");
  const target = path.join(root, "setup");
  const result = await runCli(["init", target, "--json"]);
  assert.equal(result.code, 0, `unexpected exit ${result.code}\n${result.stderr}`);
  const report = parseJson(result, "init --json");
  assert.equal(report.success, true);
  assert.equal(report.config, path.join(target, "config.json"));
  assert.equal(report.data_dir, path.join(target, "data"));
  assert.equal(report.config_data.brain_root, target);
  assert.equal(report.config_data.program, path.join(PACKAGE_ROOT, "backend", "records.belay"));
  assert.equal(report.config_data.synonyms_file, path.join(PACKAGE_ROOT, "synonyms.json"));
  assert.equal(report.config_data.belay_bin, "belay");
  assert.equal(report.config_data.belay_db_bin, "belay-db");
  assert.ok(Array.isArray(report.next_steps) && report.next_steps.length > 0);
  assert.ok(report.secrets.includes("belay secrets init"));
  assert.equal("findings_file" in report.config_data, false, "no ledger in an empty vault");
  assert.match(result.stderr, /^# no findings ledger detected — set config\.findings_file to index one$/m);
  assert.equal((await fs.stat(report.data_dir)).isDirectory(), true);
  assert.deepEqual(await readConfig(report.config), report.config_data);
});

test("yaleb init auto-detects the fixture findings ledger and extracts golden counts", async (t) => {
  const root = await makeDir(t, "yaleb-init-findings-");
  const target = path.join(root, "state");
  const result = await runCli(["init", target, "--notes-dir", FIXTURE_ROOT, "--json"]);
  assert.equal(result.code, 0, `unexpected exit ${result.code}\n${result.stderr}`);
  const report = parseJson(result, "init --json findings");
  assert.equal(report.config_data.findings_file, LEDGER_REL, "brain_root-relative ledger auto-detected");
  assert.equal((await readConfig(report.config)).findings_file, LEDGER_REL);
  assert.equal(result.stderr.trim(), "", "non-TTY detection is silent");

  const { extract, serialize } = await import("../src/lib/extract.js");
  const extracted = await extract({
    brain_root: report.config_data.brain_root,
    findings_file: report.config_data.findings_file,
  });
  assert.equal(extracted.records.length, 23, "golden records count");
  assert.equal(extracted.links.length, 4, "golden links count");
  assert.equal(extracted.sessions.length, 1, "golden sessions count");
  assert.equal(
    serialize(extracted.records),
    await fs.readFile(path.join(HERE, "golden", "extract", "records.jsonl"), "utf8"),
    "serialized records byte-match the golden"
  );
  const goldenLedger = (
    await fs.readFile(path.join(HERE, "golden", "extract", "records.jsonl"), "utf8")
  )
    .trim()
    .split("\n")
    .filter((line) => JSON.parse(line).source_path === LEDGER_REL);
  assert.equal(goldenLedger.length, 3, "golden ledger entries");
  const ledgerLines = serialize(
    extracted.records.filter((row) => row.source_path === LEDGER_REL)
  )
    .trim()
    .split("\n");
  assert.deepEqual(ledgerLines, goldenLedger, "ledger records match the goldens");

  // The CLI resolves brain_root-relative findings_file against brain_root even
  // when config.json lives in a separate state dir outside the vault.
  const build = await runCli(["build", "--config", report.config, "--json"]);
  assert.equal(build.code, 0, `build dry-run failed: ${build.stderr}`);
  assert.deepEqual(parseJson(build, "build with init config").counts, {
    records: 23,
    links: 4,
    sessions: 1,
  });
});

test("yaleb init without a findings ledger omits the key and prints a stderr note", async (t) => {
  const vault = await makeVault(t, { "projects/demo/alpha.md": "# Alpha\n" });
  const root = await makeDir(t, "yaleb-init-no-findings-");
  const target = path.join(root, "state");
  const NOTE = "# no findings ledger detected — set config.findings_file to index one";

  const asJson = await runCli(["init", target, "--notes-dir", vault, "--json"]);
  assert.equal(asJson.code, 0, asJson.stderr);
  const report = parseJson(asJson, "init --json without findings");
  assert.equal("findings_file" in report.config_data, false, "key omitted");
  assert.equal("findings_file" in (await readConfig(report.config)), false);
  assert.ok(asJson.stderr.split(/\r?\n/).includes(NOTE), `exact stderr note: ${asJson.stderr}`);

  const human = await runCli(["init", target, "--notes-dir", vault, "--no-path"]);
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stderr.split(/\r?\n/).includes(NOTE), `exact stderr note: ${human.stderr}`);
  assert.equal("findings_file" in (await readConfig(report.config)), false);
});

test("init findings helpers: default detection, interactive validation and skip", async (t) => {
  const { DEFAULT_FINDINGS_REL, detectFindingsFile, resolveInteractiveFindings } =
    await import("../src/commands/init.js");
  assert.equal(DEFAULT_FINDINGS_REL, "personal/systems/agent-findings.md");

  const detectedVault = await makeVault(t, { [DEFAULT_FINDINGS_REL]: "# Findings\n" });
  assert.equal(detectFindingsFile(detectedVault), DEFAULT_FINDINGS_REL);
  const emitted = { success: [], error: [] };
  const emit = {
    success: (m) => emitted.success.push(m),
    error: (m) => emitted.error.push(m),
  };
  const detected = await resolveInteractiveFindings({
    notesDir: detectedVault,
    askQuestion: async () => {
      throw new Error("should not prompt when the default ledger exists");
    },
    emit,
  });
  assert.equal(detected.findingsFile, DEFAULT_FINDINGS_REL);
  assert.deepEqual(emitted.success, [`findings ledger detected: ${DEFAULT_FINDINGS_REL}`]);

  const customVault = await makeVault(t, { "other/ledger.md": "# Other\n" });
  assert.equal(detectFindingsFile(customVault), null);
  const prompts = [];
  const answers = ["missing.md", "other/ledger.md"];
  const custom = await resolveInteractiveFindings({
    notesDir: customVault,
    askQuestion: async (prompt) => {
      prompts.push(prompt);
      return answers.shift() ?? "";
    },
    emit,
  });
  assert.equal(custom.findingsFile, "other/ledger.md");
  assert.equal(
    prompts[0],
    "Findings ledger file (optional, relative to notes dir, enter to skip): "
  );
  assert.equal(emitted.error.length, 1, "missing path triggers a re-prompt");

  const skipped = await resolveInteractiveFindings({
    notesDir: customVault,
    askQuestion: async () => "",
    emit,
  });
  assert.equal(skipped.findingsFile, null);
  const cancelled = await resolveInteractiveFindings({
    notesDir: customVault,
    askQuestion: async () => null,
    emit,
  });
  assert.equal(cancelled.cancelled, true);
});

test("yaleb init non-TTY prints the exact cwd-sensitive secrets command (no store created)", async (t) => {
  const root = await makeDir(t, "yaleb-init-secrets-");
  const target = path.join(root, "setup");
  const backendDir = path.join(PACKAGE_ROOT, "backend");
  const manual = `cd ${backendDir} && belay secrets init`;

  const human = await runCli(["init", target, "--no-path"], { cwd: root });
  assert.equal(human.code, 0, `unexpected exit ${human.code}\n${human.stderr}`);
  const lines = human.stdout.split("\n");
  const start = lines.findIndex((line) => line.startsWith("# Secrets setup (safe to paste):"));
  assert.notEqual(start, -1, "secrets setup hint block present");
  const block = lines.slice(start).filter((line) => line.trim() !== "");
  assert.ok(!block.some((line) => line.includes("•")), "no bullet-prefixed hint lines");
  assert.ok(!block.some((line) => /^\s/.test(line)), "no indented hint lines");
  assert.ok(block.includes(manual), `exact copy-paste command present: ${block.join("\n")}`);
  assert.ok(block.some((line) => line.includes("belay_secrets_key_file")), "headless note kept");
  assert.doesNotMatch(human.stdout, /New passphrase:|Confirm passphrase:/, "non-TTY never prompts");

  const asJson = await runCli(["init", target, "--json"], { cwd: root });
  assert.equal(asJson.code, 0, asJson.stderr);
  const report = parseJson(asJson, "init --json secrets");
  assert.ok(report.secrets.includes(manual), `json guidance names exact cwd: ${report.secrets}`);
  assert.ok(report.secrets.includes("belay_secrets_key_file"), "headless note kept in json");
});

test("yaleb init secrets: pre-existing backend store skips re-init (unit + PTY)", async (t) => {
  const { planInteractiveSecrets, secretsStorePath } = await import("../src/commands/init.js");
  const box = await makeInitSandbox(t);
  const storePath = secretsStorePath(box.backendDir);
  const sentinel = "EXISTING-BACKEND-STORE-DO-NOT-REINIT\n";
  await fs.writeFile(storePath, sentinel, "utf8");

  let spawnCalls = 0;
  const plan = planInteractiveSecrets({
    belayBin: "belay",
    backendDir: box.backendDir,
    home: box.home,
    spawnSecrets: () => {
      spawnCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(plan.status, "already-initialized");
  assert.equal(plan.spawned, false);
  assert.equal(spawnCalls, 0, "no belay secrets init when the backend store exists");
  assert.equal(plan.storePath, storePath);

  const result = await runPty(
    ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"],
    {
      cwd: box.sandbox,
      env: { HOME: box.home, FORCE_COLOR: "0" },
      expect: initPtyExpect(box.notes, box.state),
    }
  );
  assert.equal(result.status, 0, `init failed:\n${result.output}`);
  assert.equal(result.timed_out, false, `init timed out:\n${result.output}`);
  assert.ok(
    result.output.includes(`✓ secrets store already initialized at ${storePath}`),
    `status line missing:\n${result.output}`
  );
  assert.doesNotMatch(result.output, /New passphrase:|Confirm passphrase:|secrets store created at/);
  assert.equal(await fs.readFile(storePath, "utf8"), sentinel, "existing store was not rewritten");
  assert.equal(
    "findings_file" in (await readConfig(path.join(box.state, "config.json"))),
    false,
    "skipped optional findings prompt omits the key"
  );
  assert.doesNotMatch(result.output, /no findings ledger detected/);

  const block = secretsHintBlock(result.output);
  assert.ok(block.every((line) => line.startsWith("# ")), `hint block stays comment-only: ${block.join("\n")}`);
  assert.ok(block.some((line) => line.includes("belay_secrets_key_file")), "headless note kept");
});

test("yaleb init PTY: auto-detects the default findings ledger without prompting", async (t) => {
  const { secretsStorePath } = await import("../src/commands/init.js");
  const box = await makeInitSandbox(t);
  await fs.writeFile(secretsStorePath(box.backendDir), "EXISTING-STORE\n", "utf8");
  const ledgerRel = "personal/systems/agent-findings.md";
  const ledger = path.join(box.notes, ledgerRel);
  await fs.mkdir(path.dirname(ledger), { recursive: true });
  await fs.writeFile(ledger, "# Findings\n", "utf8");

  const result = await runPty(
    ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"],
    {
      cwd: box.sandbox,
      env: { HOME: box.home, FORCE_COLOR: "0" },
      expect: initPtyExpect(box.notes, box.state),
    }
  );
  assert.equal(result.status, 0, `init failed:\n${result.output}`);
  assert.equal(result.timed_out, false, `init timed out:\n${result.output}`);
  assert.ok(
    result.output.includes(`✓ findings ledger detected: ${ledgerRel}`),
    `detection line missing:\n${result.output}`
  );
  assert.doesNotMatch(result.output, /Findings ledger file \(optional/);
  assert.equal((await readConfig(path.join(box.state, "config.json"))).findings_file, ledgerRel);
});

test("yaleb init secrets: fresh PTY init creates the store at the backend dir", async (t) => {
  const box = await makeInitSandbox(t);
  const storePath = path.join(box.backendDir, ".belay-secrets");
  await assert.rejects(fs.stat(storePath), { code: "ENOENT" }, "fresh sandbox has no backend store");

  const result = await runPty(
    ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"],
    {
      cwd: box.sandbox,
      env: { HOME: box.home, FORCE_COLOR: "0" },
      expect: initPtyExpect(box.notes, box.state, "pty-test-passphrase"),
    }
  );
  assert.equal(result.status, 0, `init failed:\n${result.output}`);
  assert.equal(result.timed_out, false, `init timed out:\n${result.output}`);
  assert.ok(
    result.output.includes(`secrets store created at ${box.backendDir}`),
    `belay created the store from the backend dir:\n${result.output}`
  );
  assert.ok(result.output.includes("# secrets store ready during init"), result.output);
  assert.ok(result.output.includes("New passphrase:") && result.output.includes("Confirm passphrase:"),
    "interactive passphrase prompt was owned by belay");

  const store = await fs.readFile(storePath, "utf8");
  assert.ok(store.startsWith("belay-secrets"), "a real belay secrets store was created at the backend dir");
  const block = secretsHintBlock(result.output);
  assert.ok(block.every((line) => line.startsWith("# ")), `hint block stays copy-paste-safe: ${block.join("\n")}`);
});

test("yaleb init secrets: marker-bearing checkout resolves the store at the repo root", async (t) => {
  const { findStraySecretsStores, secretsStorePath } = await import("../src/commands/init.js");
  const box = await makeInitSandbox(t);
  // Real checkout layout: .belay-audit / .git at repo root, backend/ underneath.
  // Belay's StoreRoot(baseDir) walks up to that marker — so the active store is
  // <repo-root>/.belay-secrets, not <repo-root>/backend/.belay-secrets.
  await fs.writeFile(path.join(box.sandbox, ".belay-audit"), "trusted go.sqlite hash deadbeef\n", "utf8");
  const activePath = path.join(box.sandbox, ".belay-secrets");
  assert.equal(secretsStorePath(box.backendDir), activePath);
  assert.deepEqual(findStraySecretsStores(box.backendDir, box.home), [], "active root is not a stray");

  const first = await runPty(
    ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"],
    {
      cwd: box.sandbox,
      env: { HOME: box.home, FORCE_COLOR: "0" },
      expect: initPtyExpect(box.notes, box.state, "pty-test-passphrase"),
    }
  );
  assert.equal(first.status, 0, `init failed:\n${first.output}`);
  assert.ok(
    first.output.includes(`secrets store created at ${box.sandbox}`),
    `belay created the store at the marker root:\n${first.output}`
  );
  assert.ok((await fs.readFile(activePath, "utf8")).startsWith("belay-secrets"));
  await assert.rejects(fs.stat(path.join(box.backendDir, ".belay-secrets")), { code: "ENOENT" });
  assert.ok(!secretsHintBlock(first.output).some((line) => line.includes("an unrelated")),
    "active store is never reported as an unrelated stray");

  // A second TTY init must recognize the existing store and not re-run belay secrets init.
  const second = await runPty(
    ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"],
    {
      cwd: box.sandbox,
      env: { HOME: box.home, FORCE_COLOR: "0" },
      expect: initPtyExpect(box.notes, box.state),
    }
  );
  assert.equal(second.status, 0, `second init failed:\n${second.output}`);
  assert.ok(second.output.includes(`✓ secrets store already initialized at ${activePath}`));
  assert.doesNotMatch(second.output, /New passphrase:|Confirm passphrase:|secrets store created at/);
});

test("yaleb init secrets: stray parent stores are reported and never touched", async (t) => {
  const {
    findStraySecretsStores,
    straySecretsNote,
    secretsStorePath,
  } = await import("../src/commands/init.js");
  const box = await makeInitSandbox(t);
  const activePath = secretsStorePath(box.backendDir);
  const repoRootStray = path.join(box.sandbox, ".belay-secrets");
  const homeStray = path.join(box.home, ".belay-secrets");
  const activeData = "ACTIVE-BACKEND-STORE\n";
  const repoData = "UNRELATED-REPO-ROOT-STORE\n";
  const homeData = "UNRELATED-HOME-STORE\n";
  await fs.writeFile(activePath, activeData, "utf8");
  await fs.writeFile(repoRootStray, repoData, "utf8");
  await fs.writeFile(homeStray, homeData, "utf8");

  assert.deepEqual(
    findStraySecretsStores(box.backendDir, box.home),
    [repoRootStray, homeStray],
    "parent walk reports strays from backend → repo root → home, nearest first"
  );
  assert.equal(
    straySecretsNote(repoRootStray, box.backendDir),
    `# note: an unrelated .belay-secrets exists at ${repoRootStray} — the backend uses ${activePath}`
  );

  const result = await runPty(
    ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"],
    {
      cwd: box.sandbox,
      env: { HOME: box.home, FORCE_COLOR: "0" },
      expect: initPtyExpect(box.notes, box.state),
    }
  );
  assert.equal(result.status, 0, `init failed:\n${result.output}`);
  assert.equal(result.timed_out, false, `init timed out:\n${result.output}`);
  assert.ok(result.output.includes(`✓ secrets store already initialized at ${activePath}`));
  assert.doesNotMatch(result.output, /New passphrase:|Confirm passphrase:|secrets store created at/);

  const block = secretsHintBlock(result.output);
  assert.ok(
    block.includes(straySecretsNote(repoRootStray, box.backendDir)),
    `repo-root awareness line missing:\n${block.join("\n")}`
  );
  assert.ok(
    block.includes(straySecretsNote(homeStray, box.backendDir)),
    `home awareness line missing:\n${block.join("\n")}`
  );
  assert.ok(block.every((line) => line.startsWith("# ")), `awareness lines are #-commentary: ${block.join("\n")}`);

  assert.equal(await fs.readFile(activePath, "utf8"), activeData, "active store untouched");
  assert.equal(await fs.readFile(repoRootStray, "utf8"), repoData, "repo-root stray untouched");
  assert.equal(await fs.readFile(homeStray, "utf8"), homeData, "home stray untouched");
});

test("yaleb init honors --notes-dir / --data-dir and rejects extra positionals", async (t) => {
  const root = await makeDir(t, "yaleb-init-opts-");
  const target = path.join(root, "index");
  const notes = path.join(root, "notes");
  const data = path.join(root, "derived");
  const result = await runCli(
    ["init", target, "--notes-dir", notes, "--data-dir", data, "--json"]
  );
  assert.equal(result.code, 0, result.stderr);
  const report = parseJson(result, "init with dirs");
  assert.equal(report.config_data.brain_root, notes);
  assert.equal(report.config_data.db_path, path.join(data, "index.db"));
  assert.equal(report.config_data.ingest_jsonl, path.join(data, "records.jsonl"));
  assert.equal((await fs.stat(data)).isDirectory(), true);

  const bad = await runCli(["init", target, "extra"], { env: { BRAIN_ROOT: notes } });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /Usage: yaleb init/);
});

test("yaleb init hints are copy-paste-safe bare commands with exact invocation form", async (t) => {
  const root = await makeDir(t, "yaleb-init-hints-");
  const target = path.join(root, "setup");
  const result = await runCli(["init", target]);
  assert.equal(result.code, 0, `unexpected exit ${result.code}\n${result.stderr}`);

  const lines = result.stdout.split("\n");
  const start = lines.findIndex((line) => line.startsWith("# Next steps (safe to paste):"));
  assert.notEqual(start, -1, "next-steps hint block present");
  const block = lines.slice(start).filter((line) => line.trim() !== "");
  assert.ok(!block.some((line) => line.includes("•")), "no bullet-prefixed hint lines");
  assert.ok(!block.some((line) => /^\s/.test(line)), "no indented hint lines");

  const commands = block.filter((line) => !line.startsWith("# "));
  assert.equal(commands.length, 4, "one bare command per next step");
  const resolvedBin = path.resolve(CLI_BIN);
  for (const commandLine of commands) {
    assert.ok(
      commandLine.startsWith(`node ${resolvedBin} `),
      `hint must use the absolute node entrypoint: ${commandLine}`
    );
    // Every command line pasted verbatim into bash must invoke the CLI,
    // never produce a shell error or "command not found".
    const pasted = await new Promise((resolve) => {
      execFile("bash", ["-c", commandLine], { cwd: root }, (err, stdout, stderr) => {
        resolve({ code: err && typeof err.code === "number" ? err.code : err ? 1 : 0, stdout, stderr });
      });
    });
    assert.doesNotMatch(pasted.stderr, /command not found|No such file or directory|syntax error/i);
    assert.doesNotMatch(pasted.stdout, /command not found/i);
  }

  // `status` exits 0 when the full Belay runtime (belay-db + human secrets
  // store) is available; otherwise the loop above already proved the pasted
  // command invokes this exact CLI without any shell-level failure.
  const hasSecrets = await (async () => {
    let dir = target;
    while (true) {
      try {
        await fs.access(path.join(dir, ".belay-secrets"));
        return true;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) return false;
        dir = parent;
      }
    }
  })();
  if (binaryAvailable("belay-db") && hasSecrets) {
    const statusLine = commands.find((line) => line.includes(" status --config "));
    const status = await new Promise((resolve) => {
      execFile("bash", ["-c", statusLine], { cwd: root }, (err, stdout, stderr) => {
        resolve({ code: err && typeof err.code === "number" ? err.code : err ? 1 : 0, stdout, stderr });
      });
    });
    assert.equal(status.code, 0, `pasted status hint failed\n${status.stderr}`);
  }

  const jsonResult = await runCli(["init", target, "--json"]);
  assert.equal(jsonResult.code, 0, jsonResult.stderr);
  const report = parseJson(jsonResult, "init --json hints");
  assert.ok(report.next_steps.every((line) => line.startsWith(`node ${resolvedBin} `)));
  assert.ok(!report.next_steps.some((line) => line.includes("<term>")));
});

test("cliInvocation derives the exact runnable form from process.argv[1]", async () => {
  const { cliInvocation, shellQuote } = await import("../src/lib/invocation.js");
  const original = process.argv[1];
  try {
    // `node /abs/path/bin/yaleb.js` or `node bin/yaleb.js` → absolute node form.
    process.argv[1] = path.resolve(CLI_BIN);
    assert.equal(cliInvocation(), `node ${path.resolve(CLI_BIN)}`);
    process.argv[1] = path.relative(process.cwd(), CLI_BIN);
    assert.equal(cliInvocation(), `node ${path.resolve(CLI_BIN)}`);
    // Symlink / npm-link invocation (`yaleb ...`): argv[1] is the link path
    // without a .js suffix, so bare `yaleb` is genuinely on PATH.
    process.argv[1] = "/usr/local/bin/yaleb";
    assert.equal(cliInvocation(), "yaleb");
  } finally {
    process.argv[1] = original;
  }
  assert.equal(shellQuote("/tmp/no-spaces"), "/tmp/no-spaces");
  assert.equal(shellQuote("/tmp/has space"), "'/tmp/has space'");
});

// ---------------------------------------------------------------------------
// 4. yaleb build — pure dry-run sentinel + guard
// ---------------------------------------------------------------------------

// Pin: `yaleb build` without --apply is a dry-run whose only output is the
// counts report, computed from the in-memory extract. The three JSONL streams
// under data/ are --apply's ingest INPUT, so a dry-run must never write them:
// overwriting them would clobber the next apply's input.
test("yaleb build dry-run reports golden fixture counts and creates no JSONL streams", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const result = await runCli(["build", "--config", configPath, "--json"]);
  assert.equal(result.code, 0, `unexpected exit ${result.code}\n${result.stderr}`);
  const report = parseJson(result, "yaleb build (dry-run --json)");
  assert.equal(report.applied, false);
  assert.equal(
    report.plan,
    "dry-run: nothing written, nothing ingested (pass --apply to write + ingest + compare)"
  );
  assert.deepEqual(report.counts, { records: 23, links: 4, sessions: 1 });
  assert.ok(report.jsonl.records.endsWith("data/records.jsonl"));
  assert.ok(report.jsonl.links.endsWith("data/links.jsonl"));
  assert.ok(report.jsonl.sessions.endsWith("data/sessions.jsonl"));
  assert.deepEqual(
    (await fs.readdir(path.dirname(configPath))).sort(),
    ["config.json"],
    "dry-run must write nothing under the config directory"
  );
});

test("yaleb build sentinel: dry-run leaves streams byte-identical; --apply writes or fails cleanly", async (t) => {
  const { dir, configPath } = await makeConfigDir(t);
  const dataDir = path.join(dir, "data");
  await fs.mkdir(dataDir, { recursive: true });
  const sentinels = {
    "records.jsonl": `SENTINEL-records\t${"r".repeat(64)}\n`,
    "links.jsonl": `SENTINEL-links\t${"l".repeat(64)}\n`,
    "sessions.jsonl": `SENTINEL-sessions\t${"s".repeat(64)}\n`,
  };
  const before = {};
  for (const [name, content] of Object.entries(sentinels)) {
    await fs.writeFile(path.join(dataDir, name), content, "utf8");
    before[name] = Buffer.from(content, "utf8");
  }

  const dry = await runCli(["build", "--config", configPath, "--json"]);
  assert.equal(dry.code, 0, `unexpected exit ${dry.code}\n${dry.stderr}`);
  assert.equal(parseJson(dry, "dry-run").applied, false);
  for (const name of Object.keys(sentinels)) {
    assert.ok(
      before[name].equals(await fs.readFile(path.join(dataDir, name))),
      `dry-run modified data/${name} — a dry-run must leave the apply's ingest input byte-identical`
    );
  }

  // Full apply against a real Belay runtime is optional: when belay-db is on
  // PATH (or YALEB_TEST_BELAY_DB_BIN points to it), --apply must overwrite the
  // sentinels with real JSONL and converge. Otherwise assert the fail-closed
  // binary preflight leaves the sentinels untouched.
  const dbBin = process.env.YALEB_TEST_BELAY_DB_BIN || "belay-db";
  const haveRuntime = binaryAvailable("belay") && binaryAvailable(dbBin);
  const applied = await runCli(["build", "--config", configPath, "--apply", "--json"]);
  const report = parseJson(applied, "yaleb build --apply");

  // A full apply also needs the human's unlocked .belay-secrets store (or
  // config.belay_secrets_key_file on headless hosts). In an unprovisioned
  // checkout Belay fails closed with E_SECRET_MISSING after writing the JSONL
  // streams: assert the loud failure and skip only the convergence assertions.
  const missingSecrets =
    applied.stderr.includes("E_SECRET_MISSING") ||
    JSON.stringify(report).includes("E_SECRET_MISSING");
  if (missingSecrets) {
    assert.notEqual(applied.code, 0, "apply must fail loudly without an unlocked secrets store");
    assert.equal(report.success, false);
    await assert.rejects(fs.access(path.join(dataDir, "index.db")), { code: "ENOENT" });
    t.skip("no unlocked .belay-secrets store in this checkout; fail-closed path verified");
    return;
  }

  if (haveRuntime) {
    assert.equal(applied.code, 0, `--apply failed\n${applied.stderr}\n${applied.stdout}`);
    assert.equal(report.applied, true);
    assert.deepEqual(report.ingested, report.counts, "all extracted rows were ingested");
    assert.equal(report.purged, 0, "no tombstones on a fresh db");
    assert.equal(report.convergence.verified, true);
    assert.equal(report.convergence.clean, true);
    assert.ok((await fs.readFile(path.join(dataDir, "index.db"))).length > 0, "db was written");
    for (const name of Object.keys(sentinels)) {
      const after = await fs.readFile(path.join(dataDir, name), "utf8");
      assert.ok(!before[name].equals(Buffer.from(after)), `--apply did not overwrite data/${name}`);
      assert.ok(!after.includes("SENTINEL-"));
      for (const line of after.split("\n").filter((line) => line !== "")) {
        assert.equal(typeof JSON.parse(line), "object", `invalid JSONL in data/${name}`);
      }
    }
  } else {
    assert.notEqual(applied.code, 0, "apply must fail loudly without belay-db");
    assert.equal(report.success, false);
    assert.equal(report.phase, "binaries");
    for (const name of Object.keys(sentinels)) {
      assert.ok(
        before[name].equals(await fs.readFile(path.join(dataDir, name))),
        `failed --apply touched data/${name}`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Config discovery ladder and argument guards
// ---------------------------------------------------------------------------

test("yaleb config resolution: YALEB_CONFIG, --config guard, and positional shape", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const viaEnv = await runCli(["build", "--json"], { env: { YALEB_CONFIG: configPath } });
  assert.equal(viaEnv.code, 0, viaEnv.stderr);
  assert.deepEqual(parseJson(viaEnv, "YALEB_CONFIG build").counts, { records: 23, links: 4, sessions: 1 });

  // No config.json in the checkout or its ancestors: the error names the
  // searched locations and every remedy.
  const noConfig = await runCli(["status", "--json"], { env: { YALEB_CONFIG: "" } });
  assert.notEqual(noConfig.code, 0);
  const noConfigError = parseJson(noConfig, "no config").error;
  assert.match(noConfigError, /^No yaleb config: pass --config <path>, set YALEB_CONFIG, or run `yaleb init <dir>` to create one \(searched: \.\/config\.json, \.\.\/config\.json/);
  assert.match(
    noConfigError,
    /\(searched: \.\/config\.json, \.\.\/config\.json, \.\.\/\.\.\/config\.json, \.\.\/\.\.\/\.\.\/config\.json, \.\.\/\.\.\/\.\.\/\.\.\/config\.json\)$/,
    "lists cwd and each ancestor up to the filesystem root"
  );

  const missingValue = await runCli(["status", "--config"], { env: { YALEB_CONFIG: "" } });
  assert.notEqual(missingValue.code, 0);
  assert.match(missingValue.stderr, /--config needs a path/);

  const badFuel = await runCli(["build", "--config", configPath, "--fuel", "abc", "--json"]);
  assert.notEqual(badFuel.code, 0);
  assert.match(parseJson(badFuel, "bad --fuel").error, /--fuel needs a positive integer/);

  const badAsk = await runCli(["ask", "design", "--config", configPath, "--json"]);
  assert.notEqual(badAsk.code, 0);
  assert.match(parseJson(badAsk, "ask shape").error, /Two positionals in order: <kind> then <topic>/);

  const badSearch = await runCli(["search", "--config", configPath, "--json"]);
  assert.notEqual(badSearch.code, 0);
  assert.match(parseJson(badSearch, "search shape").error, /Usage: yaleb search <term>/);
});

test("yaleb config discovery ladder: --config wins, env wins over cwd, cwd and parent config.json discovered", async (t) => {
  // Config A indexes the golden fixture (23 records); config B indexes an empty
  // vault (0 records) so each CLI run proves WHICH config was resolved.
  const { dir: dirA, configPath: configA } = await makeConfigDir(t);
  const emptyVault = await makeVault(t);
  const { dir: dirB, configPath: configB } = await makeConfigDir(t, {
    brain_root: emptyVault,
    findings_file: "",
  });
  const cleanEnv = { YALEB_CONFIG: "" };
  const counts = (r, label) => parseJson(r, label).counts.records;

  // 1. --config wins over $YALEB_CONFIG and a cwd config.json.
  const explicit = await runCli(["build", "--config", configA, "--json"], {
    cwd: dirB,
    env: { YALEB_CONFIG: configB },
  });
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.equal(counts(explicit, "--config wins"), 23);

  // 2. $YALEB_CONFIG wins over ./config.json in cwd.
  const viaEnv = await runCli(["build", "--json"], {
    cwd: dirA,
    env: { YALEB_CONFIG: configB },
  });
  assert.equal(viaEnv.code, 0, viaEnv.stderr);
  assert.equal(counts(viaEnv, "env wins over cwd"), 0);

  // 3. ./config.json in cwd discovered with no --config or env.
  const viaCwd = await runCli(["build", "--json"], { cwd: dirA, env: cleanEnv });
  assert.equal(viaCwd.code, 0, viaCwd.stderr);
  assert.equal(counts(viaCwd, "cwd config.json"), 23);

  // 4. Parent walk-up: config.json two levels above cwd.
  const child = path.join(dirA, "a", "b");
  await fs.mkdir(child, { recursive: true });
  const viaParent = await runCli(["build", "--json"], { cwd: child, env: cleanEnv });
  assert.equal(viaParent.code, 0, viaParent.stderr);
  assert.equal(counts(viaParent, "parent walk-up"), 23);

  // 5. Error lists every searched location, nearest first.
  const nowhere = await makeDir(t, "yaleb-noconfig-");
  const errResult = await runCli(["status", "--json"], { cwd: nowhere, env: cleanEnv });
  assert.notEqual(errResult.code, 0);
  const message = parseJson(errResult, "discovery error").error;
  assert.match(message, /searched: \.\/config\.json, \.\.\/config\.json, \.\.\/\.\.\/config\.json/);
  assert.match(message, /pass --config <path>, set YALEB_CONFIG, or run `yaleb init <dir>`/);

  // Pure helper: first regular file wins, directory named config.json is ignored,
  // and the walk is capped at maxParents.
  const pure = await makeDir(t, "yaleb-discover-pure-");
  const probe = path.join(pure, "one", "two", "three");
  await fs.mkdir(probe, { recursive: true });
  const found = discoverConfig(probe, 2);
  assert.equal(found.configPath, null);
  assert.deepEqual(found.searched, [
    "./config.json",
    "../config.json",
    "../../config.json",
  ]);
  await fs.mkdir(path.join(pure, "one", "config.json"), { recursive: true });
  assert.equal(discoverConfig(probe, 2).configPath, null, "a directory is not a config");
  await fs.rmdir(path.join(pure, "one", "config.json"));
  await fs.writeFile(path.join(pure, "one", "config.json"), "{}\n", "utf8");
  assert.equal(discoverConfig(probe, 2).configPath, path.join(pure, "one", "config.json"));
});

// ---------------------------------------------------------------------------
// 6. Staleness guard (operational freshness metadata, outside the index)
// ---------------------------------------------------------------------------

test("vaultFreshness flags a vault newer than data/last-build (pure function)", async (t) => {
  const { dir } = await makeConfigDir(t);
  const marker = path.join(dir, "data", "last-build");
  await fs.mkdir(path.dirname(marker), { recursive: true });
  const future = new Date(Date.now() + 60_000).toISOString();
  await fs.writeFile(marker, `${future}\n`, "utf8");

  const cfg = {
    brainRoot: FIXTURE_ROOT,
    dbPath: path.join(dir, "data", "index.db"),
    findingsFile: LEDGER_REL,
    indexSurfaces: [],
  };
  assert.equal(await vaultFreshness(cfg), null, "fresh vault after build marker");

  await fs.writeFile(marker, "2000-01-01T00:00:00.000Z\n", "utf8");
  const stale = await vaultFreshness(cfg);
  assert.deepEqual(stale, {
    stale: true,
    built_at: "2000-01-01T00:00:00.000Z",
    vault_changed_after_build: true,
  });
});

test("yaleb query verb attaches stale descriptor on --json when vault changed", async (t) => {
  const { dir, configPath } = await makeConfigDir(t);
  const marker = path.join(dir, "data", "last-build");
  await fs.mkdir(path.dirname(marker), { recursive: true });
  await fs.writeFile(marker, "2000-01-01T00:00:00.000Z\n", "utf8");

  const result = await runCli(["status", "--config", configPath, "--json"]);
  const report = parseJson(result, "stale status --json");
  assert.deepEqual(report.stale, {
    stale: true,
    built_at: "2000-01-01T00:00:00.000Z",
    vault_changed_after_build: true,
  });
});

// ---------------------------------------------------------------------------
// 7. yaleb surface — explicit index_surfaces management (hermetic configs)
// ---------------------------------------------------------------------------

test("yaleb surface add with cwd defaults to the current working directory", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const work = await makeDir(t, "yaleb-cwd-surface-");
  const vault = await makeVault(t);

  const result = await runCli(["surface", "add", "--config", configPath], {
    env: { BRAIN_ROOT: vault },
    cwd: work,
  });
  assert.equal(result.code, 0, `unexpected exit ${result.code}\n${result.stderr}`);
  assert.match(result.stdout, new RegExp(`Added surface '${path.basename(work)}'`));
  assert.match(result.stdout, /run `yaleb build --config .* --apply` to index it/);

  const cfg = await readConfig(configPath);
  assert.deepEqual(cfg.index_surfaces, [{ name: path.basename(work), root: work }]);
  assert.equal(cfg.custom_key, "preserve-me", "all other config content is preserved");
});

test("yaleb surface add is idempotent for an already-indexed resolved root", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const work = await makeDir(t, "yaleb-dedupe-surface-");
  const vault = await makeVault(t);

  const first = await runCli(["surface", "add", "--config", configPath, "--json"], {
    env: { BRAIN_ROOT: vault },
    cwd: work,
  });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(parseJson(first, "add --json").already_indexed, false);

  const again = await runCli(
    ["surface", "add", work, "--name", "different", "--config", configPath],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.equal(again.code, 0, `idempotent re-add failed: ${again.stderr}`);
  assert.match(again.stdout, /already indexed as '[^']+'/);
  assert.ok(again.stdout.includes(`already indexed as '${path.basename(work)}'`));
  assert.equal((await readConfig(configPath)).index_surfaces.length, 1, "no duplicate entry");
});

test("yaleb surface add --name adds a second root and rejects name collisions", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const one = await makeDir(t, "yaleb-surface-one-");
  const two = await makeDir(t, "yaleb-surface-two-");
  const three = await makeDir(t, "yaleb-surface-three-");
  const vault = await makeVault(t);

  const added = await runCli(
    ["surface", "add", one, "--name", "custom", "--config", configPath],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.equal(added.code, 0, added.stderr);
  assert.ok(added.stdout.includes("Added surface 'custom'"));

  const before = await fs.readFile(configPath, "utf8");
  const collision = await runCli(
    ["surface", "add", two, "--name", "custom", "--config", configPath],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.notEqual(collision.code, 0);
  assert.match(collision.stderr, /name "custom" is already taken/);
  assert.match(collision.stderr, /pass --name <name>/);
  assert.equal(await fs.readFile(configPath, "utf8"), before, "collision writes nothing");

  const other = await runCli(
    ["surface", "add", two, "--config", configPath, "--json"],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.equal(other.code, 0, other.stderr);
  assert.equal(parseJson(other, "add second --json").name, path.basename(two));

  const third = await runCli(
    ["surface", "add", three, "--name", "custom", "--config", configPath, "--json"],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.notEqual(third.code, 0);
  assert.equal(parseJson(third, "collision --json").success, false);
});

test("yaleb surface list --json reports name, root and exists-on-disk", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const one = await makeDir(t, "yaleb-list-one-");
  const two = await makeDir(t, "yaleb-list-two-");
  const vault = await makeVault(t);

  for (const dir of [one, two]) {
    const r = await runCli(["surface", "add", dir, "--config", configPath], {
      env: { BRAIN_ROOT: vault },
    });
    assert.equal(r.code, 0, r.stderr);
  }
  await fs.rm(two, { recursive: true, force: true });

  const listed = await runCli(["surface", "list", "--config", configPath, "--json"], {
    env: { BRAIN_ROOT: vault },
  });
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(parseJson(listed, "surface list --json"), [
    { name: path.basename(one), root: one, exists: true },
    { name: path.basename(two), root: two, exists: false },
  ]);

  const human = await runCli(["surface", "list", "--config", configPath], {
    env: { BRAIN_ROOT: vault },
  });
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stdout.includes("[exists]"));
  assert.ok(human.stdout.includes("[missing]"));
});

test("yaleb surface remove by name or root and the fresh-baseline note", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const one = await makeDir(t, "yaleb-remove-one-");
  const two = await makeDir(t, "yaleb-remove-two-");
  const vault = await makeVault(t);

  for (const dir of [one, two]) {
    const r = await runCli(["surface", "add", dir, "--config", configPath], {
      env: { BRAIN_ROOT: vault },
    });
    assert.equal(r.code, 0, r.stderr);
  }

  const removed = await runCli(
    ["surface", "remove", path.basename(two), "--config", configPath],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.equal(removed.code, 0, removed.stderr);
  assert.ok(removed.stdout.includes(`Removed surface '${path.basename(two)}'`));
  assert.match(removed.stdout, /remain in the db until the next fresh-baseline build/i);

  const byRoot = await runCli(
    ["surface", "remove", one, "--config", configPath, "--json"],
    { env: { BRAIN_ROOT: vault } }
  );
  assert.equal(byRoot.code, 0, byRoot.stderr);
  const report = parseJson(byRoot, "remove by root --json");
  assert.deepEqual(report.removed, { name: path.basename(one), root: one });
  assert.match(report.note, /fresh-baseline build/);
  assert.deepEqual((await readConfig(configPath)).index_surfaces, []);

  const missing = await runCli(["surface", "remove", "ghost", "--config", configPath], {
    env: { BRAIN_ROOT: vault },
  });
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /"ghost" not found/);
});

test("yaleb surface add rejects missing dirs, files, invalid names, and dangling --name", async (t) => {
  const { configPath } = await makeConfigDir(t);
  const dir = await makeDir(t, "yaleb-valid-surface-");
  const file = path.join(dir, "a.md");
  await fs.writeFile(file, "# hi\n", "utf8");
  const vault = await makeVault(t);
  const before = await fs.readFile(configPath, "utf8");

  const cases = [
    [["surface", "add", path.join(dir, "nope"), "--config", configPath], /Surface directory not found/],
    [["surface", "add", file, "--config", configPath], /not a directory/],
    [["surface", "add", dir, "--name=bad/name", "--config", configPath], /Invalid surface name/],
    [["surface", "add", dir, "--name=bad..name", "--config", configPath], /Invalid surface name/],
  ];
  for (const [argv, pattern] of cases) {
    const r = await runCli(argv, { env: { BRAIN_ROOT: vault } });
    assert.notEqual(r.code, 0, `expected failure for ${argv.join(" ")}`);
    assert.match(r.stderr, pattern);
  }
  const dangling = await runCli(["surface", "add", dir, "--config", configPath, "--name"], {
    env: { BRAIN_ROOT: vault },
  });
  assert.notEqual(dangling.code, 0);
  assert.match(dangling.stderr, /--name needs a value/);
  assert.equal(await fs.readFile(configPath, "utf8"), before, "no failed add wrote config");
});

test("yaleb surface add warns but proceeds for roots inside vault-scanned dirs", async (t) => {
  const root = await makeDir(t, "yaleb-guard-");
  const { configPath } = await makeConfigDir(t, { brain_root: path.join(root, "vault") });
  const inside = path.join(root, "vault", "projects", "nested");
  await fs.mkdir(inside, { recursive: true });
  const outside = path.join(root, "vault", "notes-archive");
  await fs.mkdir(outside, { recursive: true });
  const vault = await makeVault(t);

  const warned = await runCli(["surface", "add", inside, "--config", configPath, "--json"], {
    env: { BRAIN_ROOT: vault },
  });
  assert.equal(warned.code, 0, warned.stderr);
  assert.match(warned.stderr, /vault scan may double-index/);
  const payload = parseJson(warned, "guard add --json");
  assert.equal(payload.success, true);
  assert.match(payload.warning, /double-index/);

  const clean = await runCli(["surface", "add", outside, "--config", configPath, "--json"], {
    env: { BRAIN_ROOT: vault },
  });
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.stderr.trim(), "", "no guard warning outside scanned dirs");
  assert.equal(parseJson(clean, "clean add --json").warning, undefined);
  assert.equal((await readConfig(configPath)).index_surfaces.length, 2);
});

test("yaleb surface add feeds yaleb build dry-run counts and writes nothing", async (t) => {
  const { configPath, dir } = await makeConfigDir(t);
  const surface = path.join(dir, "surface-notes");
  await fs.mkdir(surface, { recursive: true });
  await fs.writeFile(
    path.join(surface, "surface-note.md"),
    "---\ntype: note\ncreated: 2026-12-26\n---\n\n# Surface gate note\n\nA note in an added surface.\n",
    "utf8"
  );
  const vault = await makeVault(t);

  const before = parseJson(await runCli(["build", "--config", configPath, "--json"]), "base build");
  assert.equal(before.counts.records, 23, "golden fixture baseline");

  const added = await runCli(["surface", "add", surface, "--config", configPath], {
    env: { BRAIN_ROOT: vault },
  });
  assert.equal(added.code, 0, added.stderr);

  const after = parseJson(await runCli(["build", "--config", configPath, "--json"]), "build with surface");
  assert.equal(after.applied, false);
  assert.equal(after.counts.records, before.counts.records + 1, "surface note is extracted");
  assert.deepEqual(
    (await fs.readdir(dir)).sort(),
    ["config.json", "surface-notes"],
    "dry-run writes no JSONL streams"
  );
});

test("yaleb surface help and unknown subcommand handling", async (t) => {
  const vault = await makeVault(t);
  const help = await runCli(["--help"], { env: { BRAIN_ROOT: vault } });
  assert.match(help.stdout, /surface <sub>/);
  assert.match(help.stdout, /Manage config.index_surfaces/);

  const detail = await runCli(["surface"], { env: { BRAIN_ROOT: vault } });
  assert.match(detail.stdout, /yaleb surface add \[dir\]/);
  assert.match(detail.stdout, /yaleb surface list/);
  assert.match(detail.stdout, /yaleb surface remove/);

  const flagHelp = await runCli(["surface", "--help"], { env: { BRAIN_ROOT: vault } });
  assert.equal(flagHelp.stdout, detail.stdout);

  const unknown = await runCli(["surface", "bogus", "--json"], { env: { BRAIN_ROOT: vault } });
  assert.notEqual(unknown.code, 0);
  assert.equal(parseJson(unknown, "unknown surface sub --json").success, false);
});

// ---------------------------------------------------------------------------
// 8. yaleb init — confirm-gated PATH setup (HOME-isolated, never real $HOME)
// ---------------------------------------------------------------------------

async function makeIsolatedHome(t, leaf) {
  const root = path.join(TMP_BASE, "pathfix", leaf);
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(root, { recursive: true });
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

function nextStepCommands(stdout) {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("yaleb ") || line.startsWith("node "));
}

test("yaleb init --path on HOME=/tmp/opencode/pathfix/home creates symlink, verifies PATH, and is idempotent", async (t) => {
  const home = await makeIsolatedHome(t, "home");
  const localBin = path.join(home, ".local", "bin");
  const target = path.join(home, "vault");
  const absBin = path.resolve(CLI_BIN);
  const env = { HOME: home, PATH: `${localBin}${path.delimiter}${process.env.PATH || ""}` };

  const first = await runCli(["init", target, "--path"], { env });
  assert.equal(first.code, 0, `unexpected exit ${first.code}\n${first.stderr}`);
  assert.equal(await fs.readlink(path.join(localBin, "yaleb")), absBin, "symlink target is the absolute JS entrypoint");
  assert.ok(first.stdout.includes(`# ln -s ${absBin} ~/.local/bin/yaleb`), "exact symlink command printed");
  assert.ok(first.stdout.includes("✓ yaleb is now on PATH — try: yaleb --version"));
  assert.match(first.stdout, /future inits will print short 'yaleb \.\.\.' hints \(see src\/lib\/invocation\.js\)/);
  assert.ok(first.stdout.includes("# to undo: rm ~/.local/bin/yaleb (or remove the alias line from <rc>)"));
  assert.doesNotMatch(first.stdout, /Add yaleb to your PATH\?/, "--path never prompts");
  assert.equal((await fs.readdir(localBin)).length, 1);
  await assert.rejects(() => fs.access(path.join(home, ".bashrc")), "no rc alias needed when PATH has ~/.local/bin");

  const commands = nextStepCommands(first.stdout);
  assert.equal(commands.length, 4, "one bare command per next step");
  assert.ok(commands.every((line) => line.startsWith("yaleb ")), "short form after PATH setup succeeded");

  const second = await runCli(["init", target, "--path"], { env });
  assert.equal(second.code, 0, second.stderr);
  assert.ok(second.stdout.includes(`already linked: ~/.local/bin/yaleb -> ${absBin}`));
  assert.ok(second.stdout.includes("✓ yaleb is now on PATH — try: yaleb --version"));
  assert.equal((await fs.readdir(localBin)).length, 1, "no duplicate symlink");
  assert.equal(await fs.readlink(path.join(localBin, "yaleb")), absBin);

  const asJson = await runCli(["init", target, "--path", "--json"], { env });
  assert.equal(asJson.code, 0, asJson.stderr);
  const report = parseJson(asJson, "init --path --json");
  assert.equal(report.path_setup.succeeded, true);
  assert.equal(report.path_setup.method, "symlink");
  assert.equal(report.path_setup.status, "already-linked");
  assert.ok(report.next_steps.every((line) => line.startsWith("yaleb ")));
});

test("yaleb init --path falls back to a deduplicated shell rc alias when ~/.local/bin is not on PATH", async (t) => {
  const home = await makeIsolatedHome(t, "fallback");
  const target = path.join(home, "vault");
  const absBin = path.resolve(CLI_BIN);
  const aliasLine = `alias yaleb='${absBin}'`;
  const env = { HOME: home, SHELL: "/bin/bash" };

  const first = await runCli(["init", target, "--path"], { env });
  assert.equal(first.code, 0, `unexpected exit ${first.code}\n${first.stderr}`);
  assert.equal(await fs.readlink(path.join(home, ".local", "bin", "yaleb")), absBin, "symlink is still created");
  assert.ok(first.stdout.includes(`# ln -s ${absBin} ~/.local/bin/yaleb`));
  assert.ok(first.stdout.includes("# ~/.local/bin is not on PATH; adding a shell alias instead"));
  assert.ok(first.stdout.includes(aliasLine), "exact alias line printed before appending");
  assert.ok(first.stdout.includes("added alias to ~/.bashrc — run: source ~/.bashrc (or open a new shell)"));
  assert.ok(first.stdout.includes("# to undo: rm ~/.local/bin/yaleb (or remove the alias line from ~/.bashrc)"));
  assert.equal(await fs.readFile(path.join(home, ".bashrc"), "utf8"), `${aliasLine}\n`);
  const commands = nextStepCommands(first.stdout);
  assert.equal(commands.length, 4);
  assert.ok(commands.every((line) => line.startsWith(`node ${absBin} `)), "exact hints when yaleb is not on PATH");

  const second = await runCli(["init", target, "--path"], { env });
  assert.equal(second.code, 0, second.stderr);
  assert.ok(second.stdout.includes("alias already in ~/.bashrc"));
  assert.equal(await fs.readFile(path.join(home, ".bashrc"), "utf8"), `${aliasLine}\n`, "never append twice");
});

test("yaleb init --path fallback uses ~/.zshrc when $SHELL is zsh", async (t) => {
  const home = await makeIsolatedHome(t, "zsh");
  const result = await runCli(["init", path.join(home, "vault"), "--path"], {
    env: { HOME: home, SHELL: "/usr/bin/zsh" },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes("added alias to ~/.zshrc — run: source ~/.zshrc (or open a new shell)"));
  assert.match(await fs.readFile(path.join(home, ".zshrc"), "utf8"), /^alias yaleb='.*bin\/yaleb\.js'\n$/);
  await assert.rejects(() => fs.access(path.join(home, ".bashrc")));
});

test("yaleb init --no-path skips PATH setup silently", async (t) => {
  const home = await makeIsolatedHome(t, "nop");
  const result = await runCli(["init", path.join(home, "vault"), "--no-path"], { env: { HOME: home } });
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(
    result.stdout,
    /Add yaleb to your PATH\?|add to PATH manually|to undo:|added alias to|already linked|is now on PATH/
  );
  await assert.rejects(() => fs.access(path.join(home, ".local", "bin", "yaleb")));
  await assert.rejects(() => fs.access(path.join(home, ".bashrc")));
});

test("yaleb init non-TTY default prints the manual instruction and mutates nothing", async (t) => {
  const home = await makeIsolatedHome(t, "manual");
  const target = path.join(home, "vault");
  const absBin = path.resolve(CLI_BIN);
  const result = await runCli(["init", target], { env: { HOME: home } });
  assert.equal(result.code, 0, result.stderr);
  const manual = `# add to PATH manually: ln -s ${absBin} ~/.local/bin/yaleb   (or: npm link)`;
  assert.ok(result.stdout.includes(manual), "copy-paste-safe manual instruction printed");
  assert.doesNotMatch(result.stdout, /Add yaleb to your PATH\?|to undo:|✓ yaleb is now on PATH/);
  await assert.rejects(() => fs.access(path.join(home, ".local", "bin", "yaleb")));
  await assert.rejects(() => fs.access(path.join(home, ".bashrc")));
  const commands = nextStepCommands(result.stdout);
  assert.equal(commands.length, 4);
  assert.ok(commands.every((line) => line.startsWith(`node ${absBin} `)), "exact hints as today");

  const asJson = await runCli(["init", target, "--json"], { env: { HOME: home } });
  assert.equal(asJson.code, 0, asJson.stderr);
  const report = parseJson(asJson, "init --json default");
  assert.equal(report.path_setup.attempted, false);
  assert.ok(report.next_steps.every((line) => line.startsWith(`node ${absBin} `)));
});

test("yaleb init PATH helpers: confirm parsing, PATH membership, and manual hint", async (t) => {
  const { isYesAnswer, localBinOnPath, shellRcPath, manualPathInstruction } =
    await import("../src/commands/init.js");
  for (const yes of ["y", "Y", "yes", "YES", "YeS", "  yes  "]) {
    assert.equal(isYesAnswer(yes), true, `confirm yes: ${JSON.stringify(yes)}`);
  }
  for (const no of ["", "n", "N", "no", "NO", "maybe", "yep", "1"]) {
    assert.equal(isYesAnswer(no), false, `confirm skip: ${JSON.stringify(no)}`);
  }

  const home = await makeIsolatedHome(t, "helpers");
  const localBin = path.join(home, ".local", "bin");
  assert.equal(localBinOnPath("", home), false);
  assert.equal(localBinOnPath(`/usr/bin${path.delimiter}/bin`, home), false);
  assert.equal(localBinOnPath(`~/.local/bin${path.delimiter}/usr/bin`, home), true, "tilde form");
  assert.equal(localBinOnPath(localBin, home), true, "resolved absolute form");
  assert.equal(localBinOnPath(`${localBin}${path.sep}`, home), true, "trailing separator");
  assert.equal(localBinOnPath("/tmp/somewhere/.local/bin", home), false, "other home's bin does not match");
  assert.equal(shellRcPath(home, "/bin/bash"), path.join(home, ".bashrc"));
  assert.equal(shellRcPath(home, "/usr/bin/zsh"), path.join(home, ".zshrc"));
  assert.equal(
    manualPathInstruction("/abs/bin/yaleb.js"),
    "# add to PATH manually: ln -s /abs/bin/yaleb.js ~/.local/bin/yaleb   (or: npm link)"
  );

  const { manualSecretsInstruction, secretsGuidance } = await import("../src/commands/init.js");
  assert.equal(
    manualSecretsInstruction("/home/someone/yaleb/backend"),
    "cd /home/someone/yaleb/backend && belay secrets init"
  );
  assert.equal(
    manualSecretsInstruction("/home/someone/my yaleb/backend"),
    "cd '/home/someone/my yaleb/backend' && belay secrets init"
  );
  assert.ok(secretsGuidance("/home/someone/yaleb/backend").includes("belay_secrets_key_file"));
});

test("yaleb init env helpers: confirm appends once (idempotent), decline gives manual instruction, already-present is skipped", async (t) => {
  const { setupEnvConfig, envExportLine, manualEnvInstruction, ENV_CONFIRM_PROMPT } =
    await import("../src/commands/init.js");
  const home = await makeIsolatedHome(t, "env-units");
  const rc = path.join(home, ".bashrc");
  const configPath = path.join(home, "state", "config.json");
  const line = `export YALEB_CONFIG="${configPath}"`;
  assert.equal(envExportLine(configPath), line);
  assert.equal(manualEnvInstruction(configPath), `# add YALEB_CONFIG manually: ${line}   (then: source ~/.bashrc)`);
  assert.match(ENV_CONFIRM_PROMPT, /^Set YALEB_CONFIG in your shell rc so every yaleb command finds this config\? \[y\/N\] /);

  const emitted = [];
  const emit = {
    text: (m) => emitted.push(m),
    hintCommand: (m) => emitted.push(m),
    hintComment: (m) => emitted.push(m),
    success: (m) => emitted.push(m),
    warning: (m) => emitted.push(m),
  };
  const prompts = [];

  // Decline: manual instruction, no rc file written.
  const declined = await setupEnvConfig(configPath, {
    mode: "prompt",
    home,
    shell: "/bin/bash",
    rl: { question: async (p) => (prompts.push(p), "n") },
    emit,
  });
  assert.equal(declined.status, "declined");
  assert.equal(declined.appended, false);
  assert.deepEqual(prompts, [ENV_CONFIRM_PROMPT]);
  assert.ok(emitted.includes(manualEnvInstruction(configPath)));
  await assert.rejects(fs.access(rc), { code: "ENOENT" });

  // Confirm: exact line appended once, source + undo notes printed.
  emitted.length = 0;
  const confirmed = await setupEnvConfig(configPath, {
    mode: "prompt",
    home,
    shell: "/bin/bash",
    rl: { question: async () => "y" },
    emit,
  });
  assert.equal(confirmed.status, "appended");
  assert.equal(confirmed.appended, true);
  assert.equal(await fs.readFile(rc, "utf8"), `${line}\n`);
  assert.ok(emitted.includes(line), "exact export line printed");
  assert.ok(emitted.some((m) => m.includes("source ~/.bashrc")));
  assert.ok(emitted.some((m) => m.startsWith("# to undo: remove the YALEB_CONFIG line from ~/.bashrc")));

  // Second confirm: grep-first skip, rc byte-identical.
  emitted.length = 0;
  const again = await setupEnvConfig(configPath, {
    mode: "prompt",
    home,
    shell: "/bin/bash",
    rl: { question: async () => "yes" },
    emit,
  });
  assert.equal(again.status, "already-present");
  assert.equal(again.appended, false);
  assert.equal(await fs.readFile(rc, "utf8"), `${line}\n`);
  assert.ok(emitted.some((m) => m.includes("YALEB_CONFIG already set in ~/.bashrc")));

  // An existing YALEB_CONFIG assignment (different path) also skips.
  const otherHome = await makeIsolatedHome(t, "env-existing");
  const otherRc = path.join(otherHome, ".zshrc");
  await fs.writeFile(otherRc, "export YALEB_CONFIG=/some/other/config.json\n", "utf8");
  emitted.length = 0;
  const existing = await setupEnvConfig(configPath, {
    mode: "yes",
    home: otherHome,
    shell: "/usr/bin/zsh",
    emit,
  });
  assert.equal(existing.status, "already-present");
  assert.equal(existing.appended, false);
  assert.equal(await fs.readFile(otherRc, "utf8"), "export YALEB_CONFIG=/some/other/config.json\n");
  assert.ok(emitted.some((m) => m.includes("YALEB_CONFIG already set in ~/.zshrc")));
});

test("yaleb init --env/--no-env CLI flags and non-TTY manual instruction", async (t) => {
  const home = await makeIsolatedHome(t, "env-flags");
  const target = path.join(home, "vault");
  const rc = path.join(home, ".bashrc");
  const line = `export YALEB_CONFIG="${path.join(target, "config.json")}"`;
  const env = { HOME: home, SHELL: "/bin/bash" };

  const manual = await runCli(["init", target], { env });
  assert.equal(manual.code, 0, manual.stderr);
  assert.ok(manual.stdout.includes(`# add YALEB_CONFIG manually: ${line}   (then: source ~/.bashrc)`));
  await assert.rejects(fs.access(rc), { code: "ENOENT" });

  const asJson = await runCli(["init", target, "--json"], { env });
  assert.equal(asJson.code, 0, asJson.stderr);
  assert.equal(parseJson(asJson, "init --json env_setup").env_setup.status, "manual");
  await assert.rejects(fs.access(rc), { code: "ENOENT" });

  const first = await runCli(["init", target, "--no-path", "--env"], { env });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(await fs.readFile(rc, "utf8"), `${line}\n`);
  assert.ok(first.stdout.includes(line), "exact line printed");
  assert.ok(first.stdout.includes("source ~/.bashrc"));
  assert.ok(first.stdout.includes("# to undo: remove the YALEB_CONFIG line from ~/.bashrc"));

  const second = await runCli(["init", target, "--no-path", "--env"], { env });
  assert.equal(second.code, 0, second.stderr);
  assert.ok(second.stdout.includes(`YALEB_CONFIG already set in ~/.bashrc`));
  assert.equal(await fs.readFile(rc, "utf8"), `${line}\n`, "idempotent, never duplicated");

  const asJsonEnv = await runCli(["init", target, "--no-path", "--env", "--json"], { env });
  assert.equal(asJsonEnv.code, 0, asJsonEnv.stderr);
  assert.equal(parseJson(asJsonEnv, "init --env --json").env_setup.status, "already-present");

  const skippedHome = await makeIsolatedHome(t, "env-noenv");
  const skipped = await runCli(["init", path.join(skippedHome, "vault"), "--no-env"], {
    env: { HOME: skippedHome, SHELL: "/bin/bash" },
  });
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.doesNotMatch(skipped.stdout, /YALEB_CONFIG|Set YALEB_CONFIG/);
  await assert.rejects(fs.access(path.join(skippedHome, ".bashrc")), { code: "ENOENT" });
});

test("yaleb init PTY: confirm persists YALEB_CONFIG once; decline prints the manual instruction", async (t) => {
  const { secretsStorePath } = await import("../src/commands/init.js");
  const box = await makeInitSandbox(t);
  await fs.writeFile(secretsStorePath(box.backendDir), "EXISTING-STORE\n", "utf8");
  const rc = path.join(box.home, ".bashrc");
  const line = `export YALEB_CONFIG="${path.join(box.state, "config.json")}"`;
  const env = { HOME: box.home, SHELL: "/bin/bash", FORCE_COLOR: "0" };
  const argv = ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"];
  const expect = (envReply) =>
    initPtyExpect(box.notes, box.state).map((step) =>
      step.prompt === ENV_CONFIRM ? { ...step, reply: envReply } : step
    );

  const declined = await runPty(argv, {
    cwd: box.sandbox,
    env,
    expect: expect("n"),
  });
  assert.equal(declined.status, 0, `init declined failed:\n${declined.output}`);
  assert.ok(declined.output.includes(`# add YALEB_CONFIG manually: ${line}`), declined.output);
  await assert.rejects(fs.access(rc), { code: "ENOENT" });

  const confirmed = await runPty(argv, {
    cwd: box.sandbox,
    env,
    expect: expect("y"),
  });
  assert.equal(confirmed.status, 0, `init confirmed failed:\n${confirmed.output}`);
  assert.equal(confirmed.timed_out, false, confirmed.output);
  assert.equal(await fs.readFile(rc, "utf8"), `${line}\n`);
  assert.ok(confirmed.output.includes(line), "exact export line printed");
  assert.ok(confirmed.output.includes("added YALEB_CONFIG to ~/.bashrc — run: source ~/.bashrc"));
  assert.ok(confirmed.output.includes("# to undo: remove the YALEB_CONFIG line from ~/.bashrc"));

  const again = await runPty(argv, {
    cwd: box.sandbox,
    env,
    expect: expect("y"),
  });
  assert.equal(again.status, 0, `second init failed:\n${again.output}`);
  assert.ok(again.output.includes("YALEB_CONFIG already set in ~/.bashrc"));
  assert.equal(await fs.readFile(rc, "utf8"), `${line}\n`, "never appended twice");
});

// ---------------------------------------------------------------------------
// 9. yaleb init — vault-footgun guard (repo detection, state suggestion, flags)
// ---------------------------------------------------------------------------

function gitInit(dir) {
  return new Promise((resolve, reject) => {
    execFile("git", ["init", "-q", dir], (err, stdout, stderr) => {
      if (err) reject(new Error(`git init failed: ${stderr}`));
      else resolve(stdout);
    });
  });
}

test("init repo-detection + state suggestion helpers keep derived state outside a git-backed vault", async (t) => {
  const {
    findGitRepoRoot,
    suggestStateDir,
    stateInOtherGitRepo,
  } = await import("../src/commands/init.js");

  const root = await makeDir(t, "yaleb-gitdetect-");
  const cwd = path.join(root, "cwd");
  const home = path.join(root, "home");
  const plainNotes = path.join(root, "plain-notes");
  const vault = path.join(root, "vault");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(plainNotes, { recursive: true });
  await fs.mkdir(vault, { recursive: true });
  await gitInit(vault);
  const nested = path.join(vault, "projects", "notes");
  await fs.mkdir(nested, { recursive: true });

  assert.equal(findGitRepoRoot(plainNotes), null, "non-git notes dir");
  assert.equal(findGitRepoRoot(nested), vault, "walk up for .git");
  assert.equal(suggestStateDir(plainNotes, cwd, home), cwd, "non-git notes suggest cwd");

  const suggested = suggestStateDir(nested, cwd, home);
  assert.equal(suggested, path.join(root, "yaleb-state"), "git-backed notes suggest sibling state dir");
  assert.notEqual(findGitRepoRoot(suggested), vault, "suggestion is outside the notes git repo");
  assert.equal(stateInOtherGitRepo(vault, path.join(vault, "data"), null), vault);
  assert.equal(stateInOtherGitRepo(suggested, path.join(suggested, "data"), null), null);
  assert.equal(stateInOtherGitRepo(PACKAGE_ROOT, path.join(PACKAGE_ROOT, "data")), null, "yaleb's own repo is allowed");

  // When the repo sits directly under home, the fallback is ~/yaleb-state.
  const homeVault = path.join(home, "Brain");
  await fs.mkdir(homeVault, { recursive: true });
  await gitInit(homeVault);
  assert.equal(suggestStateDir(homeVault, homeVault, home), path.join(home, "yaleb-state"));
});

test("init interactive dir resolver: rejects non-dirs and requires explicit confirm for in-repo state", async (t) => {
  const { resolveInteractiveDirs } = await import("../src/commands/init.js");
  const root = await makeDir(t, "yaleb-resolver-");
  const vault = path.join(root, "vault");
  await fs.mkdir(vault, { recursive: true });
  await gitInit(vault);

  // Invalid notes dir -> re-prompt; in-repo state with "n" -> re-prompt;
  // accepting the suggested outside location ends the loop.
  const answers = [
    path.join(vault, "does-not-exist"),
    vault,
    vault, // in-repo state dir triggers guard
    "n", // decline -> re-prompt Prompt 2
    "", // accept suggestion (outside the notes git repo)
  ];
  const prompts = [];
  const emitted = { text: [], error: [], warning: [] };
  const emit = {
    text: (m) => emitted.text.push(m),
    error: (m) => emitted.error.push(m),
    warning: (m) => emitted.warning.push(m),
  };
  const dirs = await resolveInteractiveDirs({
    cwd: vault,
    home: path.join(root, "home"),
    notesDefault: vault,
    askQuestion: async (prompt) => {
      prompts.push(prompt);
      return answers.shift() ?? "";
    },
    emit,
  });
  assert.equal(dirs.notesDir, vault);
  assert.equal(dirs.stateDir, path.join(root, "yaleb-state"));
  assert.equal(prompts[0], "Notes directory (your markdown files) [current directory]: ");
  assert.ok(prompts.some((p) => p.startsWith("State directory (config + data) [")));
  assert.ok(prompts.includes("keep this location? [y/N] "), "guard confirm required");
  assert.ok(emitted.text.some((m) => m.includes("derived files")), "explanatory line printed");
  assert.ok(emitted.warning.some((m) => m.includes("churn in that repo's backups")));
  assert.equal(emitted.error.length, 1, "one invalid-dir re-prompt");

  // Explicit "y" at the guard keeps the in-repo location.
  const keptAnswers = [vault, vault, "y"];
  const kept = await resolveInteractiveDirs({
    cwd: vault,
    notesDefault: vault,
    askQuestion: async () => keptAnswers.shift() ?? "",
    emit,
  });
  assert.equal(kept.stateDir, vault, "explicit confirm wins");
});

test("yaleb init non-interactive --data-dir inside notes git repo works (flags win, warn only)", async (t) => {
  const root = await makeDir(t, "yaleb-footgun-flags-");
  const notes = path.join(root, "vault");
  const state = path.join(root, "state");
  await fs.mkdir(notes, { recursive: true });
  await gitInit(notes);

  const result = await runCli(
    ["init", state, "--notes-dir", notes, "--data-dir", path.join(notes, "data"), "--json"]
  );
  assert.equal(result.code, 0, `flags must win: ${result.stderr}`);
  const report = parseJson(result, "non-interactive in-repo data-dir");
  assert.equal(report.config_data.brain_root, notes);
  assert.equal(report.data_dir, path.join(notes, "data"));
  assert.equal(report.config_data.db_path, path.join(notes, "data", "index.db"));
  assert.equal((await fs.stat(path.join(notes, "data"))).isDirectory(), true);
  await assert.rejects(() => fs.access(path.join(notes, "config.json")), "config stays in --data-dir's parent");
  assert.match(result.stderr, /churn in that repo's backups/, "non-blocking warning on stderr");
});

// ---------------------------------------------------------------------------
// 10. yaleb init — optional first build step (PTY, shared build --apply engine)
// ---------------------------------------------------------------------------

// Sandbox whose backend dir is its own git + .belay-audit root: Belay resolves
// both the trusted-foreign grants and the secrets store baseDir there, so no
// real checkout's store or PATH symlink is ever touched.
async function makeInitBuildSandbox(t) {
  const box = await makeInitSandbox(t);
  await fs.cp(path.join(PACKAGE_ROOT, "tools"), path.join(box.sandbox, "tools"), { recursive: true });
  await fs.copyFile(path.join(PACKAGE_ROOT, "go.mod"), path.join(box.sandbox, "go.mod"));
  await fs.copyFile(path.join(PACKAGE_ROOT, ".belay-audit"), path.join(box.backendDir, ".belay-audit"));
  await gitInit(box.backendDir);
  const projects = path.join(box.notes, "projects", "demo");
  await fs.mkdir(projects, { recursive: true });
  await fs.writeFile(
    path.join(projects, "alpha.md"),
    "---\nkind: spec\ntopic: demo\ndate: 2026-12-28\n---\n# Alpha\n\nBuild step note.\n",
    "utf8"
  );
  return box;
}

function initBuildExpect(box, buildAnswer, passphrase = "init-build-passphrase") {
  const expect = [
    ...initPtyExpect(box.notes, box.state, passphrase).filter(
      (step) => step.prompt !== "Build the index now? [y/N] " && step.prompt !== ENV_CONFIRM
    ),
    { prompt: "Add yaleb to your PATH? [y/N] ", reply: "n" },
    { prompt: ENV_CONFIRM, reply: "n" },
    { prompt: "Build the index now? [y/N] ", reply: buildAnswer },
  ];
  if (buildAnswer === "y") {
    expect.push({ prompt: "Passphrase for .belay-secrets: ", reply: passphrase });
  }
  return expect;
}

test("yaleb init optional build: confirmed PTY runs the full build with phase announcements", async (t) => {
  if (!binaryAvailable("belay") || !binaryAvailable("belay-db") || !binaryAvailable("go")) {
    t.skip("requires belay, belay-db, and go on PATH");
    return;
  }
  const box = await makeInitBuildSandbox(t);
  const argv = ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"];
  const result = await runPty(argv, {
    cwd: box.sandbox,
    env: { HOME: box.home, FORCE_COLOR: "0" },
    expect: initBuildExpect(box, "y"),
    timeout: 90,
  });
  assert.equal(result.status, 0, `init build failed:\n${result.output}`);
  assert.equal(result.timed_out, false, `init build timed out:\n${result.output}`);
  assert.match(result.output, /^# about to index ~1 notes from .* — typically under a minute$/m);
  assert.match(result.output, /^Build the index now\? \[y\/N\] y$/m);
  for (const phase of [
    "# ingesting records/links/sessions…",
    "# purging stale keys…",
    "# verifying (V-2 compare)…",
  ]) {
    assert.ok(result.output.includes(phase), `missing phase announcement: ${phase}`);
  }
  assert.match(result.output, /✓ index built and verified — \d+ records \/ \d+ links \/ \d+ sessions/);
  assert.ok(result.output.includes("✓ db matches the vault (0 changed / 0 extra; convergence verified)."));
  const configPath = path.join(box.state, "config.json");
  const cli = `node ${path.join(box.sandbox, "bin", "yaleb.js")}`;
  assert.ok(result.output.includes(`${cli} status --config ${configPath}`), "query next steps");
  assert.ok(result.output.includes(`${cli} brief --config ${configPath}`), "brief next step");
  assert.ok(
    result.output.includes(`# rebuild anytime: yaleb build --config ${configPath} --apply`),
    "rebuild-anytime comment"
  );
  assert.ok((await fs.stat(path.join(box.state, "data", "index.db"))).size > 0, "index was built");
});

test("yaleb init optional build: declined PTY skips the build and exits 0", async (t) => {
  const box = await makeInitBuildSandbox(t);
  const argv = ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"];
  const result = await runPty(argv, {
    cwd: box.sandbox,
    env: { HOME: box.home, FORCE_COLOR: "0" },
    expect: initBuildExpect(box, "n"),
    timeout: 30,
  });
  assert.equal(result.status, 0, `init failed:\n${result.output}`);
  assert.equal(result.timed_out, false, `init timed out:\n${result.output}`);
  assert.ok(result.output.includes("# about to index ~1 notes from"));
  assert.doesNotMatch(result.output, /# ingesting records\/links\/sessions…|index built and verified/);
  const cli = `node ${path.join(box.sandbox, "bin", "yaleb.js")}`;
  assert.ok(result.output.includes(`${cli} build --config ${path.join(box.state, "config.json")} --apply`));
  await assert.rejects(fs.stat(path.join(box.state, "data", "index.db")), { code: "ENOENT" });
});

test("yaleb init optional build: wrong passphrase fails verbatim and preserves config/PATH/secrets", async (t) => {
  if (!binaryAvailable("belay") || !binaryAvailable("belay-db") || !binaryAvailable("go")) {
    t.skip("requires belay, belay-db, and go on PATH");
    return;
  }
  const box = await makeInitBuildSandbox(t);
  const argv = ["node", path.join(box.sandbox, "bin", "yaleb.js"), "init", "--no-path"];
  const wrongExpect = initBuildExpect(box, "y");
  wrongExpect[wrongExpect.length - 1].reply = "wrong-passphrase";
  const result = await runPty(argv, {
    cwd: box.sandbox,
    env: { HOME: box.home, FORCE_COLOR: "0" },
    expect: wrongExpect,
    timeout: 90,
  });
  assert.notEqual(result.status, 0, "opted-in build failure must set init's exit code");
  assert.equal(result.timed_out, false, `init timed out:\n${result.output}`);
  assert.ok(
    result.output.includes("belay run: unlocking .belay-secrets: wrong passphrase"),
    `verbatim Belay diagnostic missing:\n${result.output}`
  );
  assert.ok(result.output.includes(`yaleb build --config ${path.join(box.state, "config.json")} --apply`));
  assert.doesNotMatch(result.output, /index built and verified/);
  assert.ok((await fs.readFile(path.join(box.state, "config.json"), "utf8")).includes("brain_root"));
  await assert.rejects(fs.stat(path.join(box.state, "data", "index.db")), { code: "ENOENT" });
});
