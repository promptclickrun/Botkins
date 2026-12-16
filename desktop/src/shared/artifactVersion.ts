type FileInfo = { id: string; botId: string; path: string; version?: string; time: number; size: number | null };

/** Sending a path again can create a second index ID. Share bytes only within the same
 * host-scoped bot and path, never by display name. Older hosts have no file version. */
export const artifactSlot = (item: FileInfo) => item.version && item.botId && item.path
  ? JSON.stringify([item.botId, item.path]) : item.id;

export const artifactVersion = (item: FileInfo) => item.version ?? `legacy:${item.time}:${item.size}`;

/** A view also needs the ID for actions, even if the bytes are unchanged. */
export const artifactKey = (item: FileInfo) => item.id + "\u0000" + artifactVersion(item);
