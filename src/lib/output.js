const COLOR_ON = Boolean(process.stdout.isTTY || process.env.FORCE_COLOR);

const PALETTE = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  blue: "\x1b[34m",
};

function tone(name) {
  return COLOR_ON ? PALETTE[name] : "";
}

export const RESET = tone("reset");
export const BOLD = tone("bold");
export const DIM = tone("dim");
export const ITALIC = tone("italic");
export const CYAN = tone("cyan");
export const GREEN = tone("green");
export const YELLOW = tone("yellow");
export const RED = tone("red");
export const MAGENTA = tone("magenta");
export const BLUE = tone("blue");

const COLORS = {
  cyan: CYAN,
  green: GREEN,
  yellow: YELLOW,
  red: RED,
  magenta: MAGENTA,
  blue: BLUE,
  bold: BOLD,
  dim: DIM,
  italic: ITALIC,
};

function indent(text, spaces = 2) {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => pad + line)
    .join("\n");
}

function colorize(type, text) {
  if (!COLOR_ON) return text;
  const c = COLORS[type] || "";
  return `${c}${text}${RESET}`;
}

export function json(data) {
  console.log(JSON.stringify(data, null, 2));
}

export function text(message) {
  console.log(message);
}

export function success(message) {
  console.log(colorize("green", "✓") + " " + message);
}

export function error(message) {
  console.error(colorize("red", "✗") + " " + message);
}

export function warning(message) {
  console.warn(colorize("yellow", "⚠") + " " + message);
}

export function info(message) {
  console.log(colorize("cyan", "ℹ") + " " + message);
}

export function header(text) {
  console.log("\n" + colorize("bold", text) + "\n");
}

export function section(title) {
  console.log("\n" + colorize("magenta", title) + "\n");
}

export function item(label, value) {
  console.log(`  ${colorize("dim", label + ":")} ${value}`);
}

export function printList(items) {
  for (const i of items) {
    console.log("  " + colorize("cyan", "•") + " " + i);
  }
}

export function command(example) {
  return "  " + colorize("green", example);
}

// Copy-paste-safe hint blocks: every commentary line starts with `# ` (a bash
// no-op when pasted), and every suggested command is bare on its own line with
// no bullet or other prefix.
export function hintSection(title) {
  console.log(`\n# ${title} (safe to paste):\n`);
}

export function hintComment(line) {
  console.log("# " + line);
}

export function hintCommand(commandLine) {
  console.log(commandLine);
}

export function printHints(steps) {
  for (const step of steps) {
    if (step.comment) hintComment(step.comment);
    if (step.command) hintCommand(step.command);
  }
}
