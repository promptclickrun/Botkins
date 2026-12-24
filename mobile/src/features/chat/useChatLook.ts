// What a chat's rows are drawn with (feedLook.ts), from the settings and the chat: the list's, and the
// updates panel's and Activity's cards, which are drawn outside it.
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatPrefs } from "@/state/chatPrefs";
import { usePart } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import type { FeedLook } from "./feedLook";
import { myself } from "./people";

export function useChatLook(chatBotId: string | undefined, projectChat: boolean): FeedLook {
  const chatLook = useChatPrefs(useShallow((prefs) => ({ rich: true, markdown: prefs.markdown, timestamps: prefs.timestamps, highlight: prefs.highlight, wrapCode: prefs.wrapCode, usageLine: prefs.usageLine, showModelUsed: prefs.showModelUsed })));
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const me = myself(usePart("meta"));
  return useMemo(() => ({ ...chatLook, agentMessages, agentBubbleColor, me, chatBotId, projectChat }), [chatLook, agentMessages, agentBubbleColor, me, chatBotId, projectChat]);
}
