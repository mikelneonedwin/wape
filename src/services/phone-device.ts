import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseUiHierarchy, type UiNode } from "./ui-hierarchy";

const execFileAsync = promisify(execFile);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

export type ScrollDirection = "forward" | "backward";

export interface ScreenSize {
  width: number;
  height: number;
}

export interface PhoneDriver {
  getScreenSize(): Promise<ScreenSize>;
  dumpHierarchy(): Promise<UiNode[]>;
  swipe(direction: ScrollDirection, distanceFraction?: number): Promise<void>;
  tap(point: { x: number; y: number }): Promise<void>;
  longPress(point: { x: number; y: number }): Promise<void>;
  pressBack(): Promise<void>;
  bringWhatsAppForward(): Promise<void>;
}

export type AdbErrorCode =
  | "adb-unavailable"
  | "no-device"
  | "unauthorized"
  | "multiple-devices"
  | "device-lost"
  | "hierarchy-unavailable"
  | "command-failed";

export class AdbDeviceError extends Error {
  readonly code: AdbErrorCode;
  readonly recoverable: boolean;

  constructor(code: AdbErrorCode, message: string, recoverable = false) {
    super(message);
    this.name = "AdbDeviceError";
    this.code = code;
    this.recoverable = recoverable;
  }
}

export interface AdbRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type AdbRunner = (
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<AdbRunResult>;

const defaultRunner: AdbRunner = async (args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(
      resolveAdbExecutable(),
      [...args],
      {
        timeout: options?.timeoutMs ?? 30_000,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const err = error as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
    };
    if (err && typeof err.stdout === "string") {
      return {
        stdout: err.stdout,
        stderr: err.stderr ?? "",
        exitCode: typeof err.code === "number" ? err.code : 1,
      };
    }
    throw error;
  }
};

export function resolveAdbExecutable(): string {
  return process.env.WAPE_ADB_PATH?.trim() || "adb";
}

export interface AttachedDevice {
  serial: string;
  state: string;
}

export function parseAdbDevices(output: string): AttachedDevice[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("List of devices"))
    .map((line) => {
      const [serial = "", state = ""] = line.split(/\s+/);
      return { serial, state };
    })
    .filter((device) => device.serial.length > 0);
}

const deviceHint =
  "Connect your phone with a USB cable, unlock it, enable USB debugging, and accept the debugging prompt on the phone if one appears.";

export async function resolveAdbDevice(options?: {
  serial?: string;
  runner?: AdbRunner;
}): Promise<{ serial: string; driver: AdbPhoneDevice }> {
  const runner = options?.runner ?? defaultRunner;
  let listing: AdbRunResult;
  try {
    listing = await runner(["devices"], { timeoutMs: 15_000 });
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new AdbDeviceError(
        "adb-unavailable",
        "adb was not found. Install the Android platform tools so the `adb` command is on your PATH, or set WAPE_ADB_PATH to the full path of your adb binary.",
      );
    }
    throw new AdbDeviceError(
      "command-failed",
      `Running adb failed (${errorMessage(error)}). ${deviceHint}`,
    );
  }
  if (listing.exitCode !== 0) {
    throw new AdbDeviceError(
      "command-failed",
      `adb devices failed. ${deviceHint} ${listing.stderr.trim()}`.trim(),
    );
  }

  const devices = parseAdbDevices(listing.stdout);
  const requested = options?.serial?.trim();
  if (requested) {
    const match = devices.find((device) => device.serial === requested);
    if (!match) {
      const known = devices.length
        ? `Connected device(s): ${devices.map((d) => `${d.serial} (${d.state})`).join(", ")}.`
        : "No devices are connected right now.";
      throw new AdbDeviceError(
        "device-lost",
        `No connected device matches --serial ${requested}. ${known} ${deviceHint}`,
      );
    }
    if (match.state !== "device") {
      throw new AdbDeviceError(
        match.state === "unauthorized" ? "unauthorized" : "device-lost",
        `Device ${match.serial} is ${match.state}, not ready. Unlock the phone and accept the USB debugging prompt if one appears.`,
        true,
      );
    }
    return {
      serial: match.serial,
      driver: new AdbPhoneDevice(match.serial, runner),
    };
  }

  const ready = devices.filter((device) => device.state === "device");
  if (ready.length === 1) {
    return {
      serial: ready[0]!.serial,
      driver: new AdbPhoneDevice(ready[0]!.serial, runner),
    };
  }
  if (ready.length > 1) {
    throw new AdbDeviceError(
      "multiple-devices",
      `More than one device is connected (${ready.map((d) => d.serial).join(", ")}). Pass --serial <serial> to choose which phone wape should scroll.`,
    );
  }

  const unauthorized = devices.find(
    (device) => device.state === "unauthorized",
  );
  if (unauthorized) {
    throw new AdbDeviceError(
      "unauthorized",
      `Device ${unauthorized.serial} has not authorized this computer yet. Unlock the phone and accept the USB debugging prompt if one appears.`,
      true,
    );
  }
  throw new AdbDeviceError(
    "no-device",
    `No Android device is connected. ${deviceHint}`,
    true,
  );
}

const defaultScreenSize: ScreenSize = { width: 1080, height: 2400 };

