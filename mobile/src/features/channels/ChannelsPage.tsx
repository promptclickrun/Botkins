// Channels: every one of them, latest first, each with its agents stacked. A project is a channel, so each project is
// here too, once (desktop/src/shared/channel.ts). A row opens the conversation, or the channel's page while there is none
// yet. Held, it offers what a chat's row in Threads does.
import { router } from "expo-router";
import { Hash, Pin, Plus, Search, X } from "lucide-react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { plainPreview } from "@/features/chat/preview";
import { readToggleForChat } from "@/features/chat/readSwipe";
import { useTopicChannelAccess } from "@/features/chat/useTopicChannelAccess";
import { FACE_FONT } from "@/features/face/FaceMenu";
import { FacePage } from "@/features/face/FacePage";
import { FACE_TOUCH, useFaceRoles } from "@/features/face/tokens";
import { useCreateMenu } from "@/features/home/CreateMenu";
import { ROW_AVATAR, RosterLine, RosterPin, RosterPins, pinSize, rosterTime } from "@/features/home/RosterLayout";
import type { Bot, ChatSummary } from "@/link/types";
import { useBots, useCan, useChats, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { BotAvatar, EmptyState, Field, HoldMenu, IconButton, LinkBanner, Loading, Row, space, T, Tap, useShape, useTheme } from "@/ui";
import { useTablet } from "@/ui/useShape";
import { sidebarChannels } from "../../../../desktop/src/shared/botSidebar";
import { channelFaces, faceSlot } from "./channelFaces";
import { channelLook, useChannels } from "./data";

const open = (id: string) => router.push({ pathname: "/projects/[id]", params: { id } });
const create = () => router.push("/topic-channel");

type RowProps = {
  id: string; title: string; line?: string; closeSidebar?: () => void; members: Bot[]; chat?: ChatSummary;
  canView: boolean; canChat: boolean; canEdit: boolean;
  phone?: boolean; pinWidth?: number; time?: number;
};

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
  const { id, title, line, members, chat, canChat, closeSidebar, phone, pinWidth, time } = props;
  const { colors } = useTheme();
  const unread = !!chat?.unread;
  const when = phone ? rosterTime(time) : ago(time);
  const preview = phone && !pinWidth && !chat?.archived && chat?.last?.text ? plainPreview(chat.last.text) : undefined;
  const lead = members[0];
  const size = pinWidth ? pinSize(pinWidth) : closeSidebar ? 30 : phone ? ROW_AVATAR : 56;
  const avatar = lead ? <ChannelFaces members={members} box={size} /> :
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Hash size={size * 0.6} color={colors.muted} />
    </View>;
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
      accessibilityLabel={[title, preview || line, unread && "New messages", chat?.pinned && "Pinned", when].filter(Boolean).join(", ")}
      accessibilityHint="Long press for more" accessibilityActions={actions.map((action) => ({ name: action.id, label: action.title }))}
      onAccessibilityAction={({ nativeEvent }) => run(nativeEvent.actionName)}
      style={phone ? { width: pinWidth } : { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: closeSidebar ? 48 : 76,
        paddingVertical: closeSidebar ? space.sm : space.md, paddingHorizontal: closeSidebar ? space.md : 0 }}>
      {pinWidth ? <RosterPin title={title} width={pinWidth} avatar={avatar} unread={unread} />
        : phone ? <RosterLine title={title} avatar={avatar} preview={preview || line} time={time} unread={unread} />
        : closeSidebar ? <>
        {avatar}
        <T numberOfLines={1} style={{ flex: 1, marginStart: space.xs }}>{title}</T>
        {chat?.pinned && <Pin size={14} color={colors.muted} />}
        {unread && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent }} />}
      </> : <>
        {members.length === 1 ? <LeadFace lead={lead} /> : avatar}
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

