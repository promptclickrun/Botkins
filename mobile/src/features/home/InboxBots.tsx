import { useIsFocused } from "expo-router";
import { ChevronRight, Pin } from "lucide-react-native";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import Animated, { type SharedValue, useAnimatedStyle, useReducedMotion } from "react-native-reanimated";
import { openAllBots } from "@/features/all/open";
import { openInboxMain } from "@/features/chat/open";
import { SortArea, SortCell, SortHandle, type SortItem, useSorter } from "@/features/spaces/sortable";
import { useSortScroll } from "@/features/spaces/useSortScroll";
import type { Bot, ChatSummary } from "@/link/types";
import { useHostCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, Dot, Group, radius, Row, space, T, Tap, useTheme } from "@/ui";
import type { AccessFor } from "./briefActivity";
import { movedOrder, rememberCarousel } from "./homeBot";
import { inboxPinLayout, inboxRoster, PIN_SIZE } from "./inbox";

type Props = { bots: Bot[]; chats: ChatSummary[]; primary: string; access: AccessFor; statusOf: (id: string) => "Needs you" | "Working" | undefined };

type Strip = { offset: SharedValue<number>; cell: number };

function PinFace({ offset, cell, index, middle, active, children }: Strip & { index: number; middle: number; active: boolean; children: ReactNode }) {
  const reduced = useReducedMotion();
  const style = useAnimatedStyle(() => {
    const distance = active ? Math.abs(index - offset.value / cell - middle) : 0;
    return {
      transform: [{ scale: reduced ? 1 : 1 - 0.1 * Math.min(1, distance) }],
      opacity: 1 - 0.52 * Math.min(1, Math.max(0, distance - middle)),
    };
  });
  return <Animated.View style={style}>{children}</Animated.View>;
}

function PinPosition({ offset, cell, steps }: Strip & { steps: number }) {
  const { colors } = useTheme();
  const span = Math.min(steps, 8) * 12;
  const marker = useAnimatedStyle(() => ({
    transform: [{ translateX: span * Math.max(0, Math.min(1, offset.value / (steps * cell))) }],
  }));
  return (
    <View style={{ alignSelf: "center", flexDirection: "row", alignItems: "center", gap: 6, height: 6 }}>
      {steps <= 8 ? Array.from({ length: steps + 1 }, (_, i) => (
        <View key={i} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.ink, opacity: 0.25 }} />
      )) : <View style={{ width: span + 6, height: 3, borderRadius: 2, backgroundColor: colors.ink, opacity: 0.25 }} />}
      <Animated.View style={[{ position: "absolute", left: -3, width: 12, height: 6, borderRadius: 3, backgroundColor: colors.ink }, marker]} />
    </View>
  );
}

function PinRow({ bot, host, viewer }: ReturnType<typeof inboxRoster>["entries"][number]) {
  const personal = useHostCapability("team-people-v1", host);
  const [saving, setSaving] = useState(false);
  const allowed = viewer.personId === "owner" || personal;
  const disabled = !allowed || !viewer.live || saving;
  const toggle = async (pinned: boolean) => {
    if (disabled) return;
    setSaving(true);
    await attempt(api.setBotFlags(bot.id, { pinned }));
    setSaving(false);
  };
  const note = !allowed ? "Update this computer to edit personal pins" : !viewer.live ? "Offline" : undefined;
  return <Row leading={<BotAvatar bot={bot} size={40} still />} title={bot.name}
    subtitle={[bot.hostName, note].filter(Boolean).join(" · ")} subtitleLines={2} disabled={disabled}
    toggled={!!bot.pinned} onToggle={toggle} />;
}

