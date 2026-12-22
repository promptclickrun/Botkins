// The first tab, where the app opens: the chat with the person's bot. It starts on the primary bot
// (the first in the computer's order), the last one used, or the chosen startup bot.
import { useIsFocused } from "expo-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { ChatPane } from "@/features/chat/ChatScreen";
import { openChat } from "@/features/chat/navigate";
import { FaceChatHeader, FaceChatPage } from "@/features/face/FaceChatHeader";
import type { Bot } from "@/link/types";
import { useBots, useCan, useCapability, useChats, useOnline, useReady } from "@/state/hooks";
import { api, attempt, startBotThread } from "@/state/link";
import { useWorkAccess } from "./useWorkAccess";
import { BotAvatar, EmptyState, LinkBanner, Loading, openDrawer, space, useEdgePaneRegistration, useShape } from "@/ui";
import Home from "./Home";
import { homeChat } from "./homeBot";
import { rowTop } from "./strip";
import { useCarousel } from "./useCarousel";

const stay = () => {};

/** The page while there is no chat to show yet: the bot's color and the header a chat has. */
function Waiting({ bot, children }: { bot?: Bot; children: ReactNode }) {
  const shape = useShape();
  return (
    <FaceChatPage bot={bot}>
    <View style={{ flex: 1, ...shape.margins, paddingLeft: shape.left, paddingRight: shape.right, paddingTop: rowTop(shape.top) }}>
      <FaceChatHeader bot={bot} />
      <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm }}>
        <LinkBanner />
      </View>
      <View style={{ flex: 1, justifyContent: "center", paddingBottom: shape.tabRoom }}>{children}</View>
    </View>
    </FaceChatPage>
  );
}

export default function BotHome({ page }: { /** Opened over Home, as a page: a back swipe or Android's Back returns there. */ page?: boolean } = {}) {
  const shape = useShape();
  const focused = useIsFocused();
  const synced = useReady();
  const bots = useBots();
  const chats = useChats();
  const canCreate = useCan("chats", "create");
  const access = useWorkAccess();
  const online = useOnline();
  const main = useCapability("main-chat-v1");
  const { bot, person, unified, waitHome } = useCarousel(bots, access);
  const botId = bot?.id;
  const viewer = botId && unified ? access(botId) : undefined;
  const canChat = unified ? !!viewer : canCreate;
  useEdgePaneRegistration({ active: focused && !page && !!bot && canChat, leading: { open: openDrawer, label: "Menu", chat: true } });
  const want = botId && canChat ? homeChat(chats, botId, viewer?.main ?? main, viewer?.personId ?? person) : undefined;
  const canMake = unified ? viewer?.live : online && canCreate;
  const chatId = want && "id" in want ? want.id : undefined;
  const make = want && "make" in want ? want.make : undefined;

  // A Main chat that isn't there yet is the computer's to make, once for each bot; it arrives by itself.
  const asked = useRef(new Set<string>());
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (botId && chatId) {
      asked.current.delete(botId);
      setFailed((current) => (current === botId ? null : current));
    }
  }, [botId, chatId]);
  useEffect(() => {
    if (!botId || make !== "main" || !canMake || asked.current.has(botId)) return;
    asked.current.add(botId);
    api.mainChat(botId).catch(() => {
      asked.current.delete(botId);
      setFailed(botId);
    });
  }, [botId, make, canMake]);

  if (!synced || waitHome)
    return (
      <Waiting>
        <Loading />
      </Waiting>
    );
  // No bots yet, or a role that may not chat: Home has the first steps and the bots' pages.
  if (!bot || !canChat) return <Home back={page} />;

  if (chatId)
    return (
      <View style={{ flex: 1, paddingLeft: shape.left, paddingRight: shape.right }}>
        <ChatPane id={chatId} onLeave={stay} home onOpen={openChat} />
      </View>
    );
  if (make === "ask")
    return (
      <Waiting bot={bot}>
        <EmptyState art={<BotAvatar bot={bot} size={96} />} title={bot.name} text="No chat yet." action="Start a chat" onAction={() => void attempt(startBotThread(bot.id)).then(id => id && openChat(id))} />
      </Waiting>
    );
  if (failed === bot.id)
    return (
      <Waiting bot={bot}>
        <EmptyState
          art={<BotAvatar bot={bot} size={96} />}
          title={bot.name}
          text="Couldn't open this chat."
          action="Try again"
          onAction={() => {
            setFailed(null);
            asked.current.delete(bot.id);
            void attempt(api.mainChat(bot.id));
          }}
        />
      </Waiting>
    );
  return (
    <Waiting bot={bot}>
      <Loading />
    </Waiting>
  );
}
