// Shared by the phone's Bots and Channels lists. The caller owns the tap and
// native long-press menu, so pinning never changes the actions on an item.
import { MessageCircle, Pin } from "lucide-react-native";
import { type ReactElement, type ReactNode, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { isUnreadChat } from "@/features/chat/unread";
import type { ChatSummary } from "@/link/types";
import { FACE_TOUCH } from "@/features/face/tokens";
import { ago, clockTime, dayBucket } from "@/state/time";
import { Dot, space, T, tint, useShape, useTheme } from "@/ui";

export const ROW_AVATAR = 54;
// The artwork has its own transparent margins. Give it most of the slot,
// leaving a small gutter even on narrow screens with a fourth pin peeking in.
export const pinSize = (width: number) => Math.min(104, Math.floor(width) - 4);

export function RosterPins<Item>({ items, keyOf, render }: {
  items: readonly Item[];
  keyOf: (item: Item) => string;
  render: (item: Item, width: number) => ReactElement;
}) {
  const { viewport, left, right, margins } = useShape();
  const available = viewport.width - left - right - (margins.marginRight ?? 0) - 2 * space.xl;
  // Use the safe column before its first layout, including the first frame after a resize.
  const [measured, setMeasured] = useState<{ available: number; width: number }>();
  const room = measured?.available === available ? measured.width : available;
  if (!items.length) return null;
  // Leave a glimpse of the next pin when there's another one offscreen.
  const slots = Math.max(3, Math.floor(room / 108));
  const minimum = Math.max(FACE_TOUCH, Math.min(88, room / slots));
  const width = Math.max(minimum, room / (slots + (items.length > slots ? 0.25 : 0)));
  return (
    <View onLayout={event => setMeasured({ available, width: event.nativeEvent.layout.width })} style={{ paddingTop: space.sm, paddingBottom: space.xs }}>
      <FlatList horizontal showsHorizontalScrollIndicator={false} data={items} keyExtractor={keyOf}
        contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }} extraData={width}
        renderItem={({ item }) => render(item, width)} />
    </View>
  );
}

export function RosterPin({ width, title, avatar, unread }: {
  width: number; title?: string; avatar: ReactNode; unread?: boolean;
}) {
  return (
    <View style={{ width, alignItems: "center" }}>
      <View>
        {avatar}
        {unread && <View style={{ position: "absolute", top: 3, end: 3 }}><Dot /></View>}
      </View>
      {!!title && <View style={{ minHeight: FACE_TOUCH, paddingTop: space.sm, paddingHorizontal: space.xs, maxWidth: "100%" }}>
        <T variant="footnote" color="ink2" fit minimumFontScale={0.8} center>{title}</T>
      </View>}
    </View>
  );
}

export function rosterTime(time?: number) {
  if (!time) return "";
  return dayBucket(time) === "Today" ? clockTime(time) : ago(time);
}

export function RosterLine({ title, avatar, preview, time, unread }: {
  title: string; avatar: ReactNode; preview?: string; time?: number; unread?: boolean;
}) {
  return (
    <View style={{ minHeight: 82, paddingVertical: space.md, flexDirection: "row", alignItems: "center", gap: space.md }}>
      <View style={{ width: ROW_AVATAR, alignItems: "center" }}>{avatar}</View>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <T variant="headline" numberOfLines={1} style={{ flex: 1 }}>{title}</T>
          {unread && <Dot size={8} />}
          {!!time && <T variant="footnote" color="muted" numberOfLines={1} style={{ maxWidth: "45%" }}>{rosterTime(time)}</T>}
        </View>
        {!!preview && <T variant="subhead" color="muted" numberOfLines={1}>{preview}</T>}
      </View>
    </View>
  );
}

// The thread title lines up with the bot's name. Its smaller icon sits inside the
// avatar column, leaving the rest of the row for the title and activity time.
export function RosterThread({ chat, first }: { chat: ChatSummary; first: boolean }) {
  const { colors } = useTheme();
  const Icon = chat.pinned ? Pin : MessageCircle;
  const unread = isUnreadChat(chat);
  return (
    <View style={{ minHeight: FACE_TOUCH, paddingStart: ROW_AVATAR - 16, flexDirection: "row", alignItems: "center", gap: space.md }}>
      <Icon size={16} strokeWidth={1.65} color={colors.muted} />
      <View style={{ flex: 1, minHeight: FACE_TOUCH, flexDirection: "row", alignItems: "center", gap: space.sm,
        paddingVertical: space.sm, borderTopWidth: first ? 0 : StyleSheet.hairlineWidth, borderTopColor: tint(colors.ink, 0.1) }}>
        <T variant="subhead" weight={unread ? "600" : "400"} color="ink2" numberOfLines={1} style={{ flex: 1 }}>{chat.title || "Thread"}</T>
        {unread && <Dot size={7} />}
        <T variant="footnote" color="muted" numberOfLines={1} style={{ maxWidth: "40%" }}>{rosterTime(chat.time)}</T>
      </View>
    </View>
  );
}
