// Every update of a chat, in its Activity: where those already seen are found again, each opening to
// its card (Updates.tsx has the pill's panel).
import { useMemo } from "react";
import { View } from "react-native";
import { useBots, useChat } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Label } from "@/ui";
import { ChatPeopleLook } from "./ChatPeopleLook";
import { FeedLookContext } from "./feedLook";
import { MessageRow } from "./Messages";
import { openChat } from "./navigate";
import { UpdateList, useChatUpdates } from "./Updates";
import { useChatLook } from "./useChatLook";

export function ActivityUpdates({ chatId }: { chatId: string }) {
  const view = useApp((state) => state.chats[chatId]);
  const updates = useChatUpdates(chatId, view);
  const chat = useChat(chatId);
  const all = useBots();
  const bots = useMemo(() => new Map(all.map((bot) => [bot.id, bot])), [all]);
  const look = useChatLook(chat?.botId, !!chat?.projectChat);
  if (!updates.all.length) return null;
  return (
    <View>
      <Label>Updates</Label>
      <ChatPeopleLook chat={chat} bots={bots}>
        <FeedLookContext.Provider value={look}>
          <UpdateList items={updates.all} card={(one) => (
            <MessageRow item={{ kind: "message", key: "m" + one.index, message: one.message, index: one.index, end: false, latest: false }} chatId={chatId}
              group={!!chat?.botIds && chat.botIds.length > 1} bots={bots} onSend={(text) => void attempt(api.send(chatId, text))} onOpenChat={openChat} />
          )} />
        </FeedLookContext.Provider>
      </ChatPeopleLook>
    </View>
  );
}