function ChannelFaces({ members, box }: { members: Bot[]; box: number }) {
  if (members.length === 1) return <BotAvatar bot={members[0]} size={box} still />;
  return (
    <View style={{ width: box, height: box }} pointerEvents="none">
      {members.map((bot, index) => {
        const { size, start, top } = faceSlot(members.length, index, box);
        return <View key={bot.id} style={{ position: "absolute", start, top, zIndex: members.length - index }}>
          <BotAvatar bot={bot} size={size} still />
        </View>;
      })}
    </View>
  );
}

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
  const creation = useCreateMenu();
  const canCreate = creation?.canCreateChannel;
  const canView = useCan("agents", "view");
  const canChat = useCan("agents", "chat");
  const access = useTopicChannelAccess();
  const shape = useShape();
  const phone = !useTablet();
  const [query, setQuery] = useState<string | null>(null);
  const searchOpen = phone && query !== null;
  const needle = searchOpen ? query.trim().toLocaleLowerCase() : "";
  const columns = !phone && shape.wide ? 2 : 1;
  const gap = shape.pose === "book" && shape.fold ? shape.fold.width + space.lg : space.xl;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const archived = useMemo(() => chats.filter((chat) => chat.archived && chat.topicChannel && !chat.projectId).sort((a, b) => b.time - a.time), [chats]);
  const byId = useMemo(() => new Map(bots.map(bot => [bot.id, bot])), [bots]);
  const rows = useMemo(() => {
    return sidebarChannels(channels, chats).map(({ channel, chat }): RowProps => {
      const members = channelFaces(channel, byId);
      const lead = members[0];
      const others = members.length - 1;
      const time = phone && chat?.last?.time ? chat.last.time : channel.time;
      return {
        id: channel.id, title: channel.title, members, phone, time,
        line: [lead && lead.name + (others > 0 ? " and " + others + " more" : ""), channel.purpose.trim().split("\n")[0]].filter(Boolean).join(" · "),
        chat, canView, canChat, canEdit: access.canEdit(chat),
      };
    });
  }, [channels, chats, byId, canView, canChat, access, phone]);
  // Search puts every match in one list, including matches off the end of the pin strip.
  const { pins, list } = useMemo(() => {
    if (needle) return { pins: [], list: rows.filter(item => [item.title, item.line].some(text => text?.toLocaleLowerCase().includes(needle))) };
    if (!phone) return { pins: [], list: rows };
    const first = rows.findIndex(item => !item.chat?.pinned);
    return first < 0 ? { pins: rows, list: [] } : { pins: rows.slice(0, first), list: rows.slice(first) };
  }, [phone, rows, needle]);
  const row = useCallback(({ item }: { item: RowProps }) => <View style={{ flex: 1 / columns, minWidth: 0 }}><ChannelRow {...item} /></View>, [columns]);
  const search = {
    key: "search", label: searchOpen ? "Close search" : "Search channels", symbol: searchOpen ? "xmark" : "magnifyingglass",
    run: () => setQuery(searchOpen ? null : ""),
  };
  return (
    <FacePage title="Channels" back={false} scroll={false} fitTitle={phone} glassMenu={phone}
      toolbar={phone ? [...(creation ? [creation.action] : []), search] : undefined}
      actions={<>
        {phone && <IconButton icon={searchOpen ? X : Search} label={search.label} variant="glass" size={FACE_TOUCH} onPress={search.run} />}
        {phone ? creation?.button : canCreate && <IconButton icon={Plus} label="New channel" variant="primary" size={48} onPress={create} />}
      </>}>
      {searchOpen && <Field autoFocus value={query} onChangeText={setQuery} placeholder="Search channels" autoCapitalize="none"
        autoCorrect={false} returnKeyType="search" clearButtonMode="while-editing"
        containerStyle={{ paddingLeft: space.xl + shape.left, paddingRight: space.xl + shape.right, paddingBottom: space.md }} />}
      <FlatList
        key={needle ? "results" : columns} data={list} renderItem={row} keyExtractor={(item) => item.id} numColumns={columns}
        columnWrapperStyle={columns > 1 ? { gap } : undefined}
        contentContainerStyle={{ paddingLeft: space.xl + shape.left, paddingRight: space.xl + shape.right, paddingBottom: shape.viewport.insets.bottom + space.xxl }}
        contentInsetAdjustmentBehavior="never" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets
        ListHeaderComponent={<>
          <LinkBanner />
          {pins.length > 0 && <RosterPins items={pins} keyOf={item => item.id}
            render={(item, width) => <ChannelRow {...item} pinWidth={width} />} />}
        </>}
        ListFooterComponent={ready && !needle && archived.length ? (
          <View style={{ paddingTop: space.lg }}>
            <Row title={"Archived (" + archived.length + ")"} value={archivedOpen ? "Hide" : "Show"} onPress={() => setArchivedOpen(!archivedOpen)} />
            {archivedOpen && archived.map(chat => {
              const botIds = chat.botIds?.length ? [...new Set(chat.botIds)] : [chat.botId];
              const members = channelFaces({ botIds }, byId);
              return <Row key={chat.id} title={chat.title || "Channel"} subtitle={chat.topicChannel?.purpose || undefined}
                leading={members.length ? <ChannelFaces members={members} box={44} /> : undefined} chevron onPress={() => open(chat.id)} />;
            })}
          </View>
        ) : undefined}
        ListEmptyComponent={pins.length ? undefined : !ready ? <Loading /> : needle
          ? <EmptyState icon={Search} title="No channels match" action="Clear search" onAction={() => setQuery("")} />
          : <EmptyState icon={Hash} title="No channels yet" text="A channel keeps one topic and its bots together." action={canCreate ? "New channel" : undefined} onAction={create} />}
      />
    </FacePage>
  );
}
