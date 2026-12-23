// Opens a chat screen without ever stacking the same chat id twice.
import { type Href, router } from "expo-router";
import { navigationRef } from "expo-router/build/global-state/navigationRef";
import { leaveChatForGood, showThreads, threadsOpen } from "@/features/all/open";
import { spaceRoute } from "@/features/spaces/logic";
import { byId } from "@/state/byId";
import { snapshotFromRootState } from "@/state/forwardHistoryLogic";
import { primeChat } from "@/state/link";
import { useApp } from "@/state/store";
import { chatInStack, type ChatParams, navigateToChat, type StackState } from "./chatNavigation";
import { openFromList } from "./split";

export { chatInStack, chatRouteId, navigateToChat, type ChatParams } from "./chatNavigation";

function rootStackState(): StackState | undefined {
  if (!navigationRef.isReady()) return undefined;
  return snapshotFromRootState(navigationRef.getRootState()) ?? undefined;
}

/** A compact Threads selection already primed its chat. Only push after the list has focus. */
export function openThreadPage(params: ChatParams) {
  navigateToChat(params, router, rootStackState());
}

/** Leaves a chat that is archived or deleted. */
export const backToChats = () => leaveChatForGood(rootStackState());

/**
 * Opens a chat as a page over what is on screen. While Threads is in the path its list takes the
 * choice instead, except for Main chats and links, which open over Home. Main may be created before
 * its summary arrives.
 */
export function openChat(id: string, extra?: Omit<ChatParams, "id">, options?: { resetToHome?: boolean; main?: boolean; fromThreads?: boolean; replace?: boolean }) {
  const stack = rootStackState();
  const main = options?.main || byId(useApp.getState().parts.chats, id)?.main;
  if (!main && !options?.resetToHome && extra?.sheet !== "1" && threadsOpen(stack) && chatInStack(stack, id) === "absent") {
    const target = extra?.draft || extra?.board || extra?.at ? { id, draft: extra.draft, board: extra.board, at: extra.at } : undefined;
    openFromList(id, extra?.pin, target);
    if (options?.fromThreads && router.canGoBack()) return router.back();
    return showThreads();
  }
  primeChat(id, { withReply: true });
  const params: ChatParams = {
    id,
    ...(extra?.draft !== undefined && { draft: extra.draft }),
    ...(extra?.board !== undefined && { board: extra.board }),
    ...(extra?.at !== undefined && { at: extra.at }),
    ...(extra?.pin !== undefined && { pin: extra.pin }),
    ...(extra?.sheet === "1" && { sheet: extra.sheet }),
    ...(extra?.sheet === "1" && extra.expanded === "1" && { expanded: extra.expanded }),
  };
  if (options?.replace && chatInStack(stack, id) === "absent") return router.replace({ pathname: "/chat/[id]", params });
  navigateToChat(params, router, stack, options);
}

/** Navigates to a space screen and optionally scrolls to + highlights a panel by key. */
export function openSpace(spaceId: string, panelKey?: string) {
  router.push(spaceRoute(spaceId, undefined, panelKey) as unknown as Href);
}
