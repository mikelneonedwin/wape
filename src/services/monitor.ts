import { normalizeNigerianPhoneNumber } from "./phone";
import { getWapeDb } from "./wape-store";

/**
 * Monitored contacts ("pins") and the groups wape has already seen them in.
 *
 * A monitored contact is stored by normalized phone number. Every scan that
 * surfaces groups checks the monitored numbers against those groups and
 * reports a pair the first time it is seen. Known pairs come from two
 * places: earlier scan provenance (contact_group_sources), and the sightings
 * table below. Provenance covers normal scans, while sightings also cover
 * scans that deliberately skip provenance (--stdout) and keep the first
 * reported time of a pair, so the same join is never announced twice.
 */

export interface MonitoredContact {
  phone: string;
  createdAt: number;
  knownGroupCount: number;
  lastSeenAt: number | null;
}

export interface MonitorScannedGroup {
  jid: string;
  subject: string;
  phones: Iterable<string>;
}

export interface MonitorAlert {
  phone: string;
  groupJid: string;
  groupSubject: string;
}

export interface AddMonitoredContactsResult {
  added: string[];
  alreadyMonitored: string[];
  invalid: string[];
  /** Normalized phone -> groups already known when monitoring started. */
  baselineCounts: Map<string, number>;
}

export interface RemoveMonitoredContactsResult {
  removed: string[];
  notMonitored: string[];
  invalid: string[];
}

function pairKey(phone: string, groupJid: string): string {
  return `${phone}\0${groupJid}`;
}

function normalizeGroupJid(jid: string | null | undefined): string {
  return (jid ?? "").trim().toLowerCase();
}

function normalizeInputNumbers(rawNumbers: string[]): {
  valid: string[];
  invalid: string[];
} {
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawNumbers) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const phone = normalizeNigerianPhoneNumber(trimmed);
    if (!phone) {
      invalid.push(trimmed);
      continue;
    }
    if (!seen.has(phone)) {
      seen.add(phone);
      valid.push(phone);
    }
  }
  return { valid, invalid };
}

export function getMonitoredContacts(): MonitoredContact[] {
  const db = getWapeDb();
  const rows = db
    .query(
      `SELECT mc.phone AS phone,
              mc.created_at AS created_at,
              (SELECT COUNT(*)
               FROM known_monitor_groups kmg
               WHERE kmg.phone = mc.phone) AS known_group_count,
              (SELECT MAX(ms.last_seen_at)
               FROM monitor_group_sightings ms
               WHERE ms.phone = mc.phone) AS last_seen_at
       FROM monitored_contacts mc
       ORDER BY mc.created_at ASC, mc.phone ASC`,
    )
    .all() as {
    phone: string;
    created_at: number;
    known_group_count: number;
    last_seen_at: number | null;
  }[];

  return rows.map((row) => ({
    phone: row.phone,
    createdAt: row.created_at,
    knownGroupCount: row.known_group_count,
    lastSeenAt: row.last_seen_at,
  }));
}

export function getMonitoredPhones(): Set<string> {
  const db = getWapeDb();
  const rows = db.query(`SELECT phone FROM monitored_contacts`).all() as {
    phone: string;
  }[];
  return new Set(rows.map((row) => row.phone));
}

/**
 * Starts monitoring each valid number. Existing provenance for that contact
 * is folded into the baseline, so monitoring an already-scanned contact does
 * not announce the groups wape already knows about on the next scan.
 */
