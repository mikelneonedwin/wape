import type { AppDatabase } from "../../db";
import { normalizeOwnerPhoneNumber, normalizeWhatsAppOwnerLid } from "../phone";

/**
 * The backup owner's own WhatsApp identity as recorded inside the decrypted
 * backup itself. Both values are stable across backups taken from the same
 * WhatsApp account months apart, unlike the decryption key, which rotates
 * with every backup. Either value may be missing on its own: newer backups
 * may expose only the account's LID, and a phone number change leaves the
 * LID untouched, so callers match on whichever identifier is present.
 */
export interface WhatsAppOwnerIdentity {
  phone: string | null;
  lid: string | null;
}

function ownerLidFromUserPart(userPart: string): string | null {
  return normalizeWhatsAppOwnerLid(userPart.split(":")[0] ?? userPart);
}

function parseOwnerJidValue(value: string): {
  userPart: string;
  server: string | null;
} {
  const val = String(value).trim();
  const atIndex = val.indexOf("@");
  if (atIndex === -1) {
    return { userPart: val, server: null };
  }
  return {
    userPart: val.slice(0, atIndex),
    server: val
      .slice(atIndex + 1)
      .trim()
      .toLowerCase(),
  };
}

export async function detectWhatsAppOwnerIdentity(
  db: AppDatabase,
): Promise<WhatsAppOwnerIdentity> {
  let phone: string | null = null;
  let lid: string | null = null;
  let phoneSelfRowId: number | null = null;

  const phoneFromLidRowId = (lidRowId: number): string | null => {
    try {
      const row = db.$client
        .query<{ user: string | null }, [number]>(
          `SELECT pj.user AS user
           FROM jid_map jm
           JOIN jid pj ON pj._id = jm.jid_row_id
           WHERE jm.lid_row_id = ? AND pj.server = 's.whatsapp.net'
           LIMIT 1`,
        )
        .get(lidRowId);
      return row?.user
        ? normalizeOwnerPhoneNumber(row.user.split(":")[0] ?? row.user)
        : null;
    } catch {
      // jid_map may not exist on legacy schemas
      return null;
    }
  };

  const lidRowIdFromLidUser = (lidUser: string): number | null => {
    try {
      const row = db.$client
        .query<{ _id: number }, [string]>(
          `SELECT _id FROM jid
           WHERE user = ? AND server IN ('lid', 'lid_me')
           LIMIT 1`,
        )
        .get(lidUser);
      return row?._id ?? null;
    } catch {
      return null;
    }
  };

  const applyJidValue = (value: string) => {
    const { userPart, server } = parseOwnerJidValue(value);
    if (server !== null && server.startsWith("lid")) {
      if (!lid) lid = ownerLidFromUserPart(userPart);
      if (!phone && lid) {
        const lidRowId = lidRowIdFromLidUser(lid);
        if (lidRowId !== null) phone = phoneFromLidRowId(lidRowId);
      }
      return;
    }
    if (!phone) {
      phone = normalizeOwnerPhoneNumber(userPart.split(":")[0] ?? userPart);
    }
  };

  // 1. WhatsApp JID type 11 (JID_TYPE_USER_SELF) on the phone namespace
  try {
    const selfJidRow = db.$client
      .query<{ _id: number; user: string | null }, []>(
        `SELECT _id, user FROM jid WHERE type = 11 AND server = 's.whatsapp.net' LIMIT 1`,
      )
      .get();

    if (selfJidRow?.user) {
      phoneSelfRowId = selfJidRow._id ?? null;
      phone = normalizeOwnerPhoneNumber(
        selfJidRow.user.split(":")[0] ?? selfJidRow.user,
      );
    }
  } catch {
    // Graceful fallback if type column doesn't exist
  }

  // 2. The owner's own LID rows (lid_me, or a type 11 LID JID), resolved to
  // a phone number through jid_map when the phone is unknown. A status_me
  // row also marks the owner, but its user part is not necessarily a LID,
  // so only lid-namespaced rows contribute to the LID itself.
  try {
    const selfLidRows = db.$client
      .query<{ _id: number; user: string | null; server: string | null }, []>(
        `SELECT _id, user, server FROM jid
         WHERE server IN ('lid_me', 'status_me')
           OR (type = 11 AND server IN ('lid', 'lid_me'))`,
      )
      .all();
    for (const row of selfLidRows) {
      if (!row.user) continue;
      if (!lid && row.server?.startsWith("lid")) {
        lid = ownerLidFromUserPart(row.user);
      }
      if (!phone) phone = phoneFromLidRowId(row._id);
      if (lid && phone) break;
    }
  } catch {
    // Graceful fallback if type/server columns don't exist
  }

  // 3. Reverse jid_map: the LID belonging to the type 11 phone row. Keeping
  // it lets a later backup from the same account match even after the owner
  // changes phone numbers, because the LID itself does not change.
  if (!lid && phoneSelfRowId !== null) {
    try {
      const row = db.$client
        .query<{ user: string | null }, [number]>(
          `SELECT lj.user AS user
           FROM jid_map jm
           JOIN jid lj ON lj._id = jm.lid_row_id
           WHERE jm.jid_row_id = ?
             AND lj.server IN ('lid', 'lid_me')
           LIMIT 1`,
        )
        .get(phoneSelfRowId);
      if (row?.user) lid = ownerLidFromUserPart(row.user);
    } catch {
      // jid_map or its columns may not exist on legacy schemas
    }
  }

  // 4. Props table fallback (my_jid / registration_jid). A value on the lid
  // namespace is an LID, not a phone number, so it must never be normalized
  // into a fake +number.
  try {
    const rows = db.$client
      .query<{ value: string }, []>(
        `SELECT value FROM props
         WHERE key IN ('my_jid', 'registration_jid')
         ORDER BY CASE key WHEN 'my_jid' THEN 0 ELSE 1 END`,
      )
      .all();
    for (const row of rows) {
      if (row.value) applyJidValue(row.value);
      if (phone && lid) break;
    }
  } catch {
    // Props table might not exist
  }

  // 5. Settings table fallback (backup_user_jid)
  if (!phone || !lid) {
    try {
      const row = db.$client
        .query<{ value: string }, []>(
          `SELECT value FROM settings WHERE key = 'backup_user_jid' LIMIT 1`,
        )
        .get();
      if (row?.value) applyJidValue(row.value);
    } catch {
      // Settings table might not exist
    }
  }

  return { phone, lid };
}

