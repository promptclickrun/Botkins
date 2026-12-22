// Opens a place, and leaves one. A place opens over Face Home with navigate, which closes what was
// open over Home before (src/state/screenNavigation.ts). A pushed detail still goes back to its place.
import { type Href, router } from "expo-router";
import type { StackState } from "@/features/chat/chatNavigation";
import { goFaceHome } from "@/features/face/navigation";
import { type PlaceId, placeRoute } from "./places";

const inPath = (stack: StackState | undefined, name: string) =>
  !!stack?.routes.slice(0, (stack.index ?? stack.routes.length - 1) + 1).some((route) => route.name === name);

/** Whether Threads is in the path. Its list then keeps the choice of thread, beside the chat where there is room. */
export const threadsOpen = (stack?: StackState) => inPath(stack, "chats");

/** Back to Threads, closing the picker or the page over it. */
export const showThreads = () => router.dismissTo("/chats" as Href);

export function openPlace(id: PlaceId) {
  router.navigate(placeRoute(id) as Href);
}

/** When a chat is left for good (archived, deleted): the list it was opened from, or Home. */
export function leaveChatForGood(stack?: StackState) {
  if (inPath(stack, "chats")) showThreads();
  else if (inPath(stack, "channels")) router.dismissTo("/channels" as Href);
  else goFaceHome();
}

/** Every channel, projects among them (src/features/channels/ChannelsPage.tsx). */
export const openChannels = () => router.navigate("/channels" as Href);

/**
 * Search, from the Face menu. With no tabs or drawer it is the way to everything the menu leaves out:
 * Threads, Work, Projects, Tasks, Spaces, Files, Wiki, My to-dos, one thread, one message.
 */
export const openSearch = () => router.push("/search" as Href);

/** Every bot, to arrange and manage. */
export const openAllBots = () => router.navigate("/bots" as Href);
