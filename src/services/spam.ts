// Shared spam-shape helpers for the room rank scans. Both the parallel worker
// and the sequential fallback use these so the two paths cannot drift.

// A burst is a run of messages from one sender within this window. The first
// two are conversation; the third and later in the same burst are spam.
export const SPAM_BURST_WINDOW_SECONDS = 10 * 60;
export const SPAM_BURST_LIMIT = 2;

export interface BurstState {
  start: number;
  count: number;
}

export interface SenderBurst {
  invites: BurstState | null;
  textBursts: Map<number, BurstState>;
}

export function countBurst(
  state: BurstState | null | undefined,
  timestampSeconds: number,
): { state: BurstState; isSpam: boolean } {
  if (!state || timestampSeconds - state.start > SPAM_BURST_WINDOW_SECONDS) {
    return { state: { start: timestampSeconds, count: 1 }, isSpam: false };
  }
  const count = state.count + 1;
  return {
    state: { start: state.start, count },
    isSpam: count > SPAM_BURST_LIMIT,
  };
}

export function hashMessageText(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Reduces a message to a content template so lightly edited copies match:
 * case, numbers, links and punctuation vary between spam copies while the
 * pitch stays the same. Invite codes are kept because the same invite code is
 * a stronger match than two different ones. This is the cheap local stand-in
 * for the shingle/MinHash near-duplicate matching used in WhatsApp junk
 * message studies, where exact hashing misses lightly edited copies.
 */
export function normalizeMessageTemplate(text: string): string {
  return text
    .toLowerCase()
    .replace(/chat\.whatsapp\.com\/([a-z0-9_-]+)/g, "invite:$1")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\d+/g, "#")
    .replace(/[^\p{L}\p{N}<>:#]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}