export function InboxBots({ bots, chats, primary, access, statusOf }: Props) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const [editing, setEditing] = useState(false);
  const unified = useApp(state => state.unified);
  // The primary computer's ids lose their prefix. Keep the computer and person in the
  // saved key even when the primary or the computer selected in Settings changes.
  const scope = unified ? "unified" : JSON.stringify([primary, access(bots[0].id)?.personId]);
  const saved = usePrefs(prefs => prefs.inboxOrders[scope]);
  const { entries, roster } = useMemo(() => inboxRoster(bots, chats, access, primary, saved), [bots, chats, access, primary, saved]);
  const single = roster.length === 1;
  const { cell, steps, middle, inset } = inboxPinLayout(width, roster.length);
  const overflow = width > 0 && steps > 0;
  const focused = useIsFocused();
  const opening = useRef<string | null>(null);
  useEffect(() => () => { opening.current = null; }, [focused]);
  const open = async ({ bot, viewer, id, host }: typeof roster[number]) => {
    if (!focused || opening.current) return;
    opening.current = id;
    try {
      await openInboxMain(bot.id, viewer, host, () => opening.current === id);
    } finally {
      if (opening.current === id) opening.current = null;
    }
  };
  const move = (key: string, to: number) => {
    const next = movedOrder(roster.map(entry => entry.id), key, to);
    if (!next) return;
    const orders = usePrefs.getState().inboxOrders;
    setPrefs({ inboxOrders: { ...orders, [scope]: rememberCarousel(orders[scope] ?? [], next) } });
  };
  const { scroll, scrollProps, onDragging } = useSortScroll(true);
  const { sorter, items, dragging } = useSorter({
    across: true, scroll, onDragging,
    build: () => [
      { key: "start", kind: "head", zone: "bots" } as SortItem,
      ...roster.map(({ id }): SortItem => ({ key: id, kind: "row", zone: "bots" })),
    ],
    onDrop: (key, _, to) => move(key, to),
  });
  const { ref, offset } = scroll;
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!overflow || dragging) return;
    // Edge scrolling during a reorder bypasses native momentum and snapping.
    const x = cell * Math.max(0, Math.min(steps, Math.round(offset.value / cell)));
    if (Math.abs(x - offset.value) > 0.5) ref.current?.scrollTo({ x, animated: !reduced });
  }, [cell, steps, overflow, dragging, ref, offset, reduced]);
  // Browsing only needs view access. A bot need not have a Main chat to appear in the list.
  const heading = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.md }}>
      <T variant="title2" accessibilityRole="header" style={{ flexGrow: 1 }}>Your bots</T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, maxWidth: "100%" }}>
        <Tap accessibilityLabel="All bots" feel="select" onPress={openAllBots}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <T variant="subhead" weight="600" color="accentText">All bots</T>
          <ChevronRight size={15} color={colors.accentText} />
        </Tap>
        {roster.length > 0 && <Tap accessibilityLabel={editing ? "Done editing pins" : "Edit pinned bots"} onPress={() => setEditing(!editing)}
          style={{ minWidth: 44, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.xs }}>
          <T variant="subhead" weight="500" color="ink2">{editing ? "Done" : "Edit"}</T>
          {!editing && <Pin size={15} color={colors.ink2} />}
        </Tap>}
      </View>
    </View>
  );
  if (!roster.length) return heading;
  return (
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)}>
      {heading}
      <SortArea sorter={sorter}>
        <Animated.ScrollView {...scrollProps} horizontal showsHorizontalScrollIndicator={false}
          scrollEnabled={overflow && !dragging} snapToInterval={overflow ? cell : undefined} decelerationRate="fast"
          style={{ flexGrow: 0 }} contentContainerStyle={{ paddingVertical: space.sm, paddingHorizontal: single ? 0 : inset, flexGrow: 1 }}>
          <SortCell item={items[0]} look="chip" />
          {roster.map((entry, index) => {
            const { bot, id } = entry;
            const status = statusOf(bot.id);
            return (
              <SortCell key={id} item={items[index + 1]} look="chip" style={single ? { flex: 1 } : { width: cell }}>
                <SortHandle itemKey={id} disabled={single}>
                  <Tap
                    onPress={() => void open(entry)}
                    accessibilityLabel={[bot.name, bot.hostName, "Main chat", status].filter(Boolean).join(", ")}
                    accessibilityHint={roster.length > 1 ? "Hold and drag to change the order" : undefined}
                    accessibilityActions={[
                      ...(index > 0 ? [{ name: "left", label: "Move left" }] : []),
                      ...(index < roster.length - 1 ? [{ name: "right", label: "Move right" }] : []),
                    ]}
                    onAccessibilityAction={({ nativeEvent }) => {
                      if (nativeEvent.actionName === "left") move(id, index - 1);
                      if (nativeEvent.actionName === "right") move(id, index + 1);
                    }}
                    hitSlop={0}
                    style={{ alignItems: "center", flexDirection: single ? "row" : "column", gap: single ? space.md : space.xs }}
                  >
                    <PinFace offset={offset} cell={cell} index={index} middle={middle} active={overflow && !dragging}>
                      <BotAvatar bot={bot} size={single ? 80 : PIN_SIZE} still badge={false} />
                      {!!status && (
                        <View style={{ position: "absolute", bottom: 1, right: 0, padding: 2, borderRadius: radius.pill, backgroundColor: colors.canvas }}>
                          <Dot tone={status === "Needs you" ? "warning" : "success"} size={11} />
                        </View>
                      )}
                    </PinFace>
                    <View style={single ? { flex: 1, gap: 2 } : { maxWidth: "96%", alignItems: "center", gap: 2 }}>
                      <T variant={single ? "title3" : "footnote"} weight="600" numberOfLines={single ? 2 : 1}>{bot.name}</T>
                      {single && !!(bot.role || bot.hostName) && (
                        <T variant="subhead" color="ink2" numberOfLines={2}>
                          {[bot.role, bot.hostName].filter(Boolean).join(" · ")}
                        </T>
                      )}
                    </View>
                    {single && <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <T variant="footnote" color="ink2">Main</T><ChevronRight size={17} color={colors.muted} />
                    </View>}
                  </Tap>
                </SortHandle>
              </SortCell>
            );
          })}
        </Animated.ScrollView>
      </SortArea>
      {overflow && <PinPosition offset={offset} cell={cell} steps={steps} />}
      {editing && (
        <View style={{ gap: space.sm, marginTop: space.sm }}>
          <T variant="footnote" color="ink2">Without pins, you’ll see the primary bot on each connected computer.</T>
          <Group>{entries.map(entry => <PinRow key={entry.id} {...entry} />)}</Group>
        </View>
      )}
    </View>
  );
}
