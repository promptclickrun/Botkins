// Channels, from the Face menu: every topic channel this person can see, and New channel. Project
// chats and one-off threads stay in Threads. The rows, their menus and swipes are the Threads list's
// own (ChatBoard.tsx), so a channel works the same in both. A channel opens over this page.
import { type Href, router, useIsFocused } from "expo-router";
import { Hash, Plus } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { ChatBoard, type ChatBoardFrame } from "@/features/chat/ChatBoard";
import { conversationGroups } from "@/features/chat/channelRows";
import { openChat } from "@/features/chat/navigate";
import { runningFromKey, selectRunning } from "@/features/chat/sections";
import { createThreadItems, type ThreadEnv } from "@/features/chat/threadItems";
import { orderThreads } from "@/features/chat/threadsOrder";
import { useCanCreateTopicChannel } from "@/features/chat/useTopicChannelAccess";
import type { ChatSummary } from "@/link/types";
import { useBots, useCan, useChats, useReady } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { useInboxDay } from "@/state/useInboxDay";
import { BackdropLayer, FaceHeader, EmptyState, IconButton, LinkBanner, Loading, space, useFrozenWhenHidden, useOnShow, useShape, useTheme } from "@/ui";

const NONE: ChatSummary[] = [];
const FOLDED: ReadonlySet<string> = new Set();
const newChannel = () => router.push("/topic-channel" as Href);
const open = (id: string) => openChat(id);
// The board's other actions belong to sections and pinned messages, which this page doesn't list.
const unused = () => {};

function ChannelList() {
  const focused = useIsFocused();
  const shown = useAppActive(useOnShow(focused));
  const live = { chats: useChats(), bots: useBots(), synced: useReady(), running: useApp(selectRunning), canCreate: useCanCreateTopicChannel() };
  // A covered page keeps what it showed: replies streaming in the channel over it draw nothing here.
  const { chats, bots, synced, running, canCreate } = useFrozenWhenHidden(live, shown);
  const canView = useCan("agents", "view");
  const canChat = useCan("agents", "chat");
  const unified = useApp((state) => state.unified);
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const { colors } = useTheme();
  const shape = useShape();
  const { insets } = shape.viewport;
  const frame = useMemo<ChatBoardFrame>(
    () => ({ top: space.xs, bottom: insets.bottom + space.xxl, left: space.xl + shape.left, right: space.xl + shape.right, edgeTop: insets.top }),
    [insets.top, insets.bottom, shape.left, shape.right],
  );
  const today = useInboxDay(shown && synced);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const toggleArchived = useCallback(() => setArchivedOpen((now) => !now), []);

  const { channels, archived } = useMemo(() => {
    const topics = chats.filter((chat) => chat.topicChannel);
    return {
      channels: conversationGroups(topics.filter((chat) => !chat.archived), false, runningFromKey(running)).channels,
      archived: orderThreads(topics.filter((chat) => chat.archived)),
    };
  }, [chats, running]);
  const env = useMemo<ThreadEnv>(
    () => ({ bots: new Map(bots.map((bot) => [bot.id, bot])), unified, canView, canChat, movable: false, markedId: null, workers: undefined, running: runningFromKey(running) }),
    [bots, unified, canView, canChat, running],
  );
  const [build] = useState(createThreadItems);
  const items = useMemo(() => {
    const built = build({ channels, pinned: NONE, groups: [], folded: FOLDED, pins: [], archivedCount: archived.length, archivedOpen, archived: archivedOpen ? archived : NONE, emptyText: "", env });
    // The page's own title and empty state stand in for the list's.
    return built.filter((item) => item.type === "chat" || item.type === "archived");
  }, [build, channels, archived, archivedOpen, env]);

  return (
    <View style={{ flex: 1, ...shape.margins, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      <ChatBoard shown={shown} today={today} search="" items={synced ? items : []} sections={undefined} bots={bots} frame={frame}
        bar={<FaceHeader title="Channels" top={insets.top} left={frame.left} right={frame.right}
          actions={canCreate && <IconButton icon={Plus} label="New channel" variant="accent" size={44} onPress={newChannel} />} />}
        header={<View style={{ paddingLeft: frame.left, paddingRight: frame.right, paddingBottom: space.sm }}>
          <LinkBanner animate={false} />
          {!synced ? <Loading /> : !channels.length && <EmptyState icon={Hash} title="No channels yet"
            text={canCreate ? "Give a topic its own channel and choose the agents that answer there." : "Channels shared with you show up here."}
            action={canCreate ? "New channel" : undefined} onAction={canCreate ? newChannel : undefined} />}
        </View>}
        onOpen={open} onToggleArchived={toggleArchived} onToggleGroup={unused} onDrop={unused} onOpenPin={unused} onUnpinMessage={unused} />
    </View>
  );
}

export default function Channels() {
  return <ChannelList />;
}
