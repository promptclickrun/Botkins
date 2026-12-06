// The drawer from the first tab's top-left button: what it lists, as plain logic. Places (Home, the
// bot on show, All), what waits on the person, pinned threads, then the latest threads in one flat
// list, and at its foot New, Search and Settings and the computer in use. No React Native imports,
// so tests/drawer.test.ts runs it.

export type DrawerChat = { id: string; title: string; botId: string; time: number; pinned?: boolean; archived?: boolean; routine?: boolean };

/** How many recent threads the drawer lists; the rest are a tap away in Threads. */
export const DRAWER_RECENT = 12;

/**
 * The drawer's threads: pinned ones first (newest first), then the latest of the rest. Archived
 * chats and routine chats (they have their own place) are left out, and no chat shows twice.
 */
export function drawerThreads(chats: readonly DrawerChat[], recent = DRAWER_RECENT): { pinned: DrawerChat[]; recent: DrawerChat[] } {
  const live = chats.filter((chat) => !chat.archived && !chat.routine).sort((a, b) => b.time - a.time);
  return { pinned: live.filter((chat) => chat.pinned), recent: live.filter((chat) => !chat.pinned).slice(0, Math.max(0, recent)) };
}

/** The computer line at the foot: its name, or how many of the joined computers answer. */
export function computerLine(input: { unified: boolean; name?: string; hosts: { online: boolean }[] }): { label: string; online: boolean } {
  if (!input.unified) return { label: input.name || "Computer", online: true };
  const up = input.hosts.filter((host) => host.online).length;
  const all = input.hosts.length;
  return { label: up === all ? "All computers" : up + "/" + all + " computers", online: all > 0 && up === all };
}
