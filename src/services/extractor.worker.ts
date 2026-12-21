import { Database } from "bun:sqlite";
import { normalizeNigerianPhoneNumber } from "./phone";
import {
  countBurst,
  hashMessageText,
  normalizeMessageTemplate,
  type SenderBurst,
} from "./spam";

// Parallel extractor chunks. SQL mirrors the primary queries in
// extractor.ts (keep in sync); failures report back for sequential fallback.

declare const self: {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: unknown) => void;
};

interface WorkerRequest {
  kind: string;
  dbPath: string;
  jids?: number[];
  recentCutoff?: number;
  cutoffSeconds?: number;
  nowSeconds?: number;
  groupStarts?: {
    jid: number;
    startSeconds: number;
    inviteStartSeconds: number;
  }[];
  selfJidRowIds?: number[];
}

function openReadonly(dbPath: string): Database {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA cache_size = -65536;");
    db.exec("PRAGMA mmap_size = 268435456;");
    db.exec("PRAGMA temp_store = MEMORY;");
  } catch {
    // Ignore pragma errors on restricted handles
  }
  return db;
}

const LINK_REGEX = /(?:https?:\/\/)?chat\.whatsapp.com\/([a-zA-Z0-9_-]+)/gi;

function collectInviteCodes(texts: string[]): string[] {
  const codes: string[] = [];
  for (const text of texts) {
    LINK_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LINK_REGEX.exec(text)) !== null) {
      if (match[1]) codes.push(match[1]);
    }
  }
  return codes;
}

function handleExitableBatch(db: Database, req: WorkerRequest) {
  const jids = req.jids ?? [];
  const recentCutoff = req.recentCutoff ?? 0;
  const placeholders = jids.map(() => "?").join(",");
  return db
    .query(
      `SELECT
         c.jid_row_id as jidRowId,
         count(m._id) as total,
         min(m.timestamp) as minTs,
         max(m.timestamp) as maxTs,
         sum(CASE WHEN m.message_type = 7 OR ms.message_row_id IS NOT NULL THEN 1 ELSE 0 END) as systemCount,
         sum(CASE WHEN m.text_data GLOB '*[^ ]*' THEN 1 ELSE 0 END) as textCount,
         sum(CASE WHEN m.text_data LIKE '%http://%' OR m.text_data LIKE '%https://%' THEN 1 ELSE 0 END) as linkCount,
         sum(CASE WHEN m.timestamp >= ? THEN 1 ELSE 0 END) as recentTotal,
         sum(CASE WHEN m.timestamp >= ? AND (m.message_type = 7 OR ms.message_row_id IS NOT NULL) THEN 1 ELSE 0 END) as recentSystem
       FROM chat c
       JOIN message m ON m.chat_row_id = c._id
       LEFT JOIN message_system ms ON m._id = ms.message_row_id
       WHERE c.jid_row_id IN (${placeholders})
       GROUP BY c.jid_row_id`,
    )
    .all(recentCutoff, recentCutoff, ...jids);
}

function participantPhoneRows(
  db: Database,
  jids: number[],
): {
  groupJidRowId: number;
  userJidRowId: number;
  addTimestamp: number | null;
  phone: string | null;
}[] {
  const placeholders = jids.map(() => "?").join(",");
  try {
    return db
      .query(
        `SELECT
           gpu.group_jid_row_id as groupJidRowId,
           gpu.user_jid_row_id as userJidRowId,
           gpu.add_timestamp as addTimestamp,
           COALESCE(
             CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
             CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
           ) as phone
         FROM group_participant_user gpu
         LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
         LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
         LEFT JOIN jid pj ON jm.jid_row_id = pj._id
         WHERE gpu.group_jid_row_id IN (${placeholders})`,
      )
      .all(...jids) as {
      groupJidRowId: number;
      userJidRowId: number;
      addTimestamp: number | null;
      phone: string | null;
    }[];
  } catch {
    return db
      .query(
        `SELECT
           gpu.group_jid_row_id as groupJidRowId,
           gpu.user_jid_row_id as userJidRowId,
           gpu.add_timestamp as addTimestamp,
           CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
         FROM group_participant_user gpu
         LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
         WHERE gpu.group_jid_row_id IN (${placeholders})`,
      )
      .all(...jids) as {
      groupJidRowId: number;
      userJidRowId: number;
      addTimestamp: number | null;
      phone: string | null;
    }[];
  }
}

