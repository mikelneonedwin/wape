import type {
  input as InquirerInput,
  select as InquirerSelect,
} from "@inquirer/prompts";
import { closeSync, openSync } from "node:fs";
import type { SearchCheckboxConfig } from "./search-checkbox";
import type { SourcePickerConfig } from "./source-picker";

// Interactive prompts load lazily: @inquirer/prompts is one of the heaviest
// module edges in the CLI graph, and piped/single-target invocations never
// prompt at all.
const loadPrompts = () => import("@inquirer/prompts");

export const input = async (options: Parameters<typeof InquirerInput>[0]) =>
  (await loadPrompts()).input(options);

export const select = async <T>(
  options: Parameters<typeof InquirerSelect>[0],
): Promise<T> => (await loadPrompts()).select(options) as Promise<T>;

export async function searchCheckbox<Value>(
  config: SearchCheckboxConfig<Value>,
): Promise<Value[]> {
  const mod = await import("./search-checkbox");
  return mod.searchCheckbox(config);
}

// When stdin is piped (e.g. `wape compare --all | wape source -i`), the data
// stream is already consumed, so keypresses have to come from the controlling
// terminal instead. /dev/tty gives us that terminal as long as one exists.
let devTtyUsable: boolean | null = null;

function devTtyAvailable(): boolean {
  if (devTtyUsable === null) {
    try {
      const fd = openSync("/dev/tty", "r+");
      closeSync(fd);
      devTtyUsable = true;
    } catch {
      devTtyUsable = false;
    }
  }
  return devTtyUsable;
}

export function interactiveInputAvailable(): boolean {
  return Boolean(process.stdin.isTTY) || devTtyAvailable();
}

export async function sourcePicker<Value>(
  config: SourcePickerConfig<Value>,
): Promise<Value | undefined> {
  const mod = await import("./source-picker");
  if (process.stdin.isTTY) {
    return mod.sourcePicker(config);
  }
  if (!devTtyAvailable()) {
    return undefined;
  }
  const fd = openSync("/dev/tty", "r+");
  const { ReadStream } = await import("node:tty");
  const stream = new ReadStream(fd);
  try {
    return await mod.sourcePicker({
      ...config,
      input: stream as unknown as NodeJS.ReadStream,
    });
  } finally {
    stream.destroy();
    try {
      closeSync(fd);
    } catch {
      // The stream may already own the descriptor.
    }
  }
}
