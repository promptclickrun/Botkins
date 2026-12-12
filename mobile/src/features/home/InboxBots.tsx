import { router } from "expo-router";
import { LayoutGrid } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import Animated from "react-native-reanimated";
import { openBotChat } from "@/features/chat/open";
import { SortArea, SortCell, SortHandle, type SortItem, useSorter } from "@/features/spaces/sortable";
import { useSortScroll } from "@/features/spaces/useSortScroll";
import type { Bot } from "@/link/types";
import { setPrefs, usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import { BotAvatar, Dot, radius, space, T, Tap, useTheme } from "@/ui";
import type { AccessFor } from "./briefActivity";
import { carouselOrder, homeBots, movedOrder, rememberCarousel } from "./homeBot";

type Props = { bots: Bot[]; access: AccessFor; statusOf: (id: string) => "Needs you" | "Working" | undefined };

export function InboxBots({ bots, access, statusOf }: Props) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const host = useApp(state => state.pairing?.serverId);
  const unified = useApp(state => state.unified);
  // The primary computer's ids lose their prefix. Keep the computer and person in the
  // saved key even when the primary or the computer selected in Settings changes.
  const scope = unified ? "unified" : JSON.stringify([host, access(bots[0].id)?.personId]);
  const saved = usePrefs(prefs => prefs.inboxOrders[scope]);
  const candidates = homeBots(bots).filter((bot, index) => index < 4 || bot.pinned);
  const entries = candidates.map(bot => ({
    bot, id: JSON.stringify([bot.hostId ?? host, access(bot.id)?.personId, unscopeId(bot.id)]),
  }));
  const roster = carouselOrder(entries, saved, false);
  const cell = Math.min(96, Math.max(60, width / (Math.min(4, roster.length) + 1)));
  const move = (key: string, to: number) => {
    const next = movedOrder(roster.map(entry => entry.id), key, to);
    if (!next) return;
    const orders = usePrefs.getState().inboxOrders;
    setPrefs({ inboxOrders: { ...orders, [scope]: rememberCarousel(orders[scope] ?? [], next) } });
  };
  const { scroll, scrollProps, onDragging } = useSortScroll(true);
  const { sorter, items } = useSorter({
    across: true, scroll, onDragging,
    build: () => [
      { key: "start", kind: "head", zone: "bots" } as SortItem,
      ...roster.map(({ id }): SortItem => ({ key: id, kind: "row", zone: "bots" })),
    ],
    onDrop: (key, _, to) => move(key, to),
  });
  return (
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ flexDirection: "row", marginHorizontal: -space.xs }}>
      <SortArea sorter={sorter}>
        <Animated.ScrollView {...scrollProps} horizontal showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ paddingVertical: space.sm }}>
          <SortCell item={items[0]} look="chip" />
          {roster.map(({ bot, id }, index) => {
            const viewer = access(bot.id);
            const status = statusOf(bot.id);
            return (
              <SortCell key={id} item={items[index + 1]} look="chip" style={{ width: cell }}>
                <SortHandle itemKey={id} disabled={roster.length < 2}>
                  <Tap
                    onPress={() => viewer?.chat ? void openBotChat(bot.id, undefined, viewer) : router.push({ pathname: "/bot/[id]", params: { id: bot.id } })}
                    accessibilityLabel={[bot.name, bot.hostName, status].filter(Boolean).join(", ")}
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
                    style={{ alignItems: "center", gap: space.xs }}
                  >
                    <View>
                      <BotAvatar bot={bot} size={56} still badge={false} />
                      {!!status && (
                        <View style={{ position: "absolute", bottom: 1, right: 0, padding: 2, borderRadius: radius.pill, backgroundColor: colors.canvas }}>
                          <Dot tone={status === "Needs you" ? "warning" : "success"} size={11} />
                        </View>
                      )}
                    </View>
                    <T variant="footnote" weight="600" numberOfLines={1} style={{ maxWidth: "96%" }}>{bot.name}</T>
                  </Tap>
                </SortHandle>
              </SortCell>
            );
          })}
        </Animated.ScrollView>
      </SortArea>
      <Tap accessibilityLabel="All bots" onPress={() => router.push({ pathname: "/place/[id]", params: { id: "home" } })}
        hitSlop={0} style={{ width: cell, alignItems: "center", gap: space.xs, paddingVertical: space.sm }}>
        <View style={{ width: 56, height: 56, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: colors.sunken }}>
          <LayoutGrid size={22} color={colors.ink2} />
        </View>
        <T variant="footnote" color="ink2" weight="600" center>All bots</T>
      </Tap>
    </View>
  );
}
