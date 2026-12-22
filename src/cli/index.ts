#!/usr/bin/env bun

import { Command } from "commander";
import { registerScan } from "./commands/scan";
import { registerOneoff } from "./commands/oneoff";
import { registerRooms } from "./commands/rooms";
import { registerCompare } from "./commands/compare";
import { registerTargetOps } from "./commands/target-ops";
import { registerLinks } from "./commands/links";
import { registerGroups } from "./commands/groups";
import { registerLists } from "./commands/lists";
import { registerChats } from "./commands/chats";
import { registerSource } from "./commands/source";
import { registerMonitor } from "./commands/monitor";
import { registerLegacyAliases } from "./commands/aliases";
import { registerSync } from "./commands/sync";
import { registerConfig } from "./commands/config";
import { registerFind } from "./commands/find";

const program = new Command();

program
  .name("wape")
  .description(
    "wape - WhatsApp Phone Number Extractor, Room Manager & List Aggregator",
  )
  .version("1.0.0");

registerScan(program);
registerOneoff(program);
registerRooms(program);
registerCompare(program);
registerTargetOps(program);
registerLinks(program);
registerGroups(program);
registerLists(program);
registerChats(program);
registerSource(program);
registerMonitor(program);
registerLegacyAliases(program);
registerSync(program);
registerConfig(program);
registerFind(program);

if (process.argv.length <= 2) {
  program.outputHelp();
  process.exit(0);
} else {
  program
    .parseAsync(process.argv)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
