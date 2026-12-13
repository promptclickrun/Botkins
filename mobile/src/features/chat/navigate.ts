// Opens a chat screen without ever stacking the same chat id twice.
import { type Href, router } from "expo-router";
import { navigationRef } from "expo-router/build/global-state/navigationRef";
import { spaceRoute } from "@/features/spaces/logic";
import { snapshotFromRootState } from "@/state/forwardHistoryLogic";
import { primeChat } from "@/state/link";
import { type ChatParams, navigateToChat, type StackState } from "./chatNavigation";

export { chatInStack, chatRouteId, navigateToChat, type ChatParams } from "./chatNavigation";

function rootStackState(): StackState | undefined {
  if (!navigationRef.isReady()) return undefined;
  return snapshotFromRootState(navigationRef.getRootState()) ?? undefined;
}

/**
 * Navigates to a chat without pushing a duplicate copy of the same chat id:
 * already on top -> update extra params in place (or no-op);
 * in the stack under another screen -> pop back to it;
 * absent -> push.
 */
export function openChat(id: string, extra?: Omit<ChatParams, "id">, options?: { resetToHome?: boolean }) {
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
  navigateToChat(params, router, rootStackState(), options);
}

/** Navigates to a space screen and optionally scrolls to + highlights a panel by key. */
export function openSpace(spaceId: string, panelKey?: string) {
  router.push(spaceRoute(spaceId, undefined, panelKey) as unknown as Href);
}
