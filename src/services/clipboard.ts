import { spawn } from "node:child_process";

function copyViaXclip(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const proc = spawn("xclip", ["-selection", "clipboard"], {
        stdio: ["pipe", "ignore", "ignore"],
      });
      proc.on("error", () => resolve(false));
      proc.on("close", (code) => resolve(code === 0));
      proc.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

type ClipboardWriter = (text: string) => Promise<boolean>;

/**
 * Writes to the real system clipboard: xclip on Linux when available,
 * falling back to clipboardy.
 */
async function writeToSystemClipboard(text: string): Promise<boolean> {
  if (process.platform === "linux") {
    const xclipSuccess = await copyViaXclip(text);
    if (xclipSuccess) return true;
  }

  try {
    // Loaded lazily: clipboardy is one of the heaviest imports in the CLI and
    // is only needed when the native xclip path above did not succeed.
    const { default: clipboardy } = await import("clipboardy");
    await clipboardy.write(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies plain text to the system clipboard across OSes (macOS, Windows, Linux, WSL).
 * Uses native xclip on Linux when available to prevent daemon drop-outs, falling back to clipboardy.
 * Fails gracefully if no display/clipboard daemon is available in headless environments.
 * Set WAPE_DISABLE_CLIPBOARD to skip the copy entirely, for tests and scripted runs
 * that must not overwrite the clipboard of the machine they run on.
 *
 * The writer is injectable so tests can exercise the copy logic with a fake
 * instead of overwriting the clipboard of the machine running them.
 */
export async function copyToClipboard(
  text: string,
  write: ClipboardWriter = writeToSystemClipboard,
): Promise<boolean> {
  if (process.env.WAPE_DISABLE_CLIPBOARD) return false;
  return write(text);
}
