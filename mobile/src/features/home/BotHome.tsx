// Home follows the current primary. /main holds an explicitly opened conversation above it.
import { useIsFocused } from "expo-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { ChatPane } from "@/features/chat/ChatScreen";
import { openChat } from "@/features/chat/navigate";
import { FaceChatHeader, FaceChatPage } from "@/features/face/FaceChatHeader";
import type { Bot } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useBots, useCan, useCapability, useChats, useReady } from "@/state/hooks";
import { api, attempt, startBotThread } from "@/state/link";
import { useWorkAccess } from "./useWorkAccess";
import { BotAvatar, EmptyState, LinkBanner, Loading, space, useShape } from "@/ui";
import { BotSidebar } from "./BotSidebar";
import Home from "./Home";
import { homeChat } from "./homeBot";
import { rowTop } from "./strip";
import { useCarousel } from "./useCarousel";

const stay = () => {};

/** The page while there is no chat to show yet: the same header and menu as the chat itself. */
function Waiting({ bot, children }: { bot?: Bot; children: ReactNode }) {
  const shape = useShape();
  const showNameAndRole = useChatPrefs(prefs => prefs.showNameAndRole);
  return (
    <FaceChatPage bot={bot}>
      <View style={{ flex: 1, ...shape.margins, paddingTop: rowTop(shape.top),
        ...(!bot && { paddingLeft: shape.left, paddingRight: shape.right }) }}>
        <FaceChatHeader bot={bot} identity={bot ? { showNameAndRole, compact: shape.viewport.height < 500 } : undefined} />
        <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm }}>
          <LinkBanner />
        </View>
        <View style={{ flex: 1, justifyContent: "center" }}>{children}</View>
      </View>
    </FaceChatPage>
  );
}

export default function BotHome({ landing = false }: { landing?: boolean }) {
  const focused = useIsFocused();
  const ready = useReady();
  const bots = useBots();
  const chats = useChats();
  const canCreate = useCan("chats", "create");
  const access = useWorkAccess();
  const main = useCapability("main-chat-v1");
  const { bot, primary, shown, person, unified, waitHome } = useCarousel(bots, access, landing);
  const botId = bot?.id;
  const viewer = botId ? access(botId) : undefined;
  const canChat = unified ? !!viewer : canCreate;
  const hasMain = unified ? !!viewer?.main : main;
  const want = botId && canChat ? homeChat(chats, botId, hasMain, viewer?.personId ?? person) : undefined;
  // Draw from cache, but never create a chat under a deep link or before that host is live.
  const canMake = focused && viewer?.live && canChat;
  const chatId = want && "id" in want ? want.id : undefined;
  const make = want && "make" in want ? want.make : undefined;

  // A Main chat that isn't there yet is the computer's to make, once for each bot; it arrives by itself.
  const asked = useRef(new Set<string>());
  const [retry, setRetry] = useState(0);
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
  }, [botId, make, canMake, retry]);

  if (!ready || waitHome)
    return (
      <Waiting>
        <Loading />
      </Waiting>
    );
  // No bots yet, or a role that may not chat: Home has the first steps and the bots' pages.
  if (!bot || !canChat) return <Home back={!landing} />;

  return (
    <BotSidebar bots={shown} primary={primary?.id} current={bot.id} landing={landing}>
      {(beside, covered, onWork) => chatId
        ? <ChatPane id={chatId} onLeave={stay} home onOpen={openChat} beside={beside} covered={covered} onWork={onWork} />
        : <Waiting bot={bot}>
            {make === "ask" ? (
              <EmptyState art={<BotAvatar bot={bot} size={96} />} title={bot.name} text="No chat yet." action="Start a chat" onAction={() => void attempt(startBotThread(bot.id)).then(id => id && openChat(id))} />
            ) : failed === bot.id ? (
              <EmptyState
                art={<BotAvatar bot={bot} size={96} />}
                title={bot.name}
                text="Couldn't open this chat."
                action="Try again"
                onAction={() => { setFailed(null); setRetry(value => value + 1); }}
              />
            ) : <Loading />}
          </Waiting>}
    </BotSidebar>
  );
}
