// Channels: every one of them, latest first, each with its Lead's face. A project is a channel, so each project is
// here too, once (desktop/src/shared/channel.ts). A row opens the conversation, or the channel's page while there is none
// yet. Held, it offers what a chat's row in Threads does.
import { router } from "expo-router";
import { Hash, Pin, Plus } from "lucide-react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { readToggleForChat } from "@/features/chat/readSwipe";
import { useCanCreateTopicChannel, useTopicChannelAccess } from "@/features/chat/useTopicChannelAccess";
import { FACE_FONT } from "@/features/face/FaceMenu";
import { FacePage } from "@/features/face/FacePage";
import { useFaceRoles } from "@/features/face/tokens";
import type { Bot, ChatSummary } from "@/link/types";
import { useBots, useCan, useChats, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { BotAvatar, EmptyState, HoldMenu, IconButton, LinkBanner, Loading, Row, space, T, Tap, useShape, useTheme } from "@/ui";
import { sidebarChannels } from "../../../../desktop/src/shared/botSidebar";
import { channelLook, useChannels } from "./data";

const open = (id: string) => router.push({ pathname: "/projects/[id]", params: { id } });
const create = () => router.push("/topic-channel");

type RowProps = { id: string; title: string; line?: string; when?: string; closeSidebar?: () => void; lead?: Bot; chat?: ChatSummary; canView: boolean; canChat: boolean; canEdit: boolean };

/** What a held row offers. A channel with shared work isn't archived: its page has Remove shared work. */
function rowActions({ chat, canView, canChat, canEdit }: RowProps) {
  const read = chat && readToggleForChat(chat, { canView, canChat });
  return [
    ...(chat && canChat ? [{ id: "pin", title: chat.pinned ? "Unpin" : "Pin", image: chat.pinned ? "pin.slash" : "pin" }] : []),
    ...(read ? [{ id: "unread", title: read.actionLabel, image: read.menuImage }] : []),
    { id: "page", title: "Channel details", image: "info.circle" },
    ...(canEdit ? [{ id: "edit", title: "Edit channel", image: "pencil" }] : []),
    ...(chat?.topicChannel && !chat.projectId && canChat ? [{ id: "archive", title: "Archive", image: "archivebox" }] : []),
  ];
}

export const ChannelRow = memo(function ChannelRow(props: RowProps) {
  const { id, title, line, when, lead, chat, canChat, closeSidebar } = props;
  const { colors } = useTheme();
  const unread = !!chat?.unread;
  const actions = rowActions(props);
  const run = (action: string) => {
    if (!actions.some(item => item.id === action)) return;
    if (action === "page" || action === "edit") closeSidebar?.();
    if (action === "page") open(id);
    else if (action === "edit") router.push({ pathname: "/topic-channel", params: { chatId: chat?.id ?? id } });
    else if (!chat) return;
    else if (action === "pin") void attempt(api.setChatFlags(chat.id, { pinned: !chat.pinned }));
    else if (action === "unread") void attempt(api.setChatFlags(chat.id, { unread: canChat ? !chat.unread : false }));
    else if (action === "archive") void attempt(api.setChatFlags(chat.id, { archived: true }), "Archived");
  };
  return (
    <HoldMenu actions={actions} onPressAction={({ nativeEvent }) => run(nativeEvent.event)}>
    <Tap onPress={() => { closeSidebar?.(); chat ? openChat(chat.id) : open(id); }} feel="select" hitSlop={0} accessibilityRole="button"
      accessibilityLabel={[title, line, unread && "New messages", chat?.pinned && "Pinned", when].filter(Boolean).join(", ")}
      accessibilityHint="Long press for more" accessibilityActions={actions.map((action) => ({ name: action.id, label: action.title }))}
      onAccessibilityAction={({ nativeEvent }) => run(nativeEvent.actionName)}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: closeSidebar ? 48 : 76,
        paddingVertical: closeSidebar ? space.sm : space.md, paddingHorizontal: closeSidebar ? space.md : 0 }}>
      {closeSidebar ? <>
        <Hash size={22} color={colors.muted} />
        <T numberOfLines={1} style={{ flex: 1, marginStart: space.xs }}>{title}</T>
        {chat?.pinned && <Pin size={14} color={colors.muted} />}
        {unread && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent }} />}
      </> : <>
        {lead ? <LeadFace lead={lead} /> : <View style={{ width: 56, alignItems: "center" }}><Hash size={26} color={colors.muted} /></View>}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T variant="title3" numberOfLines={2} style={{ fontFamily: FACE_FONT }}>{title}</T>
          {!!line && <T variant="footnote" color="muted" numberOfLines={2}>{line}</T>}
        </View>
        <View style={{ alignItems: "flex-end", gap: space.xs }}>
          {!!when && <T variant="footnote" color="muted">{when}</T>}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            {chat?.pinned && <Pin size={15} color={colors.muted} />}
            {unread && <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accent }} />}
          </View>
        </View>
      </>}
    </Tap>
    </HoldMenu>
  );
});