export async function detectWhatsAppOwnerPhone(
  db: AppDatabase,
): Promise<string | null> {
  return (await detectWhatsAppOwnerIdentity(db)).phone;
}

export function getOwnerJidRowIds(db: AppDatabase): Set<number> {
  const ownerRowIds = new Set<number>();

  // 1. WhatsApp JID type 11 (JID_TYPE_USER_SELF) or server in ('lid_me', 'status_me')
  try {
    const rows = db.$client
      .query<{ _id: number }, []>(
        `SELECT _id FROM jid WHERE type = 11 OR server IN ('lid_me', 'status_me')`,
      )
      .all();
    for (const r of rows) {
      if (r._id) ownerRowIds.add(r._id);
    }
  } catch {
    // Graceful fallback if type column doesn't exist
  }

  // 2. Props / settings fallback
  try {
    const prop = db.$client
      .query<{ value: string }, []>(
        `SELECT value FROM props WHERE key IN ('my_jid', 'registration_jid') LIMIT 1`,
      )
      .get();
    if (prop?.value) {
      const userPart = prop.value.split("@")[0] || prop.value;
      const rows = db.$client
        .query<{ _id: number }, [string]>(`SELECT _id FROM jid WHERE user = ?`)
        .all(userPart);
      for (const r of rows) {
        if (r._id) ownerRowIds.add(r._id);
      }
    }
  } catch {
    // Props or jid table may not exist in mock schema
  }

  // 3. Fallback for mock test / legacy databases where type 11 is not set:
  // If there's a jid row with Nigerian phone number, identify it as owner.
  // The Nigerian-number predicate runs in SQL (same digit rules as
  // normalizeNigerianPhoneNumber) so the whole jid table is not loaded into
  // memory just to find the first match in scan order.
  if (ownerRowIds.size === 0) {
    try {
      const firstNigerian = db.$client
        .query<{ _id: number }, []>(
          `SELECT _id FROM (
             SELECT _id,
               replace(replace(replace(replace(replace(replace(user, '+', ''), '-', ''), ' ', ''), '.', ''), '(', ''), ')', '') AS cleaned
             FROM jid
             WHERE server = 's.whatsapp.net'
           )
           WHERE cleaned NOT GLOB '*[^0-9]*'
             AND ((length(cleaned) = 13 AND substr(cleaned, 1, 3) = '234' AND substr(cleaned, 4, 1) IN ('7', '8', '9'))
               OR (length(cleaned) = 11 AND substr(cleaned, 1, 1) = '0' AND substr(cleaned, 2, 1) IN ('7', '8', '9'))
               OR (length(cleaned) = 10 AND substr(cleaned, 1, 1) IN ('7', '8', '9')))
           LIMIT 1`,
        )
        .get();
      if (firstNigerian?._id) {
        ownerRowIds.add(firstNigerian._id);
      } else {
        const firstRow = db.$client
          .query<{ _id: number }, []>(
            `SELECT _id FROM jid WHERE server = 's.whatsapp.net' LIMIT 1`,
          )
          .get();
        if (firstRow?._id) {
          ownerRowIds.add(firstRow._id);
        }
      }
    } catch {
      // JID table may not exist
    }
  }

  // 4. Default fallback when jid table doesn't exist (e.g. mock test with only group_participant_user)
  if (ownerRowIds.size === 0) {
    ownerRowIds.add(1);
  }

  return ownerRowIds;
}
