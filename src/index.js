import { commands, VERSION } from "./commands/yaleb.js";
import { init } from "./commands/init.js";
import { help } from "./lib/help.js";
import { error } from "./lib/output.js";

const COMMANDS = Object.fromEntries(
  commands.map((name) => [name, (args) => dispatcher(name, args)])
);
COMMANDS.init = init;

async function dispatcher(verb, args) {
  const { yalebCommand } = await import("./commands/yaleb.js");
  await yalebCommand(verb, args);
}

export async function yaleb() {
  const args = process.argv.slice(2);
  const [command, ...rest] = args;

  if (command === "--version" || command === "-v") {
    console.log(`yaleb v${VERSION}`);
    return;
  }

  if (!command || command === "help" || command === "--help" || command === "-h") {
    if (rest[0] && COMMANDS[rest[0]]) {
      await help(rest[0]);
    } else {
      await help();
    }
    return;
  }

  if (COMMANDS[command]) {
    try {
      await COMMANDS[command](rest);
    } catch (err) {
      error(`Command failed: ${err.message}`);
      process.exit(1);
    }
  } else {
    error(`Unknown command: "${command}"`);
    console.log('Run "yaleb help" for available commands.');
    process.exit(1);
  }
}