export function addMonitoredContacts(
  rawNumbers: string[],
): AddMonitoredContactsResult {
  const db = getWapeDb();
  const { valid, invalid } = normalizeInputNumbers(rawNumbers);
  const added: string[] = [];
  const alreadyMonitored: string[] = [];
  const baselineCounts = new Map<string, number>();
  const now = Date.now();

  const insertMonitor = db.prepare(
    `INSERT OR IGNORE INTO monitored_contacts (phone, created_at) VALUES (?, ?)`,
  );
  const baselineFromProvenance = db.prepare(
    `INSERT OR IGNORE INTO monitor_group_sightings
       (phone, group_jid, group_subject, first_seen_at, last_seen_at)
     SELECT ?, LOWER(g.jid), MAX(g.subject), MAX(s.scanned_at), MAX(s.scanned_at)
     FROM contact_group_sources cgs
     JOIN contacts c ON c.id = cgs.contact_id
     JOIN groups g ON g.id = cgs.group_id
     JOIN sources s ON s.id = g.source_id
     WHERE c.phone = ?
     GROUP BY LOWER(g.jid)`,
  );
  const countKnownGroups = db.prepare(
    `SELECT COUNT(*) AS cnt FROM known_monitor_groups WHERE phone = ?`,
  );

  db.transaction(() => {
    for (const phone of valid) {
      const inserted = insertMonitor.run(phone, now);
      if (inserted.changes > 0) {
        added.push(phone);
        baselineFromProvenance.run(phone, phone);
      } else {
        alreadyMonitored.push(phone);
      }
      const row = countKnownGroups.get(phone) as { cnt: number };
      baselineCounts.set(phone, row.cnt);
    }
  })();

  return { added, alreadyMonitored, invalid, baselineCounts };
}

export function removeMonitoredContacts(
  rawNumbers: string[],
): RemoveMonitoredContactsResult {
  const db = getWapeDb();
  const { valid, invalid } = normalizeInputNumbers(rawNumbers);
  const removed: string[] = [];
  const notMonitored: string[] = [];
  const deleteMonitor = db.prepare(
    `DELETE FROM monitored_contacts WHERE phone = ?`,
  );
  const deleteSightings = db.prepare(
    `DELETE FROM monitor_group_sightings WHERE phone = ?`,
  );

  db.transaction(() => {
    for (const phone of valid) {
      const result = deleteMonitor.run(phone);
      if (result.changes > 0) {
        // Removing a monitor forgets its history, so re-adding it starts
        // from a fresh baseline instead of permanently suppressing alerts.
        deleteSightings.run(phone);
        removed.push(phone);
      } else {
        notMonitored.push(phone);
      }
    }
  })();

  return { removed, notMonitored, invalid };
}

/**
 * Checks the monitored numbers against the groups a scan just covered and
 * returns one alert per contact-group pair that was not known before. Every
 * matched pair is recorded as a sighting, so later scans stay quiet even
 * when the scan does not write provenance.
 */
export function checkMonitoredContacts(
  groups: MonitorScannedGroup[],
): MonitorAlert[] {
  const monitored = getMonitoredPhones();
  if (monitored.size === 0) return [];

  const candidates = new Map<string, MonitorAlert>();
  for (const group of groups) {
    const groupJid = normalizeGroupJid(group.jid);
    if (!groupJid) continue;
    const groupSubject = group.subject.trim() || groupJid;
    for (const rawPhone of group.phones) {
      const phone = normalizeNigerianPhoneNumber(rawPhone);
      if (!phone || !monitored.has(phone)) continue;
      const key = pairKey(phone, groupJid);
      if (!candidates.has(key)) {
        candidates.set(key, { phone, groupJid, groupSubject });
      }
    }
  }
  if (candidates.size === 0) return [];

  const db = getWapeDb();
  const known = new Set<string>();

  const knownRows = db
    .query(
      `SELECT kmg.phone AS phone, kmg.group_jid AS group_jid
       FROM known_monitor_groups kmg
       JOIN monitored_contacts mc ON mc.phone = kmg.phone`,
    )
    .all() as { phone: string; group_jid: string }[];
  for (const row of knownRows) {
    known.add(pairKey(row.phone, normalizeGroupJid(row.group_jid)));
  }

  const alerts: MonitorAlert[] = [];
  const now = Date.now();
  const upsertSighting = db.prepare(
    `INSERT INTO monitor_group_sightings
       (phone, group_jid, group_subject, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(phone, group_jid) DO UPDATE SET
       group_subject = excluded.group_subject,
       last_seen_at = excluded.last_seen_at`,
  );

  db.transaction(() => {
    for (const [key, candidate] of candidates) {
      if (!known.has(key)) {
        alerts.push(candidate);
      }
      upsertSighting.run(
        candidate.phone,
        candidate.groupJid,
        candidate.groupSubject,
        now,
        now,
      );
    }
  })();

  return alerts;
}
