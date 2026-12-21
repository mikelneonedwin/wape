import type { Command } from "commander";
import pc from "picocolors";
import {
  getAppConfig,
  getWapeConfigFile,
  saveAppConfig,
  type AppConfig,
} from "../../services/wape-store";

export function registerConfig(program: Command): void {
  /**
   * Configuration Command
   */
  const configCmd = program
    .command("config")
    .description(`View or update ${getWapeConfigFile()} settings`);

  configCmd
    .command("get [setting]")
    .description(`View current ${getWapeConfigFile()} configuration`)
    .action((setting?: string) => {
      const cfg = getAppConfig();
      if (setting) {
        const cleanKey = setting.trim().toLowerCase();
        if (cleanKey === "key") {
          console.log(cfg.key ?? "(not set)");
        } else if (cleanKey === "backup" || cleanKey === "backuppath") {
          console.log(cfg.backupPath ?? "(not set)");
        } else if (
          cleanKey === "default-compare" ||
          cleanKey === "defaultcomparerooms"
        ) {
          console.log(cfg.defaultCompareRooms?.join(", ") ?? "(not set)");
        } else {
          console.log(pc.yellow(`Unknown setting '${setting}'.`));
        }
        return;
      }
      console.log(
        pc.cyan(`\n⚙️  wape Configuration (${getWapeConfigFile()})\n`),
      );
      console.log("=".repeat(65));
      console.log(
        `${pc.bold("Key:")}                   ${cfg.key ? pc.yellow(cfg.key.slice(0, 12) + "..." + cfg.key.slice(-6)) : pc.dim("(not set)")}`,
      );
      console.log(
        `${pc.bold("Backup Path:")}           ${cfg.backupPath ? pc.green(cfg.backupPath) : pc.dim("(auto-discovery)")}`,
      );
      console.log(
        `${pc.bold("Default Compare Rooms:")} ${cfg.defaultCompareRooms && cfg.defaultCompareRooms.length > 0 ? pc.cyan(cfg.defaultCompareRooms.join(", ")) : pc.dim("(not set)")}`,
      );
      console.log("=".repeat(65) + "\n");
    });

  configCmd
    .command("set")
    .description("Set configuration values")
    .option("-k, --key <key>", "Decryption key (64 hex characters or base64)")
    .option("-b, --backup <path>", "Path to WhatsApp backup file")
    .option(
      "-d, --default-compare <rooms...>",
      "Default rooms to use for compare and bundle operations (e.g. -d room1 room2)",
    )
    .option(
      "--clear-default-compare",
      "Clear configured default rooms for compare and bundle operations",
    )
    .action(
      (opts: {
        key?: string;
        backup?: string;
        defaultCompare?: string[];
        clearDefaultCompare?: boolean;
      }) => {
        if (
          !opts.key &&
          !opts.backup &&
          !opts.defaultCompare &&
          !opts.clearDefaultCompare
        ) {
          console.log(
            pc.yellow(
              "Please provide --key <key>, --backup <path>, --default-compare <rooms...>, or --clear-default-compare to update config.",
            ),
          );
          return;
        }
        const update: AppConfig & { clearDefaultCompare?: boolean } = {};
        if (opts.key) update.key = opts.key.trim();
        if (opts.backup) update.backupPath = opts.backup.trim();
        if (opts.clearDefaultCompare) {
          update.clearDefaultCompare = true;
        }
        if (opts.defaultCompare) {
          if (opts.defaultCompare.length < 2) {
            console.error(
              pc.red(
                "\n❌ Error: Please provide at least two rooms for default-compare (e.g. --default-compare room1 room2)\n",
              ),
            );
            process.exit(1);
          }
          update.defaultCompareRooms = [
            opts.defaultCompare[0]!.trim().toLowerCase(),
            opts.defaultCompare[1]!.trim().toLowerCase(),
          ];
        }
        saveAppConfig(update);
        console.log(
          pc.green(`\n✅ Configuration updated in ${getWapeConfigFile()}\n`),
        );
      },
    );

  configCmd.action(() => {
    configCmd.outputHelp();
  });
}