function tableExists(db: Database, name: string): boolean {
  return (
    db
      .query(
        `SELECT 1 as ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
      )
      .get(name) !== null
  );
}

function messageColumns(db: Database): Set<string> {
  try {
    return new Set(
      (db.query(`PRAGMA table_info(message)`).all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
  } catch {
    return new Set();
  }
}

function handleRankChunk(db: Database, req: WorkerRequest) {
  const jids = req.jids ?? [];
  const cutoffSeconds = req.cutoffSeconds ?? 0;
  const nowSeconds = req.nowSeconds ?? 0;
  const startByGroup = new Map<number, number>(
    (req.groupStarts ?? []).map((groupStart) => [
      groupStart.jid,
      groupStart.startSeconds,
    ]),
  );
  const inviteStartByGroup = new Map<number, number>(
    (req.groupStarts ?? []).map((groupStart) => [
      groupStart.jid,
      groupStart.inviteStartSeconds,
    ]),
  );
  const selfJidRowIds = new Set(req.selfJidRowIds ?? []);
  const stats = new Map<
    number,
    {
      totalMembers: number;
      identifiableMembers: number;
      nigerianCount: number;
      newMembers: number;
      newIdentifiableMembers: number;
      newNigerianCount: number;
    }
  >();
  for (const row of participantPhoneRows(db, jids)) {
    let s = stats.get(row.groupJidRowId);
    if (!s) {
      s = {
        totalMembers: 0,
        identifiableMembers: 0,
        nigerianCount: 0,
        newMembers: 0,
        newIdentifiableMembers: 0,
        newNigerianCount: 0,
      };
      stats.set(row.groupJidRowId, s);
    }
    s.totalMembers++;
    const hasPhone = row.phone !== null && row.phone.trim().length > 0;
    if (hasPhone) s.identifiableMembers++;
    const isNigerian =
      hasPhone && normalizeNigerianPhoneNumber(row.phone!) !== null;
    if (isNigerian) s.nigerianCount++;
    if (row.addTimestamp !== null) {
      const timestampSeconds =
        row.addTimestamp > 1000000000000
          ? row.addTimestamp / 1000
          : row.addTimestamp;
      const observedStartSeconds =
        startByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
      const isObservedJoin =
        timestampSeconds >= observedStartSeconds &&
        timestampSeconds <= nowSeconds &&
        !(
          observedStartSeconds > cutoffSeconds &&
          selfJidRowIds.has(row.userJidRowId)
        );
      if (isObservedJoin) {
        s.newMembers++;
        if (hasPhone) s.newIdentifiableMembers++;
        if (isNigerian) s.newNigerianCount++;
      }
    }
  }

  const placeholders = jids.map(() => "?").join(",");
  const queryCutoffSeconds = Math.max(
    cutoffSeconds,
    Math.min(
      nowSeconds,
      ...jids.map((jid) => inviteStartByGroup.get(jid) ?? cutoffSeconds),
    ),
  );
  // Traffic only counts conversation: system rows (joins, leaves, admin
  // changes) and our own messages are not group activity. Older backups may
  // not have these columns or the message_system table, so each predicate is
  // applied only when the schema supports it.
  const columns = messageColumns(db);
  const hasSender = columns.has("sender_jid_row_id");
  const hasFromMe = columns.has("from_me");
  const hasMessageType = columns.has("message_type");
  const hasMessageSystem = tableExists(db, "message_system");
  const whereClauses = [
    `c.jid_row_id IN (${placeholders})`,
    `(CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) >= ?`,
    `(CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) <= ?`,
  ];
  if (hasFromMe) whereClauses.push(`m.from_me = 0`);
  if (hasMessageType) {
    whereClauses.push(`(m.message_type IS NULL OR m.message_type != 7)`);
  }
  if (hasMessageSystem) whereClauses.push(`ms.message_row_id IS NULL`);
  // No local fallback here: a failure must report back so the caller runs
  // its sequential path, which has the invite-only fallback query. Rows are
  // streamed and filtered per group so short tenure groups only count
  // messages and invites since the owner joined, within the ranking window.
  const messageRowIter = db
    .query(
      `SELECT
           c.jid_row_id as groupJidRowId,
           ${hasSender ? "m.sender_jid_row_id" : "NULL"} as senderJidRowId,
           m.text_data as textData,
           (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) as timestamp
         FROM message m
         INNER JOIN chat c ON m.chat_row_id = c._id
         ${hasMessageSystem ? "LEFT JOIN message_system ms ON ms.message_row_id = m._id" : ""}
         WHERE ${whereClauses.join(" AND ")}
         ORDER BY m.timestamp ASC`,
    )
    .iterate(...jids, queryCutoffSeconds, nowSeconds) as Iterable<{
    groupJidRowId: number;
    senderJidRowId: number | null;
    textData: string | null;
    timestamp: number | null;
  }>;

  const messagesByGroup = new Map<number, number>();
  const inviteSendersByGroup = new Map<number, Set<number>>();
  const invitesByGroup = new Map<number, Set<string>>();
  const spamMessagesByGroup = new Map<number, number>();
  const burstTrafficByGroup = new Map<number, Map<number, SenderBurst>>();
  for (const row of messageRowIter) {
    if (row.timestamp === null || !Number.isFinite(row.timestamp)) continue;
    const timestampSeconds = row.timestamp;
    const observedStartSeconds =
      startByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
    const inviteStartSeconds =
      inviteStartByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
    if (timestampSeconds < inviteStartSeconds) continue;
    const isObserved = timestampSeconds >= observedStartSeconds;
    if (isObserved) {
      messagesByGroup.set(
        row.groupJidRowId,
        (messagesByGroup.get(row.groupJidRowId) ?? 0) + 1,
      );
    }
    let traffic: SenderBurst | null = null;
    if (row.senderJidRowId !== null) {
      let senders = burstTrafficByGroup.get(row.groupJidRowId);
      if (!senders) {
        senders = new Map();
        burstTrafficByGroup.set(row.groupJidRowId, senders);
      }
      traffic = senders.get(row.senderJidRowId) ?? null;
      if (!traffic) {
        traffic = { invites: null, textBursts: new Map() };
        senders.set(row.senderJidRowId, traffic);
      }
    }
    if (row.textData && row.textData.includes("chat.whatsapp.com")) {
      let codes = invitesByGroup.get(row.groupJidRowId);
      if (!codes) {
        codes = new Set();
        invitesByGroup.set(row.groupJidRowId, codes);
      }
      for (const code of collectInviteCodes([row.textData])) {
        codes.add(code);
      }
      if (row.senderJidRowId !== null) {
        let senders = inviteSendersByGroup.get(row.groupJidRowId);
        if (!senders) {
          senders = new Set();
          inviteSendersByGroup.set(row.groupJidRowId, senders);
        }
        senders.add(row.senderJidRowId);
      }
      if (isObserved && traffic) {
        const burst = countBurst(traffic.invites, timestampSeconds);
        traffic.invites = burst.state;
        if (burst.isSpam) {
          spamMessagesByGroup.set(
            row.groupJidRowId,
            (spamMessagesByGroup.get(row.groupJidRowId) ?? 0) + 1,
          );
        }
      }
    }
    // Repeating one long text is only spam when it happens in a rapid
    // burst. The same text three times over a month is normal conversation;
    // short repeats ("Lol", "❤") are chatter either way. Templates make
    // lightly edited copies (numbers, links changed) count as the same text.
    if (isObserved && traffic && row.textData) {
      const template = normalizeMessageTemplate(row.textData);
      if (template.length >= 30) {
        const hash = hashMessageText(template);
        const burst = countBurst(
          traffic.textBursts.get(hash),
          timestampSeconds,
        );
        traffic.textBursts.set(hash, burst.state);
        if (burst.isSpam) {
          spamMessagesByGroup.set(
            row.groupJidRowId,
            (spamMessagesByGroup.get(row.groupJidRowId) ?? 0) + 1,
          );
        }
      }
    }
  }

  // Return a row for every chunk group, including groups with messages but
  // no participants (participant stats default to zero), matching the
  // sequential queries' per-group coverage.
  return jids.map((groupJidRowId) => {
    const s = stats.get(groupJidRowId);
    return {
      groupJidRowId,
      totalMembers: s?.totalMembers ?? 0,
      identifiableMembers: s?.identifiableMembers ?? 0,
      nigerianCount: s?.nigerianCount ?? 0,
      newMembers: s?.newMembers ?? 0,
      newIdentifiableMembers: s?.newIdentifiableMembers ?? 0,
      newNigerianCount: s?.newNigerianCount ?? 0,
      messageCount: messagesByGroup.get(groupJidRowId) ?? 0,
      inviteSenderCount: inviteSendersByGroup.get(groupJidRowId)?.size ?? 0,
      spamMessageCount: spamMessagesByGroup.get(groupJidRowId) ?? 0,
      inviteCodes: Array.from(invitesByGroup.get(groupJidRowId) ?? []),
    };
  });
}

function handleDemographicsChunk(db: Database, req: WorkerRequest) {
  const jids = req.jids ?? [];
  const stats = new Map<
    number,
    { total: number; nigerian: number; nonNigerian: number; unmapped: number }
  >();
  for (const row of participantPhoneRows(db, jids)) {
    let s = stats.get(row.groupJidRowId);
    if (!s) {
      s = { total: 0, nigerian: 0, nonNigerian: 0, unmapped: 0 };
      stats.set(row.groupJidRowId, s);
    }
    s.total++;
    const candidateNumber = row.phone;
    if (candidateNumber) {
      if (normalizeNigerianPhoneNumber(candidateNumber) !== null) {
        s.nigerian++;
      } else {
        const digits = candidateNumber.replace(/\D/g, "");
        if (digits.length >= 7 && digits.length <= 15) {
          s.nonNigerian++;
        } else {
          s.unmapped++;
        }
      }
    } else {
      s.unmapped++;
    }
  }
  return Array.from(stats.entries()).map(([groupJidRowId, s]) => ({
    groupJidRowId,
    ...s,
  }));
}

self.onmessage = (event) => {
  const req = event.data;
  let db: Database | null = null;
  try {
    db = openReadonly(req.dbPath);
    let rows: unknown;
    switch (req.kind) {
      case "exitable-batch":
        rows = handleExitableBatch(db, req);
        break;
      case "rank-chunk":
        rows = handleRankChunk(db, req);
        break;
      case "demographics-chunk":
        rows = handleDemographicsChunk(db, req);
        break;
      default:
        throw new Error(`unknown extractor worker kind: ${req.kind}`);
    }
    self.postMessage({ rows });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures
    }
  }
};
