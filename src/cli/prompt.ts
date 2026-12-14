import type {
  input as InquirerInput,
  select as InquirerSelect,
} from "@inquirer/prompts";
import type { SearchCheckboxConfig } from "./search-checkbox";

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
