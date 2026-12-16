import { emitKeypressEvents } from "node:readline";
import pc from "picocolors";
import figures from "@inquirer/figures";

export interface SourcePickerItem<Value> {
  name: string;
  value: Value;
}

export interface SourcePickerConfig<Value> {
  message: string;
  items: readonly SourcePickerItem<Value>[];
  pageSize?: number;
  renderDetail: (item: SourcePickerItem<Value>) => string;
  /** Stream to read keys from. Defaults to process.stdin. */
  input?: NodeJS.ReadStream;
}

/**
 * A read-only interactive list: arrow keys move focus and only the focused
 * item's detail is rendered. Each frame fully clears the screen instead of
 * erasing a counted number of lines, because source reports contain emoji and
 * ambiguous-width characters that make terminal row counts unreliable.
 * Enter, Esc, q or Ctrl+C exits and resolves with the focused value.
 */
export function sourcePicker<Value>(
  config: SourcePickerConfig<Value>,
): Promise<Value | undefined> {
  return new Promise((resolve) => {
    const { pageSize = 12 } = config;
    const input = (config.input ?? process.stdin) as NodeJS.ReadStream & {
      setRawMode?: (mode: boolean) => void;
    };
    const output = process.stdout;
    const total = config.items.length;
    let active = 0;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      const item = config.items[active];
      output.write("\n");
      if (item) {
        output.write(
          `${pc.green(figures.tick)} ${pc.bold(config.message)} ${item.name}\n`,
        );
      }
      resolve(item?.value);
    };

    const render = () => {
      // Fit the whole frame inside the terminal: shrink the list window and
      // truncate the detail panel when rows are scarce, so nothing scrolls.
      const termRows = Math.max(16, output.rows || 24);
      const listSize = Math.max(4, Math.min(pageSize, termRows - 14));
      const detailBudget = Math.max(3, termRows - listSize - 6);

      const lines: string[] = [];
      lines.push(`${pc.cyan("?")} ${pc.bold(config.message)}`);
      lines.push("");

      if (total === 0) {
        lines.push(pc.yellow("  (no items)"));
      } else {
        const half = Math.floor(listSize / 2);
        const start = Math.max(0, Math.min(active - half, total - listSize));
        const end = Math.min(total, start + listSize);
        for (let i = start; i < end; i++) {
          const item = config.items[i]!;
          const isActive = i === active;
          const cursor = isActive ? pc.cyan(figures.pointer) : " ";
          const label = isActive
            ? pc.cyan(pc.bold(item.name))
            : pc.dim(item.name);
          lines.push(`${cursor} ${label}`);
        }
      }

      lines.push("");
      lines.push(pc.dim("─".repeat(60)));

      const activeItem = config.items[active];
      const detailText = activeItem
        ? config.renderDetail(activeItem).trim() || "(no details)"
        : "(no item)";
      const detailLines = detailText.split("\n");
      if (detailLines.length > detailBudget) {
        const hidden = detailLines.length - (detailBudget - 1);
        lines.push(
          ...detailLines.slice(0, detailBudget - 1),
          pc.dim(
            `  … ${hidden} more line(s), full report: wape source ${String(activeItem?.value ?? "")}`,
          ),
        );
      } else {
        lines.push(...detailLines);
      }

      lines.push("");
      lines.push(
        pc.dim(`${pc.bold("↑↓")} navigate • ${pc.bold("⏎/esc/q")} exit`),
      );

      output.write("\x1b[2J\x1b[H" + lines.join("\n") + "\x1b[?25l");
    };

    const onKeypress = (
      _chunk: string,
      key?: { name?: string; ctrl?: boolean },
    ) => {
      if (
        key?.name === "return" ||
        key?.name === "enter" ||
        key?.name === "escape" ||
        key?.name === "q" ||
        (key?.ctrl && key?.name === "c")
      ) {
        finish();
        return;
      }
      if (total === 0) return;
      if (key?.name === "up") {
        active = (active - 1 + total) % total;
        render();
      } else if (key?.name === "down") {
        active = (active + 1) % total;
        render();
      }
    };

    const onEnd = () => finish();

    const cleanup = () => {
      input.off("keypress", onKeypress);
      input.off("end", onEnd);
      input.off("close", onEnd);
      if (typeof input.setRawMode === "function") {
        try {
          input.setRawMode(false);
        } catch {
          // Best effort: the stream may already be closed.
        }
      }
      output.write("\x1b[?25h");
    };

    emitKeypressEvents(input);
    if (typeof input.setRawMode === "function") {
      try {
        input.setRawMode(true);
      } catch {
        // Non-TTY streams cannot enter raw mode; keypress events still work.
      }
    }
    input.on("keypress", onKeypress);
    input.on("end", onEnd);
    input.on("close", onEnd);
    if (typeof input.resume === "function") {
      input.resume();
    }
    render();
  });
}
