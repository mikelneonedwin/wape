import type { AppDatabase } from "../../db";
import { parseDateRange, type ExportFilterOptions } from "../chat-exporter";
import { timestampToMs } from "./internal";

/**
 * Normalizes and cleans a WhatsApp group invite link, stripping any search parameters.
 */
export function normalizeWhatsAppGroupLink(raw: string): string | null {
  const match = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/i.exec(
    raw,
  );
  if (!match || !match[1]) return null;
  return `https://chat.whatsapp.com/${match[1]}`;
}

export interface ExtractedLinkSource {
  chatRowId: number;
  jid: string | null;
  subject: string | null;
  isGroup: boolean;
  /** Earliest message timestamp (ms) carrying this link in this chat. */
  firstSeenAtMs?: number | null;
}

/**
 * Extracts all unique WhatsApp group invite links from all messages in the database
 * along with their originating chat sources (group or direct message),
 * optionally filtered by date/time and limited to the last N newest links.
 */
export async function extractWhatsAppGroupLinksWithSources(
  db: AppDatabase,
  filterOpts?: ExportFilterOptions,
): Promise<{ link: string; sources: ExtractedLinkSource[] }[]> {
  let sql = `
    SELECT 
      m.text_data as textData,
      m.chat_row_id as chatRowId,
      m.timestamp as timestamp,
      c.subject as subject,
      COALESCE(j.raw_string, (j.user || '@' || j.server)) as jid,
      j.server as server,
      c.group_type as groupType
    FROM message m
    LEFT JOIN chat c ON m.chat_row_id = c._id
    LEFT JOIN jid j ON c.jid_row_id = j._id
    WHERE m.text_data LIKE '%chat.whatsapp.com%'
  `;
  const params: (number | string)[] = [];

  if (filterOpts) {
    const { startTime, endTime } = parseDateRange(filterOpts);
    if (startTime !== undefined) {
      sql += ` AND m.timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND m.timestamp <= ?`;
      params.push(endTime);
    }
  }

  sql += ` ORDER BY m.timestamp DESC, m._id DESC`;

  type LinkMessageRow = {
    textData: string | null;
    chatRowId: number;
    timestamp: number | null;
    subject: string | null;
    jid: string | null;
    server: string | null;
    groupType: number | null;
  };

  // Rows are streamed through an iterator instead of materialized into one
  // array first, so backups with many matching messages use bounded memory
  // and the `last` limit below can stop reading early.
  let messageRowIter: Iterable<LinkMessageRow>;
  try {
    messageRowIter = db.$client
      .query(sql)
      .iterate(...params) as Iterable<LinkMessageRow>;
  } catch {
    // Fallback if joined tables or specific columns fail in non-standard/legacy schemas
    try {
      const fallbackSql = `
        SELECT 
          m.text_data as textData,
          m.chat_row_id as chatRowId,
          m.timestamp as timestamp,
          c.subject as subject,
          NULL as jid,
          NULL as server,
          c.group_type as groupType
        FROM message m
        LEFT JOIN chat c ON m.chat_row_id = c._id
        WHERE m.text_data LIKE '%chat.whatsapp.com%'
        ORDER BY m.timestamp DESC, m._id DESC
      `;
      messageRowIter = db.$client
        .query(fallbackSql)
        .iterate() as Iterable<LinkMessageRow>;
    } catch {
      const basicSql = `
        SELECT 
          text_data as textData,
          chat_row_id as chatRowId,
          timestamp as timestamp,
          NULL as subject,
          NULL as jid,
          NULL as server,
          NULL as groupType
        FROM message
        WHERE text_data LIKE '%chat.whatsapp.com%'
        ORDER BY timestamp DESC, _id DESC
      `;
      messageRowIter = db.$client
        .query(basicSql)
        .iterate() as Iterable<LinkMessageRow>;
    }
  }

  const linkMap = new Map<string, ExtractedLinkSource[]>();
  const linkRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/gi;

  const lastLimit = filterOpts?.last
    ? typeof filterOpts.last === "string"
      ? parseInt(filterOpts.last, 10)
      : filterOpts.last
    : undefined;

  for (const row of messageRowIter) {
    if (!row.textData) continue;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(row.textData)) !== null) {
      if (match[1]) {
        const link = `https://chat.whatsapp.com/${match[1]}`;
        const isGroup = Boolean(
          (row.jid && (row.jid.endsWith("@g.us") || row.server === "g.us")) ||
          row.groupType === 1 ||
          (row.subject && row.subject.trim().length > 0),
        );
        const firstSeenAtMs =
          row.timestamp !== null && Number.isFinite(row.timestamp)
            ? timestampToMs(row.timestamp)
            : null;
        const sourceInfo: ExtractedLinkSource = {
          chatRowId: row.chatRowId,
          jid: row.jid ?? null,
          subject: row.subject ?? null,
          isGroup,
          firstSeenAtMs,
        };

        const existingSources = linkMap.get(link);
        if (!existingSources) {
          linkMap.set(link, [sourceInfo]);
        } else {
          const alreadyPresent = existingSources.some(
            (s) =>
              (s.jid && sourceInfo.jid && s.jid === sourceInfo.jid) ||
              s.chatRowId === sourceInfo.chatRowId,
          );
          if (!alreadyPresent) {
            existingSources.push(sourceInfo);
          } else if (firstSeenAtMs !== null) {
            // Rows stream newest to oldest, so each repeat sighting of the
            // same chat is an earlier post; keep the earliest timestamp.
            for (const s of existingSources) {
              if (
                s.chatRowId === sourceInfo.chatRowId ||
                (s.jid && sourceInfo.jid && s.jid === sourceInfo.jid)
              ) {
                if (
                  s.firstSeenAtMs === null ||
                  s.firstSeenAtMs === undefined ||
                  firstSeenAtMs < s.firstSeenAtMs
                ) {
                  s.firstSeenAtMs = firstSeenAtMs;
                }
              }
            }
          }
        }

        if (
          lastLimit !== undefined &&
          lastLimit > 0 &&
          linkMap.size >= lastLimit
        ) {
          break;
        }
      }
    }
    if (lastLimit !== undefined && lastLimit > 0 && linkMap.size >= lastLimit) {
      break;
    }
  }

  const sortedLinks = Array.from(linkMap.keys()).sort((a, b) =>
    a.localeCompare(b),
  );

  return sortedLinks.map((link) => ({
    link,
    sources: linkMap.get(link) ?? [],
  }));
}

