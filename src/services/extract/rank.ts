import type { AppDatabase } from "../../db";
import { normalizeNigerianPhoneNumber } from "../phone";
import {
  chunkRoundRobin,
  runWorkerChunks,
  workerCpuCount,
  workerDbPath,
} from "../worker-runner";
import { getExitedGroupJids } from "./exits";
import {
  applyBurstAdjustedJoins,
  getOwnerJoinedAtByGroup,
  getSelfJidRowIds,
  type GroupRankStats,
} from "./tenure";
import {
  messageScanCapabilities,
  scanCrossGroupSpam,
  scanRankTraffic,
} from "./rank-scan";

export const MINIMUM_OBSERVATION_DAYS = 7;

export interface RankTraffic {
  /** Conversation messages in the observed window. */
  messages: number;
  /** Distinct members who posted an invite link. */
  inviteSenderCount: number;
  /** Messages that look like spam: burst repeats or invite floods. */
  spamMessages: number;
  inviteCodes: Set<string>;
}

export interface RoomGroupRank {
  groupJidRowId: number;
  subject: string;
  communityName?: string | null;
  /**
   * True when the row is the community itself, meaning its root chat or its
   * announcement group. A plain group that merely belongs to a community has
   * a communityName but neither flag.
   */
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  totalMembers: number;
  identifiableMembers?: number;
  nigerianCount: number;
  nigerianPercentage: number;
  newMembers: number;
  joinRatePerDay: number;
  newNigerianCount: number;
  newNigerianPercentage: number;
  uniqueInviteLinks: number;
  novelNigerianCount?: number;
  novelInviteLinks?: number;
  messagesPerDay: number;
  /**
   * Messages per day after the spam discount. Raw conversation volume is
   * never held against a chatty member; this only drops when burst repeats or
   * invite floods are detected.
   */
  effectiveMessagesPerDay: number;
  /** Distinct members who posted at least one invite link in the window. */
  inviteSenderCount?: number;
  /** Share of conversation messages that look like spam, from 0 to 1. */
  spamShare: number;
  /**
   * True when the backup shows the owner is no longer in the group, whether
   * they left it or were removed. The group is still listed, but it is not a
   * candidate, so the rank table shows it in the red tier with `exit` instead
   * of a score and sorts it after every group still joined.
   */
  isExited?: boolean;
  acceptanceScore: number;
  /**
   * The same score with members already saved as contacts removed from
   * audience reach. Equal to acceptanceScore when no saved corpus is given.
   */
  strictAcceptanceScore?: number;
  joinedAtMs?: number | null;
  tenureDays?: number | null;
  observationDays?: number;
}

