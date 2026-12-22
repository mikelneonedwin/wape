/**
 * Expands a raw room group id into the lookup keys stored room groups are
 * matched by: the id itself plus its bare-numeric JID forms. Ids that
 * already carry a server are used as-is.
 */
export function roomGroupIdKeys(rawId: string | number): string[] {
  const idString = String(rawId).toLowerCase();
  if (idString.includes("@")) {
    return [idString];
  }
  return [idString, `${idString}@g.us`, `${idString}@s.whatsapp.net`];
}
