import type { AppConfig } from "../store/config";

export const SYNC_PROTOCOL_VERSION = 3;

export interface SyncListRecord {
  name: string;
  isGlobal: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SyncContactRecord {
  phone: string;
  createdAt: number;
}

export interface SyncListContactRecord {
  listName: string;
  phone: string;
}

export interface SyncSourceRecord {
  type: string;
  label: string;
  ownerPhone: string | null;
  // Optional so snapshots from older peers without the column still merge.
  ownerLid?: string | null;
  scannedAt: number;
}

export interface SyncGroupRecord {
  sourceType: string;
  sourceLabel: string;
  jid: string;
  subject: string;
  communityName: string | null;
  // Optional so snapshots from older peers without the column still merge.
  groupType?: number | null;
  participantCount?: number | null;
  participantCountAt?: number | null;
}

export interface SyncContactGroupSourceRecord {
  phone: string;
  sourceType: string;
  sourceLabel: string;
  jid: string;
}

export interface SyncMonitoredContactRecord {
  phone: string;
  createdAt: number;
  // Optional so snapshots from older peers without room filters still merge.
  roomIds?: string[];
  roomsUpdatedAt?: number;
}

export interface SyncMonitorSightingRecord {
  phone: string;
  groupJid: string;
  groupSubject: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface SyncRoomRecord {
  id: string;
  targetList: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SyncRoomGroupRecord {
  roomId: string;
  groupId: string;
  groupName: string;
  sortOrder: number;
}

export interface SyncSavedLinkRecord {
  url: string;
  savedAt: number;
}

export interface SyncIgnoredGroupRecord {
  jid: string;
  subject: string;
  communityName: string | null;
  ignoredAt: number;
}

export interface SyncRoomRankIgnoreRecord {
  roomId: string;
  jid: string;
  label: string;
  ignoredAt: number;
}

export interface SyncNotedComparisonRecord {
  targetsKey: string;
  notedAt: number;
}

export interface SyncNotedComparisonContactRecord {
  targetsKey: string;
  phone: string;
}

export interface SyncDatabaseSnapshot {
  lists: SyncListRecord[];
  contacts: SyncContactRecord[];
  listContacts: SyncListContactRecord[];
  sources: SyncSourceRecord[];
  groups: SyncGroupRecord[];
  contactGroupSources: SyncContactGroupSourceRecord[];
  // Optional so snapshots from older peers without monitors still merge.
  monitoredContacts?: SyncMonitoredContactRecord[];
  monitorSightings?: SyncMonitorSightingRecord[];
  rooms: SyncRoomRecord[];
  roomGroups: SyncRoomGroupRecord[];
  savedLinks: SyncSavedLinkRecord[];
  ignoredGroups: SyncIgnoredGroupRecord[];
  roomRankIgnores: SyncRoomRankIgnoreRecord[];
  notedComparisons: SyncNotedComparisonRecord[];
  notedComparisonContacts: SyncNotedComparisonContactRecord[];
}

export interface SyncConfigSnapshot {
  config: AppConfig;
  updatedAt: number;
}

export interface SyncDeviceInfo {
  hostname: string;
  platform: string;
  nonce: string;
}

export interface SyncSnapshot {
  version: typeof SYNC_PROTOCOL_VERSION;
  generatedAt: number;
  device: SyncDeviceInfo;
  config: SyncConfigSnapshot;
  database: SyncDatabaseSnapshot;
}

export interface SyncReceivedCounts {
  lists: number;
  contacts: number;
  listContacts: number;
  sources: number;
  groups: number;
  contactGroupSources: number;
  monitoredContacts: number;
  monitorSightings: number;
  rooms: number;
  roomGroups: number;
  savedLinks: number;
  ignoredGroups: number;
  roomRankIgnores: number;
  notedComparisons: number;
  notedComparisonContacts: number;
  configFields: number;
}

export interface SyncApplyResult {
  received: SyncReceivedCounts;
  totalReceived: number;
  configUpdated: boolean;
}

export interface SyncPeer {
  address: string;
  port: number;
  nonce: string;
  hostname?: string;
  source: "discovery" | "request";
}

export interface SyncRunResult {
  role: "initiator" | "responder";
  peer: SyncPeer;
  received: SyncReceivedCounts;
  totalReceived: number;
  peerReceived?: SyncReceivedCounts;
  peerTotalReceived?: number;
  durationMs: number;
}

export interface SyncRunOptions {
  syncId: string;
  timeoutMs?: number;
  onStatus?: (message: string) => void;
}