export function parseScreenSize(output: string): ScreenSize | null {
  const lines = output.split(/\r?\n/);
  const override = lines.find((line) => /override size/i.test(line));
  const physical = lines.find((line) => /physical size/i.test(line));
  for (const line of [override, physical]) {
    const match = line?.match(/(\d+)\s*x\s*(\d+)/);
    if (match) {
      return {
        width: Number.parseInt(match[1]!, 10),
        height: Number.parseInt(match[2]!, 10),
      };
    }
  }
  const bare = output.match(/(\d+)\s*x\s*(\d+)/);
  if (bare) {
    return {
      width: Number.parseInt(bare[1]!, 10),
      height: Number.parseInt(bare[2]!, 10),
    };
  }
  return null;
}

export class AdbPhoneDevice implements PhoneDriver {
  readonly serial: string;
  private readonly runner: AdbRunner;
  private cachedSize: ScreenSize | null = null;

  constructor(serial: string, runner: AdbRunner = defaultRunner) {
    this.serial = serial;
    this.runner = runner;
  }

  private async run(
    args: readonly string[],
    options?: { timeoutMs?: number; tolerateFailure?: boolean },
  ): Promise<AdbRunResult> {
    let result: AdbRunResult;
    try {
      result = await this.runner(["-s", this.serial, ...args], options);
    } catch (error) {
      throw new AdbDeviceError(
        "device-lost",
        `Lost contact with device ${this.serial} (${errorMessage(error)}). ${deviceHint}`,
      );
    }
    if (result.exitCode !== 0 && !options?.tolerateFailure) {
      const detail = (result.stderr || result.stdout).trim();
      throw new AdbDeviceError(
        "command-failed",
        `adb ${args.join(" ")} failed on ${this.serial}${detail ? `: ${detail}` : ""}.`,
      );
    }
    return result;
  }

  async getScreenSize(): Promise<ScreenSize> {
    if (this.cachedSize) return this.cachedSize;
    const result = await this.run(["shell", "wm", "size"], {
      timeoutMs: 15_000,
      tolerateFailure: true,
    });
    this.cachedSize =
      parseScreenSize(`${result.stdout}\n${result.stderr}`) ??
      defaultScreenSize;
    return this.cachedSize;
  }

  async dumpHierarchy(): Promise<UiNode[]> {
    const attempts: (() => Promise<AdbRunResult>)[] = [
      () =>
        this.runner(
          ["-s", this.serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
          { timeoutMs: 30_000 },
        ),
      async () => {
        await this.run(
          ["shell", "uiautomator", "dump", "/sdcard/wape_window_dump.xml"],
          { timeoutMs: 30_000, tolerateFailure: true },
        );
        return this.run(["exec-out", "cat", "/sdcard/wape_window_dump.xml"], {
          timeoutMs: 15_000,
          tolerateFailure: true,
        });
      },
    ];

    let lastDetail = "";
    // Two rounds, because a wireless adb connection can drop for a moment
    // in the middle of a long sweep and a single failed dump should not
    // abandon the whole search.
    for (let round = 0; round < 2; round++) {
      for (const attempt of attempts) {
        let result: AdbRunResult;
        try {
          result = await attempt();
        } catch (error) {
          lastDetail = errorMessage(error);
          continue;
        }
        lastDetail = result.stderr.trim();
        if (result.exitCode !== 0 && !result.stdout.includes("<hierarchy")) {
          continue;
        }
        try {
          return parseUiHierarchy(result.stdout);
        } catch {
          continue;
        }
      }
      if (round === 0) {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }
    throw new AdbDeviceError(
      "hierarchy-unavailable",
      `Could not read the screen of device ${this.serial} with uiautomator dump${lastDetail ? ` (${lastDetail})` : ""}. Make sure the phone is unlocked and USB debugging is enabled, then try again.`,
      true,
    );
  }

  async swipe(
    direction: ScrollDirection,
    distanceFraction = 0.44,
  ): Promise<void> {
    const { width, height } = await this.getScreenSize();
    const x = Math.round(width / 2);
    const centerY = height / 2;
    const halfDistance = (height * distanceFraction) / 2;
    const fromY = Math.round(
      direction === "forward" ? centerY + halfDistance : centerY - halfDistance,
    );
    const toY = Math.round(
      direction === "forward" ? centerY - halfDistance : centerY + halfDistance,
    );
    await this.run(
      [
        "shell",
        "input",
        "swipe",
        String(x),
        String(fromY),
        String(x),
        String(toY),
        "320",
      ],
      { timeoutMs: 15_000 },
    );
  }

  async longPress(point: { x: number; y: number }): Promise<void> {
    const x = String(Math.round(point.x));
    const y = String(Math.round(point.y));
    await this.run(["shell", "input", "swipe", x, y, x, y, "650"], {
      timeoutMs: 15_000,
    });
  }

  async pressBack(): Promise<void> {
    await this.run(["shell", "input", "keyevent", "4"], {
      timeoutMs: 15_000,
    });
  }

  async tap(point: { x: number; y: number }): Promise<void> {
    await this.run(
      [
        "shell",
        "input",
        "tap",
        String(Math.round(point.x)),
        String(Math.round(point.y)),
      ],
      { timeoutMs: 15_000 },
    );
  }

  async bringWhatsAppForward(): Promise<void> {
    await this.run(
      [
        "shell",
        "monkey",
        "-p",
        "com.whatsapp",
        "-c",
        "android.intent.category.LAUNCHER",
        "1",
      ],
      { timeoutMs: 20_000, tolerateFailure: true },
    );
  }
}