export async function rankRoomGroups(
  db: AppDatabase,
  groups: {
    jidRowId: number;
    subject: string;
    communityName?: string | null;
    isCommunityRoot?: boolean;
    isAnnouncement?: boolean;
    /**
     * Chat whose participant record describes this group. A community root
     * carries only the members you can see, while its announcement group
     * carries the whole community, so the root ranks from the announcement.
     */
    statsJidRowId?: number;
  }[],
  days = 30,
  nowMs = Date.now(),
  options?: {
    noveltyByGroup?: Map<
      number,
      { novelPhones: number; novelLinks: number; novelPhoneKeys?: Set<string> }
    >;
    /**
     * Normalized phone numbers already saved as contacts. Members in this set
     * are not net-new reach, so they are discounted from the audience term.
     * The displayed Nigerian percentage stays raw.
     */
    savedPhones?: Set<string>;
  },
): Promise<RoomGroupRank[]> {
  if (groups.length === 0) return [];

  const windowDays = Math.max(1, days);
  const nowSeconds = nowMs / 1000;
  const cutoffSeconds = nowSeconds - windowDays * 24 * 60 * 60;
  const statsJidByGroup = new Map<number, number>();
  for (const group of groups) {
    statsJidByGroup.set(group.jidRowId, group.statsJidRowId ?? group.jidRowId);
  }
  const statsJidRowIds = Array.from(new Set(statsJidByGroup.values()));
  const placeholders = statsJidRowIds.map(() => "?").join(",");

  const selfJidRowIds = await getSelfJidRowIds(db);
  // A group the owner has left or been removed from still exists in the
  // backup as a chat, but it is not a candidate to join. Like tenure
  // detection, this needs a strong self signal so a guessed owner row never
  // marks someone else's group as exited.
  const exitedGroupIds =
    selfJidRowIds.size > 0
      ? getExitedGroupJids(db, statsJidRowIds)
      : new Set<number>();
  const joinedAtByGroup = getOwnerJoinedAtByGroup(
    db,
    statsJidRowIds,
    selfJidRowIds,
    nowMs,
  );
  const tenureDaysByGroup = new Map<number, number>();
  const observationDaysByGroup = new Map<number, number>();
  // Rates are never extrapolated from fewer than seven days of observation
  // when the window allows it, so a one or two day burst cannot be scaled
  // up to a full window at full weight.
  const minimumObservationDays = Math.min(MINIMUM_OBSERVATION_DAYS, windowDays);
  for (const groupJidRowId of statsJidRowIds) {
    const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
    if (joinedAtMs === undefined) {
      observationDaysByGroup.set(groupJidRowId, windowDays);
      continue;
    }
    const tenureDays = Math.max(0, (nowMs - joinedAtMs) / 86_400_000);
    tenureDaysByGroup.set(groupJidRowId, tenureDays);
    observationDaysByGroup.set(
      groupJidRowId,
      Math.min(windowDays, Math.max(minimumObservationDays, tenureDays)),
    );
  }
  const shortTenureGroupIds = statsJidRowIds.filter((groupJidRowId) => {
    const tenureDays = tenureDaysByGroup.get(groupJidRowId);
    return tenureDays !== undefined && tenureDays < windowDays;
  });

  const stats = new Map<number, GroupRankStats>();

  for (const groupJidRowId of statsJidRowIds) {
    stats.set(groupJidRowId, {
      totalMembers: 0,
      identifiableMembers: 0,
      nigerianCount: 0,
      newMembers: 0,
      newIdentifiableMembers: 0,
      newNigerianCount: 0,
    });
  }

  const observedStartSecondsByGroup = new Map<number, number>(
    statsJidRowIds.map((groupJidRowId) => {
      const tenureDays = tenureDaysByGroup.get(groupJidRowId);
      const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
      const startSeconds =
        tenureDays !== undefined &&
        tenureDays < windowDays &&
        joinedAtMs !== undefined
          ? joinedAtMs / 1000
          : cutoffSeconds;
      return [groupJidRowId, startSeconds];
    }),
  );
  const inviteStartSecondsByGroup = observedStartSecondsByGroup;
  const parallelRank = await tryParallelRank({
    db,
    groups: statsJidRowIds.map((jidRowId) => ({ jidRowId })),
    cutoffSeconds,
    nowSeconds,
    startSecondsByGroup: observedStartSecondsByGroup,
    inviteStartSecondsByGroup,
    selfJidRowIds,
  });
  if (!parallelRank) {
    const query = `
    SELECT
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
    WHERE gpu.group_jid_row_id IN (${placeholders})
  `;

    let rows: {
      groupJidRowId: number;
      userJidRowId: number;
      addTimestamp: number | null;
      phone: string | null;
    }[] = [];

    try {
      rows = db.$client.query(query).all(...statsJidRowIds) as typeof rows;
    } catch {
      const fallbackQuery = `
      SELECT
        gpu.group_jid_row_id as groupJidRowId,
        gpu.user_jid_row_id as userJidRowId,
        gpu.add_timestamp as addTimestamp,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
    `;
      rows = db.$client
        .query(fallbackQuery)
        .all(...statsJidRowIds) as typeof rows;
    }

    for (const row of rows) {
      const groupStats = stats.get(row.groupJidRowId);
      if (!groupStats) continue;

      groupStats.totalMembers++;
      const hasPhone = row.phone !== null && row.phone.trim().length > 0;
      if (hasPhone) groupStats.identifiableMembers++;
      const isNigerian =
        hasPhone && normalizeNigerianPhoneNumber(row.phone!) !== null;
      if (isNigerian) groupStats.nigerianCount++;

      if (row.addTimestamp !== null) {
        const timestampSeconds =
          row.addTimestamp > 1000000000000
            ? row.addTimestamp / 1000
            : row.addTimestamp;
        const observedStartSeconds =
          observedStartSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
        if (
          timestampSeconds >= observedStartSeconds &&
          timestampSeconds <= nowSeconds &&
          !(
            observedStartSeconds > cutoffSeconds &&
            selfJidRowIds.has(row.userJidRowId)
          )
        ) {
          groupStats.newMembers++;
          if (hasPhone) groupStats.newIdentifiableMembers++;
          if (isNigerian) groupStats.newNigerianCount++;
        }
      }
    }
  }

  const inviteLinksByGroup = new Map<number, Set<string>>();
  const messagesByGroup = new Map<number, number>();
  const inviteSenderCountByGroup = new Map<number, number>();
  const spamMessagesByGroup = new Map<number, number>();
  // Sender attribution is what makes the traffic measures honest. Backups
  // without a sender column keep the old volume behaviour rather than being
  // treated as having zero senders.
  const capabilities = messageScanCapabilities(db);

  if (parallelRank) {
    for (const row of parallelRank) {
      const groupStats = stats.get(row.groupJidRowId);
      if (groupStats) {
        groupStats.totalMembers = row.totalMembers ?? 0;
        groupStats.identifiableMembers = row.identifiableMembers ?? 0;
        groupStats.nigerianCount = row.nigerianCount ?? 0;
        groupStats.newMembers = row.newMembers ?? 0;
        groupStats.newIdentifiableMembers = row.newIdentifiableMembers ?? 0;
        groupStats.newNigerianCount = row.newNigerianCount ?? 0;
      }
      messagesByGroup.set(row.groupJidRowId, row.messageCount ?? 0);
      inviteSenderCountByGroup.set(
        row.groupJidRowId,
        row.inviteSenderCount ?? 0,
      );
      spamMessagesByGroup.set(row.groupJidRowId, row.spamMessageCount ?? 0);
      if (row.inviteCodes.length > 0) {
        inviteLinksByGroup.set(row.groupJidRowId, new Set(row.inviteCodes));
      }
    }
  } else {
    try {
      // Stream rows and apply each group's observed start in JS, matching the
      // parallel worker: groups joined mid-window only count messages and
      // invites since the owner joined. Shared group history can now include
      // messages from before the join, so the per-group bound is load-bearing.
      const scanned = scanRankTraffic({
        db,
        groupJidRowIds: statsJidRowIds,
        cutoffSeconds,
        nowSeconds,
        startSecondsByGroup: observedStartSecondsByGroup,
        inviteStartSecondsByGroup,
      });
      for (const [groupJidRowId, traffic] of scanned) {
        messagesByGroup.set(groupJidRowId, traffic.messages);
        inviteSenderCountByGroup.set(groupJidRowId, traffic.inviteSenderCount);
        spamMessagesByGroup.set(groupJidRowId, traffic.spamMessages);
        if (traffic.inviteCodes.size > 0) {
          inviteLinksByGroup.set(groupJidRowId, traffic.inviteCodes);
        }
      }
    } catch {
      // Leave message & invite counts at zero for backups without chat message tables.
    }
  }

  // When the owner recently joined, WhatsApp writes the whole existing
  // member list in one burst right after the owner's row. Those members were
  // already in the group, so they are not new joins and must not feed inflow.
  const burstPhoneKeysByGroup =
    shortTenureGroupIds.length > 0
      ? applyBurstAdjustedJoins({
          db,
          stats,
          groupJidRowIds: shortTenureGroupIds,
          joinedAtByGroup,
          nowMs,
          selfJidRowIds,
        })
      : new Map<number, Set<string>>();

  // The parallel worker already applies per-group observed starts, so this
  // message recount only runs on the sequential fallback path.
  if (!parallelRank && shortTenureGroupIds.length > 0) {
    const observedStartMsByGroup = new Map<number, number>();
    for (const groupJidRowId of shortTenureGroupIds) {
      const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
      if (joinedAtMs !== undefined) {
        observedStartMsByGroup.set(groupJidRowId, joinedAtMs);
      }
    }

    try {
      const observedStartSecondsByGroup = new Map(
        shortTenureGroupIds.map((groupJidRowId) => [
          groupJidRowId,
          (observedStartMsByGroup.get(groupJidRowId) ?? cutoffSeconds * 1000) /
            1000,
        ]),
      );
      const scanned = scanRankTraffic({
        db,
        groupJidRowIds: shortTenureGroupIds,
        cutoffSeconds,
        nowSeconds,
        startSecondsByGroup: observedStartSecondsByGroup,
        inviteStartSecondsByGroup: observedStartSecondsByGroup,
      });
      for (const [groupJidRowId, traffic] of scanned) {
        messagesByGroup.set(groupJidRowId, traffic.messages);
        inviteSenderCountByGroup.set(groupJidRowId, traffic.inviteSenderCount);
        spamMessagesByGroup.set(groupJidRowId, traffic.spamMessages);
        inviteLinksByGroup.set(groupJidRowId, traffic.inviteCodes);
      }
    } catch {
      // Keep the full window message counts if the observed recount fails
    }
  }

  // Campaign spam is discovered across every group in the backup, then
  // charged to the groups in this room.
  if (capabilities.hasSender) {
    const crossGroupSpam = scanCrossGroupSpam({
      db,
      cutoffSeconds,
      nowSeconds,
      startSecondsByGroup: observedStartSecondsByGroup,
    });
    for (const groupJidRowId of statsJidRowIds) {
      const count = crossGroupSpam.get(groupJidRowId);
      if (!count) continue;
      spamMessagesByGroup.set(
        groupJidRowId,
        (spamMessagesByGroup.get(groupJidRowId) ?? 0) + count,
      );
    }
  }

  // Members already saved as contacts should not count as reach again. The
  // saved corpus lives in another database, so intersect it here in one query
  // for the whole room rather than one query per member.
  const savedNigerianCountByStatsJid = new Map<number, number>();
  const savedPhones = options?.savedPhones;
  if (savedPhones && savedPhones.size > 0) {
    const query = `
    SELECT
      gpu.group_jid_row_id as groupJidRowId,
      COALESCE(
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
        CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
      ) as phone
    FROM group_participant_user gpu
    LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
    LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
    LEFT JOIN jid pj ON jm.jid_row_id = pj._id
    WHERE gpu.group_jid_row_id IN (${placeholders})
  `;
    let rows: { groupJidRowId: number; phone: string | null }[] = [];
    try {
      rows = db.$client.query(query).all(...statsJidRowIds) as typeof rows;
    } catch {
      const fallbackQuery = `
      SELECT
        gpu.group_jid_row_id as groupJidRowId,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
    `;
      rows = db.$client
        .query(fallbackQuery)
        .all(...statsJidRowIds) as typeof rows;
    }
    for (const row of rows) {
      if (!row.phone) continue;
      const normalized = normalizeNigerianPhoneNumber(row.phone);
      if (!normalized || !savedPhones.has(normalized)) continue;
      savedNigerianCountByStatsJid.set(
        row.groupJidRowId,
        (savedNigerianCountByStatsJid.get(row.groupJidRowId) ?? 0) + 1,
      );
    }
  }

  const ranked = groups.map((group) => {
    const statsJidRowId = statsJidByGroup.get(group.jidRowId) ?? group.jidRowId;
    const groupStats = stats.get(statsJidRowId)!;
    const memberDenominator =
      groupStats.identifiableMembers > 0
        ? groupStats.identifiableMembers
        : groupStats.totalMembers;
    const nigerianPercentage =
      memberDenominator > 0
        ? Number(
            ((groupStats.nigerianCount / memberDenominator) * 100).toFixed(1),
          )
        : 0;
    const newMemberDenominator =
      groupStats.newIdentifiableMembers > 0
        ? groupStats.newIdentifiableMembers
        : groupStats.newMembers;
    const newNigerianPercentage =
      newMemberDenominator > 0
        ? Number(
            (
              (groupStats.newNigerianCount / newMemberDenominator) *
              100
            ).toFixed(1),
          )
        : 0;

    const joinedAtMs = joinedAtByGroup.get(statsJidRowId) ?? null;
    const tenureDays = tenureDaysByGroup.get(statsJidRowId) ?? null;
    const observationDays =
      observationDaysByGroup.get(statsJidRowId) ?? windowDays;
    const uniqueInviteLinks = inviteLinksByGroup.get(statsJidRowId)?.size ?? 0;
    const novelty = options?.noveltyByGroup?.get(statsJidRowId);
    const burstPhones = burstPhoneKeysByGroup.get(statsJidRowId);
    // Novel joiners are a subset of new joiners. For a burst-corrected group,
    // drop the phones written in the roster burst before capping, so burst
    // members cannot keep credit as novel joiners. Groups without a burst keep
    // their ledger count untouched.
    const novelNigerianCount = novelty
      ? burstPhones
        ? Math.min(
            novelty.novelPhoneKeys
              ? Array.from(novelty.novelPhoneKeys).filter(
                  (phone) => !burstPhones.has(phone),
                ).length
              : novelty.novelPhones,
            groupStats.newNigerianCount,
          )
        : novelty.novelPhones
      : groupStats.newNigerianCount;
    const novelInviteLinks = novelty ? novelty.novelLinks : uniqueInviteLinks;
    const conversationMessages = messagesByGroup.get(statsJidRowId) ?? 0;
    const messagesPerDay = Number(
      (conversationMessages / observationDays).toFixed(2),
    );
    const spamShare =
      conversationMessages > 0
        ? Number(
            Math.min(
              1,
              (spamMessagesByGroup.get(statsJidRowId) ?? 0) /
                conversationMessages,
            ).toFixed(3),
          )
        : 0;

    return {
      groupJidRowId: group.jidRowId,
      subject: group.subject,
      communityName: group.communityName ?? null,
      isCommunityRoot: group.isCommunityRoot,
      isAnnouncement: group.isAnnouncement,
      totalMembers: groupStats.totalMembers,
      identifiableMembers: groupStats.identifiableMembers,
      nigerianCount: groupStats.nigerianCount,
      nigerianPercentage,
      newMembers: groupStats.newMembers,
      joinRatePerDay: Number(
        (groupStats.newMembers / observationDays).toFixed(2),
      ),
      newNigerianCount: groupStats.newNigerianCount,
      newNigerianPercentage,
      uniqueInviteLinks,
      novelNigerianCount,
      novelInviteLinks,
      messagesPerDay,
      effectiveMessagesPerDay: Number(
        (messagesPerDay * (1 - spamShare)).toFixed(2),
      ),
      inviteSenderCount: capabilities.hasSender
        ? (inviteSenderCountByGroup.get(statsJidRowId) ?? 0)
        : undefined,
      spamShare,
      isExited: exitedGroupIds.has(statsJidRowId),
      acceptanceScore: 0,
      strictAcceptanceScore: 0,
      joinedAtMs,
      tenureDays: tenureDays === null ? null : Number(tenureDays.toFixed(1)),
      observationDays: Number(observationDays.toFixed(1)),
    };
  });
  // Absolute reference scales instead of room maxima: a score has to mean the
  // same thing in every room, and one outlier group must not compress everyone
  // else. Each scale is the value that earns half of its component, chosen
  // from capacity arguments (how many people one person can actually work
  // through) rather than from the best group currently in the room.
  const reachHalfSaturation = 100;
  const flowHalfSaturation = 0.5;
  const activityHalfSaturation = 20;
  const inviteHalfSaturation = 0.2;
  const purityPrior = 25;
  const priorPurity = 0.5;
  // Recent joiners are more novel than incumbents, who have had longer to be
  // seen in other groups. The joiner novelty rate is therefore shrunk toward a
  // lower incumbent rate before it discounts the current stock.
  const noveltyPriorJoiners = 20;
  const priorNoveltyRate = 0.35;
  const flowPseudoDays = 3;
  const flowPseudoRate = 0.5;
  // A backup without sender attribution cannot tell one blaster from ten
  // sharers. Rather than silently dropping the cap, keep half the volume.
  const missingSenderDiscount = 0.5;
  const saturate = (value: number, halfSaturation: number) =>
    Math.max(0, value) / (Math.max(0, value) + halfSaturation);
  const smoothstep = (edge0: number, edge1: number, value: number) => {
    const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };

  const novelInvitesPerDay = (rank: (typeof ranked)[number]) => {
    const novel = rank.novelInviteLinks ?? 0;
    const diverse = rank.inviteSenderCount;
    // One sender can produce many "novel" links, so a sender count, when the
    // backup can attribute senders, caps how much invite volume is credible.
    const credible =
      diverse === undefined
        ? novel * missingSenderDiscount
        : Math.min(novel, diverse);
    return credible / rank.observationDays;
  };
  const credibleInvitesPerDay = (rank: (typeof ranked)[number]) =>
    novelInvitesPerDay(rank) * (1 - rank.spamShare);

  // Score out of 10 for WAPE's goal of adding net-new Nigerian contacts. Four
  // independent ideas rather than six overlapping ones:
  // 3.5 Audience: saturating reach of novelty-discounted Nigerian stock.
  // 4.0 Fresh inflow: exposure-shrunk novel Nigerian joins per day, times the
  //     damped share of recent joiners that are Nigerian.
  // 1.5 Liveness: saturating effective conversation.
  // 1.0 Invite reach: saturating credible invite volume.
  // The Nigerian share is a single gate with a plateau, applied once to the
  // whole score: 30% purity is a bad experience even with many Nigerians,
  // while 85% and 98% barely differ. There is no hard zero: a group with
  // hidden phones is scored at the prior with low confidence, while a group
  // observed to have no Nigerians earns almost nothing.
  for (const rank of ranked) {
    if (rank.totalMembers <= 0) {
      rank.acceptanceScore = 0;
      continue;
    }

    const statsJidRowId =
      statsJidByGroup.get(rank.groupJidRowId) ?? rank.groupJidRowId;
    const savedNigerianCount =
      savedNigerianCountByStatsJid.get(statsJidRowId) ?? 0;
    const identifiableTotal = rank.identifiableMembers ?? 0;
    const hiddenMembers = Math.max(0, rank.totalMembers - identifiableTotal);
    const purityPosterior = Math.min(
      1,
      Math.max(
        0,
        (rank.nigerianCount + purityPrior * priorPurity) /
          (identifiableTotal + purityPrior),
      ),
    );
    const noveltyRate = Math.min(
      1,
      Math.max(
        0,
        ((rank.novelNigerianCount ?? 0) +
          noveltyPriorJoiners * priorNoveltyRate) /
          (rank.newNigerianCount + noveltyPriorJoiners),
      ),
    );
    // Hidden members are expected to look like the group's posterior, so they
    // contribute their expected count instead of nothing. The normal score
    // credits the whole expected pool; the strict score first removes members
    // whose numbers are already saved as contacts.
    const expectedNigerianCount =
      rank.nigerianCount + hiddenMembers * purityPosterior;
    const strictNigerianCount =
      Math.max(0, rank.nigerianCount - savedNigerianCount) +
      hiddenMembers * purityPosterior;
    const novelStock = expectedNigerianCount * noveltyRate;
    const strictNovelStock = strictNigerianCount * noveltyRate;
    const incomingPrior = Math.max(5, Math.min(25, windowDays * 0.7));
    const incomingPurityPosterior = Math.min(
      1,
      Math.max(
        0,
        (rank.newNigerianCount + incomingPrior * priorPurity) /
          (rank.newMembers + incomingPrior),
      ),
    );
    const shrunkNovelPerDay =
      ((rank.novelNigerianCount ?? 0) + flowPseudoDays * flowPseudoRate) /
      (rank.observationDays + flowPseudoDays);

    const purityGate = smoothstep(0.35, 0.85, purityPosterior);
    const audience = saturate(novelStock, reachHalfSaturation);
    const strictAudience = saturate(strictNovelStock, reachHalfSaturation);
    const inflow =
      saturate(shrunkNovelPerDay, flowHalfSaturation) * incomingPurityPosterior;
    const liveness = saturate(
      rank.effectiveMessagesPerDay,
      activityHalfSaturation,
    );
    const inviteReach = saturate(
      credibleInvitesPerDay(rank),
      inviteHalfSaturation,
    );
    const supportScore = inflow * 4.0 + liveness * 1.5 + inviteReach * 1.0;

    const rawScore = purityGate * (audience * 3.5 + supportScore);
    const strictRawScore = purityGate * (strictAudience * 3.5 + supportScore);

    rank.acceptanceScore = Number.isFinite(rawScore)
      ? Number(Math.min(10, Math.max(0, rawScore)).toFixed(1))
      : 0;
    rank.strictAcceptanceScore = Number.isFinite(strictRawScore)
      ? Number(Math.min(10, Math.max(0, strictRawScore)).toFixed(1))
      : 0;
  }

  return ranked.sort((a, b) => {
    if (b.acceptanceScore !== a.acceptanceScore) {
      return b.acceptanceScore - a.acceptanceScore;
    }
    if (b.totalMembers !== a.totalMembers) {
      return b.totalMembers - a.totalMembers;
    }
    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });
}

