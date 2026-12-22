// Grouping, navigation and connection details for the phone drawer.
import { PLACES } from "../all/places";
import { conversationGroups } from "../chat/channelRows";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import type { LinkState } from "@/link/client";
import type { ChatSummary } from "@/link/types";
import type { NavStackSnapshot } from "@/state/forwardHistoryLogic";

export type DrawerChat = Pick<ChatSummary, "id" | "title" | "botId" | "botIds" | "time" | "pinned" | "archived" | "schedules" | "main" | "count" | "topicChannel" | "projectChat" | "projectId" | "hostName">;

/** How many recent threads the drawer lists; the rest are a tap away in Threads. */
export const DRAWER_RECENT = 12;

/**
 * The drawer's threads: pinned ones first (newest first), then the latest of the rest. Archived
 * chats and routine chats (they have their own place) are left out, and no chat shows twice.
 */
export function drawerThreads(chats: readonly DrawerChat[], primaryMain?: string, recent = DRAWER_RECENT) {
  const { channels, threads } = conversationGroups(chats.filter(chat => !chat.archived && !isRoutineChat(chat)), true, undefined, primaryMain);
  threads.sort((a, b) => b.time - a.time);
  return { channels, pinned: threads.filter(chat => chat.pinned), recent: threads.filter(chat => !chat.pinned).slice(0, Math.max(0, recent)) };
}

/** The row that opens the screen immediately behind the drawer. A pushed page can
 * belong to a different destination from the tab that's still mounted beneath it. */
export function drawerSelection(stack: NavStackSnapshot | null, listHome: boolean) {
  const page = stack?.routes.findLast(route => route.name !== "drawer");
  if (!page) return;
  if (page.name === "(tabs)") {
    switch (stack?.activeTab) {
      case "conversation": return listHome ? "bots" : "index";
      case "brief": return "inbox";
      case "studio": return "projects";
      default: return stack?.activeTab;
    }
  }
  if (page.name === "main") return "index";
  if (page.name === "projects/index") return "projects";
  const id = page.params?.id;
  if (page.name === "place/[id]" && typeof id === "string") return id === "home" ? "bots" : id;
  if (page.name === "chat/[id]" && typeof id === "string") return "thread:" + id;
  return PLACES.find(place => place.route === "/" + page.name.replace(/\/index$/, ""))?.id;
}

/** Use words as well as the status dot. A merged link may still be online
 * while one or more of the selected computers are unreachable. */
export function computerLine(input: { unified: boolean; name?: string; link: LinkState; hosts: readonly { included: boolean; state: string }[] }) {
  if (!input.unified) {
    const status = { online: "Connected", connecting: "Connecting…", offline: "Offline", revoked: "Access revoked" }[input.link];
    return { label: input.name || "Computer", status, online: input.link === "online" };
  }
  const hosts = input.hosts.filter(host => host.included);
  const up = hosts.filter(host => host.state === "online").length;
  const all = hosts.length;
  return { label: "All computers", status: all ? `${up} of ${all} online` : "Connecting…", online: all > 0 && up === all };
}
