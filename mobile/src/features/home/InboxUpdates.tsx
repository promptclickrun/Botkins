import { router } from "expo-router";
import { ChevronRight, CircleCheck, X } from "lucide-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { I18nManager, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { openChat } from "@/features/chat/navigate";
import { openTask } from "@/features/work/Work";
import type { Bot } from "@/link/types";
import { INBOX_CLEAR_LIMIT, setPrefs, usePrefs } from "@/state/prefs";
import { ago } from "@/state/time";
import { BotAvatar, Button, IconButton, IconTile, radius, space, T, Tap, useTheme } from "@/ui";
import { edgeSafeHitSlop, shouldCommitEdgeSwipe, trailingDirection } from "@/ui/edgeSwipe";
import type { InboxUpdate } from "./inbox";

function open(row: InboxUpdate) {
  if (row.kind === "task") openTask(row.id);
  else if (row.kind === "chat") openChat(row.id, { sheet: "1" });
  else router.push({ pathname: "/inbox-update", params: { id: row.id } });
}

function UpdateRow({ row, bot, art, clear }: { row: InboxUpdate; bot?: Bot; art?: ReactNode; clear: () => void }) {
  const { colors } = useTheme();
  const offset = useSharedValue(0);
  const direction = trailingDirection(I18nManager.isRTL);
  const pan = usePanGesture({
    hitSlop: edgeSafeHitSlop(), activeOffsetX: direction * 12, failOffsetY: [-10, 10], failOffsetX: direction * -10,
    onUpdate: event => {
      "worklet";
      offset.value = direction * Math.max(0, Math.min(event.translationX * direction, 100));
    },
    onDeactivate: event => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, direction)) scheduleOnRN(clear);
    },
    onFinalize: () => {
      "worklet";
      offset.value = withTiming(0, { duration: 160 });
    },
  });
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  const reveal = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.abs(offset.value) / 64) }));
  const caption = [bot?.name, row.hostName, ago(row.time)].filter(Boolean).join(" · ");
  return (
    <View style={{ overflow: "hidden" }}>
      <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={[{ position: "absolute", end: 0, top: 0, bottom: 0, justifyContent: "center", paddingHorizontal: space.sm }, reveal]}>
        <T variant="footnote" color="ink2">Clear</T>
      </Animated.View>
      <GestureDetector gesture={pan}>
        <Animated.View style={[{ paddingVertical: space.sm }, slide]}>
          <Tap hitSlop={0} onPress={() => open(row)} accessibilityLabel={[row.title, caption, row.detail].filter(Boolean).join(", ")}
            accessibilityActions={[{ name: "dismiss", label: "Clear update" }]}
            onAccessibilityAction={event => { if (event.nativeEvent.actionName === "dismiss") clear(); }}>
            {art}
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingEnd: 44, marginTop: art ? space.md : 0, minHeight: 48 }}>
              {!art && (bot ? <BotAvatar bot={bot} still size={40} /> : <IconTile icon={CircleCheck} size={40} />)}
              <View style={{ flex: 1, gap: 2 }}>
                <T variant={art ? "title3" : "headline"} numberOfLines={2}>{row.title}</T>
                {!!row.detail && <T variant="subhead" color="ink2" numberOfLines={2}>{row.detail}</T>}
                <T variant="footnote" color="muted" numberOfLines={1}>{caption}</T>
              </View>
            </View>
          </Tap>
          <IconButton icon={X} size={44} color={colors.muted} label={"Clear update: " + row.title} onPress={clear}
            style={{ position: "absolute", end: 0, bottom: space.sm }} />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

type Props = { rows: InboxUpdate[]; bots: Map<string, Bot>; renderUpdateArt?: (row: InboxUpdate) => ReactNode };

export function InboxUpdates({ rows, bots, renderUpdateArt }: Props) {
  const { colors } = useTheme();
  const cleared = usePrefs(state => state.inboxCleared);
  const [undo, setUndo] = useState<string>();
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(undefined), 10000);
    return () => clearTimeout(timer);
  }, [undo]);
  const clear = (key: string) => {
    const saved = usePrefs.getState().inboxCleared;
    if (saved.includes(key)) return;
    setPrefs({ inboxCleared: [...saved, key].slice(-INBOX_CLEAR_LIMIT) });
    setUndo(key);
  };
  const restore = () => {
    setPrefs({ inboxCleared: usePrefs.getState().inboxCleared.filter(key => key !== undo) });
    setUndo(undefined);
  };
  // Keep Undo at the point of the swipe, even deep in the expanded list. It follows
  // the same viewer/event check as the row and disappears if the event goes away.
  const hidden = new Set(cleared);
  const visible = rows.filter(row => !hidden.has(row.key) || row.key === undo);
  if (!visible.length) return null;
  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}>
        <T variant="title2" accessibilityRole="header" style={{ flex: 1 }}>While you were away</T>
        {visible.length > 3 && (
          <Tap onPress={() => setAll(!all)} accessibilityLabel={all ? "Show fewer updates" : "See all updates"}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 44 }}>
            <T variant="footnote" color="ink2">{all ? "Show less" : "See all"}</T>
            <ChevronRight size={15} color={colors.muted} />
          </Tap>
        )}
      </View>
      {(all ? visible : visible.slice(0, 3)).map((row, index) => (
        <View key={row.key} style={{ borderTopWidth: index ? StyleSheet.hairlineWidth : 0, borderTopColor: colors.line }}>
          {hidden.has(row.key) ? (
            <View style={{ flexDirection: "row", alignItems: "center", padding: space.md, backgroundColor: colors.sunken, borderRadius: radius.md }}>
              <T variant="subhead" accessibilityLiveRegion="polite" style={{ flex: 1 }}>Update cleared</T>
              <Button title="Undo" variant="ghost" onPress={restore} />
            </View>
          ) : <UpdateRow row={row} bot={row.botId ? bots.get(row.botId) : undefined} art={index === 0 && renderUpdateArt?.(row)} clear={() => clear(row.key)} />}
        </View>
      ))}
    </View>
  );
}
