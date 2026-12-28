import { command as cmdExample } from "./output.js";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const ITALIC = "\x1b[3m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";

function cmd(name, desc) {
  const label = name.length >= 24 ? `${name} ` : name.padEnd(24);
  return `  ${CYAN}${label}${RESET}${desc}`;
}

export async function help(commandName) {
  if (commandName) {
    if (commandName === "surface") {
      const { SURFACE_HELP } = await import("../commands/yaleb.js");
      console.log(SURFACE_HELP);
      return;
    }
    const { HELP } = await import("../commands/yaleb.js");
    console.log(HELP);
    return;
  }

  console.log(`
${BOLD}Yaleb${RESET} - Verifiable Markdown-vault index

${ITALIC}Usage:${RESET}
  yaleb <command> [arguments] [options]

${ITALIC}Onboarding:${RESET}
  yaleb init [dir] [--notes-dir <path>] [--data-dir <path>] [--json] [--path] [--no-path]
  ${DIM}Prompts on a TTY for the notes dir and state dir (config.json + data/),${RESET}
  ${DIM}suggesting a location OUTSIDE the notes' git repo and confirming before${RESET}
  ${DIM}keeping derived files inside any other git repo (vault-footgun guard).${RESET}
  ${DIM}Non-interactive runs skip the prompts; flags win and only warn.${RESET}
  ${DIM}--path adds yaleb to PATH without prompting; --no-path skips PATH setup.${RESET}

${ITALIC}Commands:${RESET}
${cmd("init [dir]", "Onboard a new vault/index configuration")}
${cmd("build [--apply]", "Extract vault to JSONL, ingest via Belay, verify convergence")}
${cmd("status", "Per-table counts and latest data date")}
${cmd("topics", "Discover kinds/topics and their record counts")}
${cmd("ask <kind> <topic>", "Filter records by kind and topic ('*' = wildcard)")}
${cmd("search <term>", "Deterministic close match: tokens + prefix + synonyms")}
${cmd("brief [topic]", "Context-warmup digest (topic counts + latest by topic)")}
${cmd("related <path>", "Links and records around a source path")}
${cmd("timeline <topic>", "Date-ordered history for a topic")}
${cmd("purge [--dry-run]", "Remove stale keys left by deleted notes")}
${cmd("surface <sub>", "Manage config.index_surfaces: add | list | remove")}

${ITALIC}Options:${RESET}
  --config <path>    Config file (or $YALEB_CONFIG)
  --json             Structured JSON output
  --help             Show help

${ITALIC}Examples:${RESET}
${cmdExample("yaleb init ~/notes")}
${cmdExample("yaleb status --config ~/notes/config.json")}
${cmdExample("yaleb search upsert_for --json")}
${cmdExample("yaleb build --config ~/notes/config.json --apply")}
`);
}