/** The Lead on a disc of its own color, so a channel is known by it in the list. */
function LeadFace({ lead }: { lead: Bot }) {
  const { colors } = channelLook([lead], lead.id);
  const roles = useFaceRoles(colors!);
  return (
    <View style={{ width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center", backgroundColor: roles.selection }}>
      <BotAvatar bot={lead} size={44} still />
    </View>
  );
}

export default function ChannelsPage() {
  const channels = useChannels();
  const chats = useChats();
  const bots = useBots();
  const ready = useReady();
  const canCreate = useCanCreateTopicChannel();
  const canView = useCan("agents", "view");
  const canChat = useCan("agents", "chat");
  const access = useTopicChannelAccess();
  const shape = useShape();
  const columns = shape.wide ? 2 : 1;
  const gap = shape.pose === "book" && shape.fold ? shape.fold.width + space.lg : space.xl;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const archived = useMemo(() => chats.filter((chat) => chat.archived && chat.topicChannel && !chat.projectId).sort((a, b) => b.time - a.time), [chats]);
  const rows = useMemo(() => {
    return sidebarChannels(channels, chats).map(({ channel, chat }): RowProps => {
      const lead = bots.find((bot) => bot.id === channel.leadId);
      const others = channel.botIds.length - 1;
      return {
        id: channel.id, title: channel.title, lead,
        line: [lead && lead.name + (others > 0 ? " and " + others + " more" : ""), channel.purpose.trim().split("\n")[0]].filter(Boolean).join(" · "),
        when: ago(channel.time), chat, canView, canChat, canEdit: access.canEdit(chat),
      };
    });
  }, [channels, chats, bots, canView, canChat, access]);
  const row = useCallback(({ item }: { item: RowProps }) => <View style={{ flex: 1 / columns, minWidth: 0 }}><ChannelRow {...item} /></View>, [columns]);
  return (
    <FacePage title="Channels" back={false} scroll={false}
      actions={canCreate && <IconButton icon={Plus} label="New channel" variant="primary" size={48} onPress={create} />}>
      <FlatList
        key={columns} data={rows} renderItem={row} keyExtractor={(item) => item.id} numColumns={columns}
        columnWrapperStyle={columns > 1 ? { gap } : undefined}
        contentContainerStyle={{ paddingLeft: space.xl + shape.left, paddingRight: space.xl + shape.right, paddingBottom: shape.viewport.insets.bottom + space.xxl }}
        contentInsetAdjustmentBehavior="never"
        ListHeaderComponent={<LinkBanner />}
        ListFooterComponent={ready && archived.length ? (
          <View style={{ paddingTop: space.lg }}>
            <Row title={"Archived (" + archived.length + ")"} value={archivedOpen ? "Hide" : "Show"} onPress={() => setArchivedOpen(!archivedOpen)} />
            {archivedOpen && archived.map((chat) => <Row key={chat.id} title={chat.title || "Channel"} subtitle={chat.topicChannel?.purpose || undefined} chevron onPress={() => open(chat.id)} />)}
          </View>
        ) : undefined}
        ListEmptyComponent={ready
          ? <EmptyState icon={Hash} title="No channels yet" text="A channel keeps one topic and its bots together." action={canCreate ? "New channel" : undefined} onAction={create} />
          : <Loading />}
      />
    </FacePage>
  );
}
