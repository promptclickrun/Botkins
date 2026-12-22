// Channels: every one of them, latest first, each with its Lead's face. A project is a channel, so each project is
// here too, once (desktop/src/shared/channel.ts). A row opens the channel's page.
import { router } from "expo-router";
import { Hash, Plus } from "lucide-react-native";
import { memo, useCallback, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { useCanCreateTopicChannel } from "@/features/chat/useTopicChannelAccess";
import { FACE_FONT } from "@/features/face/FaceMenu";
import { FacePage } from "@/features/face/FacePage";
import { useFaceRoles } from "@/features/face/tokens";
import type { Bot } from "@/link/types";
import { useBots, useChats, useReady } from "@/state/hooks";
import { ago } from "@/state/time";
import { BotAvatar, EmptyState, IconButton, LinkBanner, Loading, Row, space, T, Tap, useShape, useTheme } from "@/ui";
import { channelLook, useChannels } from "./data";

const open = (id: string) => router.push({ pathname: "/projects/[id]", params: { id } });
const create = () => router.push("/topic-channel");

type RowProps = { id: string; title: string; line: string; when: string; lead?: Bot; unread: boolean };

const ChannelRow = memo(function ChannelRow({ id, title, line, when, lead, unread }: RowProps) {
  const { colors } = useTheme();
  return (
    <Tap onPress={() => open(id)} feel="select" hitSlop={0} accessibilityRole="button"
      accessibilityLabel={[title, line, unread && "New messages", when].filter(Boolean).join(", ")}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 76, paddingVertical: space.md }}>
      {lead ? <LeadFace lead={lead} /> : <View style={{ width: 56, alignItems: "center" }}><Hash size={26} color={colors.muted} /></View>}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T variant="title3" numberOfLines={2} style={{ fontFamily: FACE_FONT }}>{title}</T>
        {!!line && <T variant="footnote" color="muted" numberOfLines={2}>{line}</T>}
      </View>
      <View style={{ alignItems: "flex-end", gap: space.xs }}>
        {!!when && <T variant="footnote" color="muted">{when}</T>}
        {unread && <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accent }} />}
      </View>
    </Tap>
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
  const shape = useShape();
  const columns = shape.wide ? 2 : 1;
  const gap = shape.pose === "book" && shape.fold ? shape.fold.width + space.lg : space.xl;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const archived = useMemo(() => chats.filter((chat) => chat.archived && chat.topicChannel && !chat.projectId).sort((a, b) => b.time - a.time), [chats]);
  const rows = useMemo(() => {
    const unread = new Set(chats.filter((chat) => chat.unread).map((chat) => chat.id));
    return channels.map((channel): RowProps => {
      const lead = bots.find((bot) => bot.id === channel.leadId);
      const others = channel.botIds.length - 1;
      return {
        id: channel.id, title: channel.title, lead,
        line: [lead && lead.name + (others > 0 ? " and " + others + " more" : ""), channel.purpose.trim().split("\n")[0]].filter(Boolean).join(" · "),
        when: ago(channel.time), unread: !!channel.chatId && unread.has(channel.chatId),
      };
    });
  }, [channels, chats, bots]);
  const row = useCallback(({ item }: { item: RowProps }) => <View style={{ flex: 1 / columns, minWidth: 0 }}><ChannelRow {...item} /></View>, [columns]);
  return (
    <FacePage title="Channels" scroll={false}
      actions={canCreate && <IconButton icon={Plus} label="New channel" variant="primary" size={48} onPress={create} />}>
      <FlatList
        key={columns} data={rows} renderItem={row} keyExtractor={(item) => item.id} numColumns={columns}
        columnWrapperStyle={columns > 1 ? { gap } : undefined}
        contentContainerStyle={{ paddingLeft: space.xl + shape.left, paddingRight: space.xl + shape.right, paddingBottom: shape.viewport.insets.bottom + space.xxl }}
        contentInsetAdjustmentBehavior="never"
        ListHeaderComponent={<LinkBanner />}
        ListFooterComponent={ready && archived.length ? (
          <View style={{ paddingTop: space.lg }}>
            <Row title={"Archived (" + archived.length + ")"} accessibilityLabel={"Archived, " + archived.length + (archivedOpen ? ", open" : ", closed")} onPress={() => setArchivedOpen(!archivedOpen)} />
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
