// The first tab, where the app opens: the chat with the person's bot. It starts on the primary bot
// (the first in the computer's order), the last one used, or the chosen startup bot.
import { useIsFocused } from "expo-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChatPane } from "@/features/chat/ChatScreen";
import { BotChatHeader } from "@/features/chat/BotChatHeader";
import { openChat } from "@/features/chat/navigate";
import type { Bot } from "@/link/types";
import { useBots, useCan, useCanArrange, useCapability, useChats, useOnline, useReady } from "@/state/hooks";
import { api, attempt, startBotThread } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { browseHome } from "@/state/homeTarget";
import { useWorkAccess } from "./useWorkAccess";
import { SYNC_SETTINGS_CAP } from "../../../link-host/settings-sync.mjs";
import { BackdropLayer, BotAvatar, EmptyState, LinkBanner, Loading, openDrawer, space, useEdgePaneRegistration, useShape, useTheme } from "@/ui";
import Home from "./Home";
import { movedOrder, rememberCarousel, homeChat } from "./homeBot";
import { applyPlan } from "./drag";
import { rowPlan } from "./rowDrag";
import { rowTop } from "./strip";
import { useCarousel } from "./useCarousel";

const stay = () => {};

/** The tab's frame while there is no chat to show yet: beside the side rail, under the status bar, with the row of bots on top. */
function Waiting({ strip, children }: { strip?: ReactNode; children: ReactNode }) {
  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const insets = useSafeAreaInsets();
  const shape = useShape();
  return (
    <View style={{ flex: 1, ...shape.margins, backgroundColor: hasBackdrop ? "transparent" : colors.canvas, paddingLeft: shape.left, paddingRight: shape.right, paddingTop: rowTop(insets.top) }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {strip}
      <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm }}>
        <LinkBanner />
      </View>
      <View style={{ flex: 1, justifyContent: "center", paddingBottom: shape.tabRoom }}>{children}</View>
    </View>
  );
}

export default function BotHome({ page }: { /** Opened as a page from the list of bots: the row's first button goes back to it. */ page?: boolean } = {}) {
  const { colors } = useTheme();
  const shape = useShape();
  const focused = useIsFocused();
  const synced = useReady();
  const bots = useBots();
  const chats = useChats();
  const canCreate = useCan("chats", "create");
  const access = useWorkAccess();
  const online = useOnline();
  const main = useCapability("main-chat-v1");
  const { bot, fixed, held, hostCarouselOrder, person, refs, scope, shown, unified, waitHome } = useCarousel(bots, access);
  const canSyncCarousel = useCapability(SYNC_SETTINGS_CAP);
  const canArrange = useCanArrange();
  const botId = bot?.id;
  const viewer = botId && unified ? access(botId) : undefined;
  const canChat = unified ? !!viewer : canCreate;
  useEdgePaneRegistration({ active: focused && !page && !!bot && canChat, leading: { open: openDrawer, label: "Menu" } });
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

  const pushCarousel = (orderedBots: Bot[]) => {
    if (!canSyncCarousel || !online || !api.setPreferences) return;
    const merged = rememberCarousel(hostCarouselOrder ?? [], orderedBots.map(entry => refs(entry)[0] || entry.id));
    if (unified) {
      // Fan out to all online hosts in unified mode so whichever computer desktop connects to has the same carousel order.
      void api.setPreferences({ carouselOrder: merged }).catch(() => {});
      return;
    }
    void api.setPreferences({ carouselOrder: merged }).catch(() => {});
  };
  const move = (id: string, to: number) => {
    if (unified) {
      const ids = movedOrder(shown.map(entry => entry.id), id, to);
      if (!ids) return false;
      const byId = new Map(shown.map(entry => [entry.id, entry]));
      const nextBots = ids.map(entryId => byId.get(entryId)).filter((entry): entry is Bot => !!entry);
      const orders = usePrefs.getState().carouselOrders ?? {};
      setPrefs({ carouselOrders: { ...orders, [scope]: rememberCarousel(orders[scope] ?? [], ids) } });
      pushCarousel(nextBots);
      return true;
    }
    const plan = rowPlan(held.shown, id, to);
    if (plan) {
      const orders = usePrefs.getState().carouselOrders ?? {};
      const nextBots = applyPlan(held.shown, id, plan);
      const ids = nextBots.map(entry => entry.id);
      setPrefs({ carouselOrders: { ...orders, [scope]: rememberCarousel(orders[scope] ?? [], ids) } });
      pushCarousel(nextBots);
      held.carry(id, plan);
    }
    return !!plan;
  };
  const row = {
    bots: shown, chosen: bot.id, free: unified, back: page,
    onPick: (id: string) => browseHome(id, fixed, setPrefs),
    onMove: canArrange && online ? move : undefined,
  };
  const strip = <BotChatHeader {...row} home />;
  if (chatId)
    return (
      <View style={{ flex: 1, paddingLeft: shape.left, paddingRight: shape.right, backgroundColor: colors.canvas }}>
        <ChatPane id={chatId} onLeave={stay} bar={row} onOpen={openChat} />
      </View>
    );
  if (make === "ask")
    return (
      <Waiting strip={strip}>
        <EmptyState art={<BotAvatar bot={bot} size={96} />} title={bot.name} text="No chat yet." action="Start a chat" onAction={() => void attempt(startBotThread(bot.id)).then(id => id && openChat(id))} />
      </Waiting>
    );
  if (failed === bot.id)
    return (
      <Waiting strip={strip}>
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
    <Waiting strip={strip}>
      <Loading />
    </Waiting>
  );
}
