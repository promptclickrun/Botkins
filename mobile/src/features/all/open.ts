// Pinned destinations use their own tab. From the phone dock, the rest share More.
// Links from inside another screen keep their standalone page and native Back.
import { type Href, router } from "expo-router";
import type { StackState } from "@/features/chat/chatNavigation";
import { usePrefs } from "@/state/prefs";
import type { PinId } from "@/state/tabs";
import { isPin, type PlaceId, placeRoute } from "./places";

const TAB_ROUTES: Record<PinId, string> = { chats: "/chats", projects: "/studio", spaces: "/spaces", work: "/work", market: "/market" };

/** Whether a tab is on the bar now. */
export const onBar = (id: PinId) => usePrefs.getState().bar.includes(id);

/** Remove the picker or deep link, never leaving it under the new conversation. */
export function showThreads(replace: boolean, stack?: StackState) {
  const top = stack?.routes.at(-1);
  if (onBar("chats")) {
    if (top?.name === "(tabs)") return openPlace("chats");
    return router.dismissTo("/chats");
  }
  const place = stack?.routes.findLast(route => route.name === "place/[id]");
  const href = { pathname: "/place/[id]", params: { id: "chats" } } as const;
  if (place?.params?.id === "chats") {
    if (place !== top) router.dismissTo(href);
    return;
  }
  if (replace) return router.replace(href);
  openPlace("chats");
}

export function openPlace(id: PlaceId, from: "page" | "dock" = "page") {
  if (isPin(id) && onBar(id)) return router.navigate(TAB_ROUTES[id] as Href);
  if (from === "dock") return router.navigate({ pathname: "/all", params: { destination: id } } as Href);
  if (!isPin(id)) {
    const route = placeRoute(id);
    if (route) router.push(route as Href);
    return;
  }
  if (id === "projects") router.push("/projects");
  else router.push({ pathname: "/place/[id]", params: { id } } as unknown as Href);
}

/**
 * Back to the Chats list from a page over it, when a chat is left for good: its tab when Chats is on
 * the bar, otherwise Chat.
 */
export function backToChats() {
  router.dismissTo((onBar("chats") ? "/chats" : "/conversation") as Href);
}

/** Push the full list over Inbox or Carousel without changing the first tab. */
export function openAllBots() {
  router.push({ pathname: "/place/[id]", params: { id: "home" } } as Href);
}

export function openOtherMain(now: "carousel" | "list") {
  if (now === "carousel") openAllBots();
  else router.push("/main" as Href);
}
