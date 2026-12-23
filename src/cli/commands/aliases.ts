import type { Command } from "commander";
import { handleIgnore, handleIgnored, handleUnignore } from "./groups";
import { handlePatch, handleUnpatch } from "./target-ops";
import { handleReset } from "./lists";

export function registerLegacyAliases(program: Command): void {
  /**
   * Backward-Compatibility Root Command Aliases (Hidden from help)
   */
  program
    .command("ignore [action]", { hidden: true })
    .description("Legacy alias for 'wape groups ignore'")
    .option("-b, --backup <path>", "Path to WhatsApp backup file")
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleIgnore);

  program
    .command("ignored", { hidden: true })
    .description("Legacy alias for 'wape groups ignored'")
    .option("-b, --backup <path>", "Path to WhatsApp backup file")
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleIgnored);

  program
    .command("unignore", { hidden: true })
    .description("Legacy alias for 'wape groups unignore'")
    .option("-b, --backup <path>", "Path to WhatsApp backup file")
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleUnignore);

  program
    .command("patch [args...]", { hidden: true })
    .description("Legacy alias for 'wape lists import'")
    .action(handlePatch);

  program
    .command("unpatch [args...]", { hidden: true })
    .description("Legacy alias for 'wape lists remove'")
    .action(handleUnpatch);

  program
    .command("reset [targets...]", { hidden: true })
    .description("Legacy alias for 'wape lists clear'")
    .option("--room", "Target a room instead of a list")
    .option("--list", "Target a list instead of a room")
    .action(handleReset);
}