/**
 * Extracts all unique WhatsApp group invite links from all messages in the database,
 * optionally filtered by date/time and limited to the last N newest links,
 * cleaned of search parameters and sorted alphabetically.
 */
export async function extractWhatsAppGroupLinks(
  db: AppDatabase,
  filterOpts?: ExportFilterOptions,
): Promise<string[]> {
  let sql = `SELECT text_data as textData FROM message WHERE text_data LIKE '%chat.whatsapp.com%'`;
  const params: (number | string)[] = [];

  if (filterOpts) {
    const { startTime, endTime } = parseDateRange(filterOpts);
    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
  }

  sql += ` ORDER BY timestamp DESC, _id DESC`;

  const messageRowIter = db.$client.query(sql).iterate(...params) as Iterable<{
    textData: string | null;
  }>;

  const uniqueLinks = new Set<string>();
  const linkRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/gi;

  const lastLimit = filterOpts?.last
    ? typeof filterOpts.last === "string"
      ? parseInt(filterOpts.last, 10)
      : filterOpts.last
    : undefined;

  for (const row of messageRowIter) {
    if (!row.textData) continue;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(row.textData)) !== null) {
      if (match[1]) {
        uniqueLinks.add(`https://chat.whatsapp.com/${match[1]}`);
        if (
          lastLimit !== undefined &&
          lastLimit > 0 &&
          uniqueLinks.size >= lastLimit
        ) {
          break;
        }
      }
    }
    if (
      lastLimit !== undefined &&
      lastLimit > 0 &&
      uniqueLinks.size >= lastLimit
    ) {
      break;
    }
  }

  return Array.from(uniqueLinks).sort((a, b) => a.localeCompare(b));
}