async function tryParallelGroupChunks<T>(
  db: AppDatabase,
  jids: number[],
  minGroups: number,
  requestForChunk: (chunk: number[]) => Record<string, unknown>,
): Promise<T[] | null> {
  const dbPath = workerDbPath(db);
  if (!dbPath || jids.length < minGroups) return null;
  const chunks = chunkRoundRobin(jids, Math.min(workerCpuCount(), jids.length));
  const results = await runWorkerChunks(dbPath, chunks.map(requestForChunk));
  if (!results) return null;
  return results.flat() as T[];
}

// Worker results are validated before use: a malformed row must fall back
// to the sequential query rather than silently zero out real counts.
function rowsHaveNumericFields(rows: object[], fields: string[]): boolean {
  return rows.every((row) =>
    fields.every(
      (field) => typeof (row as Record<string, unknown>)[field] === "number",
    ),
  );
}

interface ParallelRankRow {
  groupJidRowId: number;
  totalMembers: number;
  identifiableMembers: number;
  nigerianCount: number;
  newMembers: number;
  newIdentifiableMembers: number;
  newNigerianCount: number;
  messageCount: number;
  inviteSenderCount: number;
  spamMessageCount: number;
  inviteCodes: string[];
}

async function tryParallelRank(options: {
  db: AppDatabase;
  groups: { jidRowId: number }[];
  cutoffSeconds: number;
  nowSeconds: number;
  startSecondsByGroup: Map<number, number>;
  inviteStartSecondsByGroup: Map<number, number>;
  selfJidRowIds: Set<number>;
}): Promise<ParallelRankRow[] | null> {
  const {
    db,
    groups,
    cutoffSeconds,
    nowSeconds,
    startSecondsByGroup,
    inviteStartSecondsByGroup,
    selfJidRowIds,
  } = options;
  const selfIds = Array.from(selfJidRowIds);
  const rows = await tryParallelGroupChunks<ParallelRankRow>(
    db,
    groups.map((g) => g.jidRowId),
    32,
    (chunk) => ({
      kind: "rank-chunk",
      jids: chunk,
      cutoffSeconds,
      nowSeconds,
      groupStarts: chunk.map((jid) => ({
        jid,
        startSeconds: startSecondsByGroup.get(jid) ?? cutoffSeconds,
        inviteStartSeconds: inviteStartSecondsByGroup.get(jid) ?? cutoffSeconds,
      })),
      selfJidRowIds: selfIds,
    }),
  );
  if (
    !rows ||
    !rowsHaveNumericFields(rows, [
      "groupJidRowId",
      "totalMembers",
      "identifiableMembers",
      "nigerianCount",
      "newMembers",
      "newIdentifiableMembers",
      "newNigerianCount",
      "messageCount",
      "inviteSenderCount",
      "spamMessageCount",
    ]) ||
    !rows.every((row) => Array.isArray(row.inviteCodes))
  ) {
    return null;
  }
  return rows;
}
