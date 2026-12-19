import { openPlace } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { useChatSplit } from "@/features/chat/split";
import { primeChat } from "@/state/link";

/** A list selection belongs to Threads even before that tab mounts. Links still use openChat. */
export function pickThread(id: string, duo: boolean) {
  if (!duo) return openChat(id);
  primeChat(id, { withReply: true });
  useChatSplit.setState(s => ({ id, pushed: null, pin: undefined, taps: (s.taps ?? 0) + 1, listShown: false }));
  openPlace("chats");
}
