// Pure logic for the chats and artifacts of a channel (src/Projects.tsx): Chats/Artifacts grouping, search filtering, and 20-item paging.
// No DOM/React imports or relative runtime imports without extension so desktop/test/*.test.mjs runs it directly.
import type { Artifact, Chat, Project, State } from "./types";

export const PROJECT_PAGE_SIZE = 20;
export const PROJECT_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export type ProjectChatStatus = "needs-you" | "working" | null;

export function chatActiveStatus(
  state: Pick<State, "requests" | "streams">,
  chatId: string,
): ProjectChatStatus {
  if (state.requests?.some((r) => r.chatId === chatId)) return "needs-you";
  if (state.streams?.[chatId] !== undefined) return "working";
  return null;
}

export function folderLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? path : parts.slice(-2).join("/");
}

export function filterProjectChats<C extends Pick<Chat, "title" | "botId" | "botIds">>(
  chats: C[],
  query: string,
  botName: (botId: string) => string | undefined = () => undefined,
): C[] {
  const words = query.trim().toLowerCase();
  if (!words) return chats;
  return chats.filter((c) => {
    if ((c.title || "").toLowerCase().includes(words)) return true;
    const ids = c.botIds?.length ? c.botIds : [c.botId];
    return ids.some((id) => (botName(id) ?? "").toLowerCase().includes(words));
  });
}

export function filterProjectArtifacts<A extends Pick<Artifact, "name" | "chatTitle" | "botId">>(
  items: A[],
  query: string,
  botName: (botId: string) => string | undefined = () => undefined,
): A[] {
  const words = query.trim().toLowerCase();
  if (!words) return items;
  return items.filter(
    (item) =>
      (item.name || "").toLowerCase().includes(words) ||
      (item.chatTitle || "").toLowerCase().includes(words) ||
      (botName(item.botId) ?? "").toLowerCase().includes(words),
  );
}

export function pageItems<T>(items: T[], limit = PROJECT_PAGE_SIZE): { visible: T[]; older: number } {
  const safeLimit = Math.max(PROJECT_PAGE_SIZE, limit);
  const visible = items.slice(0, safeLimit);
  return { visible, older: Math.max(0, items.length - visible.length) };
}

export type ChatTimeBucket = "active" | "week" | "earlier";
export type ChatBucketGroup<C> = { key: ChatTimeBucket; title: string; chats: C[] };

export function groupProjectChats<C extends Pick<Chat, "id" | "time" | "title" | "botId" | "botIds">>(
  chats: C[],
  state: Pick<State, "requests" | "streams">,
  options: {
    query?: string;
    botName?: (botId: string) => string | undefined;
    now?: number;
    limit?: number;
  } = {},
): { groups: ChatBucketGroup<C>[]; total: number; shown: number; older: number } {
  const { query = "", botName = () => undefined, now = Date.now(), limit = PROJECT_PAGE_SIZE } = options;
  const filtered = filterProjectChats(chats, query, botName);
  const cutoff = now - PROJECT_WEEK_MS;

  const active: C[] = [];
  const week: C[] = [];
  const earlier: C[] = [];

  const sorted = [...filtered].sort((a, b) => b.time - a.time);
  for (const chat of sorted) {
    if (chatActiveStatus(state, chat.id)) active.push(chat);
    else if (chat.time >= cutoff) week.push(chat);
    else earlier.push(chat);
  }

  const ordered = [...active, ...week, ...earlier];
  const { visible, older } = pageItems(ordered, limit);
  const visibleSet = new Set(visible);

  const groups: ChatBucketGroup<C>[] = [];
  const visibleActive = active.filter((c) => visibleSet.has(c));
  const visibleWeek = week.filter((c) => visibleSet.has(c));
  const visibleEarlier = earlier.filter((c) => visibleSet.has(c));

  if (visibleActive.length) groups.push({ key: "active", title: "Active", chats: visibleActive });
  if (visibleWeek.length) groups.push({ key: "week", title: "This week", chats: visibleWeek });
  if (visibleEarlier.length) groups.push({ key: "earlier", title: "Earlier", chats: visibleEarlier });

  return { groups, total: ordered.length, shown: visible.length, older };
}

export async function confirmAndRemoveProjectArtifact(
  ask: (options: { title: string; body: string; confirm: string; danger: true }) => Promise<string | null>,
  remove: (projectId: string, artifactId: string) => Promise<unknown>,
  project: Pick<Project, "id" | "name">,
  item: Pick<Artifact, "id" | "name">,
): Promise<boolean> {
  const ok = await ask({
    title: "Remove from " + project.name + "?",
    body: item.name + " stays in its chat and on the computer.",
    confirm: "Remove",
    danger: true,
  });
  if (!ok) return false;
  await remove(project.id, item.id);
  return true;
}
