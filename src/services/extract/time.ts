/** WhatsApp timestamps arrive in seconds or milliseconds; normalizes to ms. */
export function timestampToMs(timestamp: number): number {
  return timestamp > 1_000_000_000_000 ? timestamp : timestamp * 1000;
}
