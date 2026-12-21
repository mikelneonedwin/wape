import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface Room {
  id: string;
  groupIds?: (string | number)[];
  groupJidRowIds?: (string | number)[];
  groupNames: string[];
  targetList?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AppConfig {
  key?: string;
  backupPath?: string;
  defaultCompareRooms?: [string, string];
  updatedAt?: number;
}

export interface WapeConfigFile {
  version: string;
  key?: string;
  backupPath?: string;
  defaultCompareRooms?: [string, string];
  updatedAt?: number;
}

export interface IgnoredGroup {
  jid: string;
  subject: string;
  communityName?: string | null;
  ignoredAt: number;
}

export interface RoomRankIgnore {
  roomId: string;
  jid: string;
  label: string;
  ignoredAt: number;
}

export interface ContactProvenanceSource {
  sourceType: string;
  sourceLabel: string;
  ownerPhone: string | null;
  scannedAt: number;
  groups: Array<{
    jid: string;
    subject: string;
    communityName: string | null;
  }>;
}

export interface ContactProvenanceGroup {
  jid: string;
  subject: string;
  communityName: string | null;
  rooms?: string[];
  sources: Array<{
    sourceType: string;
    sourceLabel: string;
    ownerPhone: string | null;
    scannedAt: number;
  }>;
}

export interface ContactProvenance {
  phone: string;
  groups: ContactProvenanceGroup[];
  sources: ContactProvenanceSource[];
  rooms: string[];
  lists: string[];
  totalGroupsCount: number;
}

export function getWapeDir(): string {
  const dir = process.env.WAPE_HOME
    ? resolve(process.env.WAPE_HOME)
    : join(homedir(), ".wape");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getWapeConfigFile(): string {
  return join(getWapeDir(), "config.json");
}

export function getRoomsConfigFile(): string {
  return join(getWapeDir(), "rooms.json");
}

export function getSavedLinksFile(): string {
  return join(getWapeDir(), "links.json");
}

export function getIgnoredGroupsConfigFile(): string {
  return join(getWapeDir(), "ignored-groups.json");
}

export function getComparisonsFile(): string {
  return join(getWapeDir(), "comparisons.json");
}

export function getLastAdhocScanFile(): string {
  return join(tmpdir(), "wape-last-adhoc-scan.txt");
}

export function getAppConfig(): AppConfig {
  const file = getWapeConfigFile();
  if (!existsSync(file)) {
    return {};
  }
  try {
    const raw = readFileSync(file, "utf-8");
    return JSON.parse(raw) as AppConfig;
  } catch {
    return {};
  }
}

export function saveAppConfig(
  config: AppConfig & { clearDefaultCompare?: boolean },
): void {
  const file = getWapeConfigFile();
  const current = getAppConfig();
  const { clearDefaultCompare: _clearDefaultCompare, ...configValues } = config;
  const updated: WapeConfigFile = {
    version: "1.0.0",
    ...current,
    ...configValues,
    updatedAt: config.updatedAt ?? Date.now(),
  };
  if (
    config.clearDefaultCompare ||
    (config.defaultCompareRooms === undefined &&
      "defaultCompareRooms" in config)
  ) {
    delete updated.defaultCompareRooms;
  }
  writeFileSync(file, JSON.stringify(updated, null, 2), "utf-8");
}
