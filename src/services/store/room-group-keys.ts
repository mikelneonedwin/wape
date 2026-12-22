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

/**
 * A room's group ids, under whichever field the room record carries them:
 * reads always populate both fields with the same array, but older or
 * partially built room records may only have one.
 */
export function getRoomGroupIds(room: {
  groupIds?: (string | number)[] | null;
  groupJidRowIds?: (string | number)[] | null;
}): (string | number)[] {
  return room.groupIds ?? room.groupJidRowIds ?? [];
}
