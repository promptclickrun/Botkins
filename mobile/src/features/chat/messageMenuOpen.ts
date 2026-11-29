// The message that was held, and what its chat can do with it, wait here while its drawer is open:
// the drawer is a screen of its own (src/app/chat/message.tsx), so it can't be handed them as props.
import { router } from "expo-router";
import { create } from "zustand";
import type { MessageMenuTarget } from "./messageMenu";

export const useMessageMenu = create<{ target: MessageMenuTarget | null }>(() => ({ target: null }));

/** Opens the drawer on a held message. */
export function openMessageMenu(target: MessageMenuTarget) {
  useMessageMenu.setState({ target });
  router.push("/chat/message");
}
