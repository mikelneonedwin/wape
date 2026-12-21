import type { AppDatabase } from "../../db";
import {
  countBurst,
  hashMessageText,
  normalizeMessageTemplate,
  type SenderBurst,
} from "../spam";
import type { RankTraffic } from "./rank";

/**
 * What the backup's message table can tell us about traffic. Older backups
 * lack sender/from_me/message_type columns or the message_system table, so
 * every anti-noise predicate is applied only when the schema supports it.
 */
interface MessageScanCapabilities {
  hasSender: boolean;
  hasFromMe: boolean;
  hasMessageType: boolean;
  hasMessageSystem: boolean;
}

export function messageScanCapabilities(
  db: AppDatabase,
): MessageScanCapabilities {
  let columns = new Set<string>();
  try {
    columns = new Set(
      (
        db.$client.query(`PRAGMA table_info(message)`).all() as {
          name: string;
        }[]
      ).map((column) => column.name),
    );
  } catch {
    // Treat an unreadable schema as the minimal one.
  }
  const hasTable = (name: string): boolean => {
    try {
      return (
        db.$client
          .query(
            `SELECT 1 as ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
          )
          .get(name) !== null
      );
    } catch {
      return false;
    }
  };
  return {
    hasSender: columns.has("sender_jid_row_id"),
    hasFromMe: columns.has("from_me"),
    hasMessageType: columns.has("message_type"),
    hasMessageSystem: hasTable("message_system"),
  };
}

function rankMessageSelect(capabilities: MessageScanCapabilities): string {
  return `SELECT
        c.jid_row_id as groupJidRowId,
        ${capabilities.hasSender ? "m.sender_jid_row_id" : "NULL"} as senderJidRowId,
        m.text_data as textData,
        (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) as timestamp
      FROM message m
      INNER JOIN chat c ON m.chat_row_id = c._id
      ${capabilities.hasMessageSystem ? "LEFT JOIN message_system ms ON ms.message_row_id = m._id" : ""}`;
}

function rankMessageWhere(
  capabilities: MessageScanCapabilities,
  groupPlaceholders: string,
): string {
  const clauses = [
    `c.jid_row_id IN (${groupPlaceholders})`,
    `(CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) >= ?`,
    `(CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) <= ?`,
  ];
  // Traffic is conversation only: system rows (joins, leaves, admin
  // changes) and our own messages are not group activity.
  if (capabilities.hasFromMe) clauses.push(`m.from_me = 0`);
  if (capabilities.hasMessageType) {
    clauses.push(`(m.message_type IS NULL OR m.message_type != 7)`);
  }
  if (capabilities.hasMessageSystem) clauses.push(`ms.message_row_id IS NULL`);
  return clauses.join(" AND ");
}

/**
 * Scans one window of a group's message history. Only conversation counts:
 * system rows and our own messages are filtered in SQL when the backup schema
 * supports it. A sender's volume is not held against them; only messages that
 * repeat one sender's long text or flood invite links inside a short burst are
 * reported as spam, so the score can discount them.
 */
export function scanRankTraffic(options: {
  db: AppDatabase;
  groupJidRowIds: number[];
  cutoffSeconds: number;
  nowSeconds: number;
  startSecondsByGroup: Map<number, number>;
  inviteStartSecondsByGroup: Map<number, number>;
}): Map<number, RankTraffic> {
  const {
    db,
    groupJidRowIds,
    cutoffSeconds,
    nowSeconds,
    startSecondsByGroup,
    inviteStartSecondsByGroup,
  } = options;
  const traffic = new Map<number, RankTraffic>();
  for (const groupJidRowId of groupJidRowIds) {
    traffic.set(groupJidRowId, {
      messages: 0,
      inviteSenderCount: 0,
      spamMessages: 0,
      inviteCodes: new Set(),
    });
  }
  if (groupJidRowIds.length === 0) return traffic;

  const capabilities = messageScanCapabilities(db);
  const placeholders = groupJidRowIds.map(() => "?").join(",");
  const queryStartSeconds = Math.max(
    cutoffSeconds,
    Math.min(
      nowSeconds,
      ...groupJidRowIds.map(
        (groupJidRowId) =>
          startSecondsByGroup.get(groupJidRowId) ?? cutoffSeconds,
      ),
    ),
  );
  const messageRowIter = db.$client
    .query(
      `${rankMessageSelect(capabilities)}
      WHERE ${rankMessageWhere(capabilities, placeholders)}
      ORDER BY m.timestamp ASC`,
    )
    .iterate(...groupJidRowIds, queryStartSeconds, nowSeconds) as Iterable<{
    groupJidRowId: number;
    senderJidRowId: number | null;
    textData: string | null;
    timestamp: number | null;
  }>;

  const inviteSendersByGroup = new Map<number, Set<number>>();
  const burstTrafficByGroup = new Map<number, Map<number, SenderBurst>>();

  for (const row of messageRowIter) {
    if (row.timestamp === null || !Number.isFinite(row.timestamp)) continue;
    const timestampSeconds = row.timestamp;
    const observedStartSeconds =
      startSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
    const inviteStartSeconds =
      inviteStartSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
    if (timestampSeconds < inviteStartSeconds) continue;
    const isObserved = timestampSeconds >= observedStartSeconds;
    const entry = traffic.get(row.groupJidRowId);
    if (!entry) continue;

    let senderTraffic: SenderBurst | null = null;
    if (row.senderJidRowId !== null) {
      let senders = burstTrafficByGroup.get(row.groupJidRowId);
      if (!senders) {
        senders = new Map();
        burstTrafficByGroup.set(row.groupJidRowId, senders);
      }
      senderTraffic = senders.get(row.senderJidRowId) ?? null;
      if (!senderTraffic) {
        senderTraffic = { invites: null, textBursts: new Map() };
        senders.set(row.senderJidRowId, senderTraffic);
      }
    }

    if (isObserved) entry.messages++;

    if (row.textData && row.textData.includes("chat.whatsapp.com")) {
      for (const match of row.textData.matchAll(
        /chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/g,
      )) {
        if (match[1]) entry.inviteCodes.add(match[1]);
      }
      if (row.senderJidRowId !== null) {
        let senders = inviteSendersByGroup.get(row.groupJidRowId);
        if (!senders) {
          senders = new Set();
          inviteSendersByGroup.set(row.groupJidRowId, senders);
        }
        senders.add(row.senderJidRowId);
      }
      if (isObserved && senderTraffic) {
        const burst = countBurst(senderTraffic.invites, timestampSeconds);
        senderTraffic.invites = burst.state;
        if (burst.isSpam) entry.spamMessages++;
      }
    }

    // Repeating one long text is only spam when it happens in a rapid
    // burst. The same text three times over a month is normal conversation;
    // short repeats ("Lol", "❤") are chatter either way. Templates make
    // lightly edited copies (numbers, links changed) count as the same text.
    if (isObserved && senderTraffic && row.textData) {
      const template = normalizeMessageTemplate(row.textData);
      if (template.length >= 30) {
        const hash = hashMessageText(template);
        const burst = countBurst(
          senderTraffic.textBursts.get(hash),
          timestampSeconds,
        );
        senderTraffic.textBursts.set(hash, burst.state);
        if (burst.isSpam) entry.spamMessages++;
      }
    }
  }

  for (const groupJidRowId of groupJidRowIds) {
    const entry = traffic.get(groupJidRowId)!;
    entry.inviteSenderCount =
      inviteSendersByGroup.get(groupJidRowId)?.size ?? 0;
  }
  return traffic;
}

// A campaign needs the same sender and template in this many groups within a
// day. Two groups is too common for ordinary announcements; the measured
// distribution only turns into a clear blast from three upward.
const CROSS_POST_MIN_GROUPS = 3;
const CROSS_POST_WINDOW_SECONDS = 24 * 60 * 60;

interface CrossPostEntry {
  windowStart: number;
  firstGroup: number;
  firstCount: number;
  otherGroups: Map<number, number> | null;
}

/**
 * Finds senders who broadcast the same template across several groups in a
 * day. This is the shape spam campaigns take: each copy looks ordinary inside
 * one group, but the same account posting it in many groups at once is not
 * conversation. Returns spam message counts per group.
 */
export function scanCrossGroupSpam(options: {
  db: AppDatabase;
  cutoffSeconds: number;
  nowSeconds: number;
  startSecondsByGroup: Map<number, number>;
}): Map<number, number> {
  const { db, cutoffSeconds, nowSeconds, startSecondsByGroup } = options;
  const capabilities = messageScanCapabilities(db);
  const spamByGroup = new Map<number, number>();
  if (!capabilities.hasSender) return spamByGroup;

  // A community appears twice in a backup, as a root chat and as its
  // announcement group, and the announcement group is the full record. Skip
  // the root so one community cannot count as two groups in a campaign.
  let hasChatGroupType: boolean;
  try {
    hasChatGroupType = (
      db.$client.query(`PRAGMA table_info(chat)`).all() as { name: string }[]
    ).some((column) => column.name === "group_type");
  } catch {
    hasChatGroupType = false;
  }
  const groupScope = `SELECT j._id FROM jid j JOIN chat ch ON ch.jid_row_id = j._id WHERE j.server = 'g.us'${hasChatGroupType ? " AND (ch.group_type IS NULL OR ch.group_type != 1)" : ""}`;

  const entries = new Map<string, CrossPostEntry>();
  try {
    const messageRowIter = db.$client
      .query(
        `${rankMessageSelect(capabilities)}
      WHERE ${rankMessageWhere(capabilities, groupScope)}
      ORDER BY m.timestamp ASC`,
      )
      .iterate(cutoffSeconds, nowSeconds) as Iterable<{
      groupJidRowId: number;
      senderJidRowId: number | null;
      textData: string | null;
      timestamp: number | null;
    }>;
    for (const row of messageRowIter) {
      if (row.senderJidRowId === null || !row.textData) continue;
      if (row.timestamp === null || !Number.isFinite(row.timestamp)) continue;
      const timestampSeconds = row.timestamp;
      const observedStartSeconds =
        startSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
      if (timestampSeconds < observedStartSeconds) continue;
      const template = normalizeMessageTemplate(row.textData);
      // Invite-only posts are already measured by invite diversity, and short
      // templates ("hi", "lol") would match half the room.
      if (template.length < 30 || template.startsWith("invite:")) continue;
      const key = `${row.senderJidRowId}:${hashMessageText(template)}`;
      const entry = entries.get(key);
      // Rows arrive in timestamp order, so a campaign cluster is a sliding
      // day: a lone copy weeks earlier cannot disqualify today's blast, and
      // copies spread past a day start a fresh cluster.
      if (
        !entry ||
        timestampSeconds - entry.windowStart > CROSS_POST_WINDOW_SECONDS
      ) {
        entries.set(key, {
          windowStart: timestampSeconds,
          firstGroup: row.groupJidRowId,
          firstCount: 1,
          otherGroups: null,
        });
        continue;
      }
      if (entry.otherGroups) {
        entry.otherGroups.set(
          row.groupJidRowId,
          (entry.otherGroups.get(row.groupJidRowId) ?? 0) + 1,
        );
      } else if (row.groupJidRowId !== entry.firstGroup) {
        entry.otherGroups = new Map([
          [entry.firstGroup, entry.firstCount],
          [row.groupJidRowId, 1],
        ]);
      } else {
        entry.firstCount++;
      }
    }
  } catch {
    // Backups without group chats or a jid table simply have no campaign
    // signal; the per-group measures still stand.
    return spamByGroup;
  }

  for (const entry of entries.values()) {
    if (!entry.otherGroups) continue;
    if (entry.otherGroups.size < CROSS_POST_MIN_GROUPS) continue;
    for (const [groupJidRowId, count] of entry.otherGroups) {
      spamByGroup.set(
        groupJidRowId,
        (spamByGroup.get(groupJidRowId) ?? 0) + count,
      );
    }
  }
  return spamByGroup;
}
