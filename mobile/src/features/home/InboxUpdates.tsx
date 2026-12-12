import { router, useIsFocused } from "expo-router";
import { CircleCheck, X } from "lucide-react-native";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { I18nManager, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { openChat } from "@/features/chat/navigate";
import { RequestPanel } from "@/features/chat/RequestPanel";
import type { Need } from "@/features/work/Work";
import type { Bot, BotTask, ChatSummary } from "@/link/types";
import { INBOX_CLEAR_LIMIT, setPrefs, usePrefs } from "@/state/prefs";
import { isNodeJobRequest } from "@/state/pushRouting";
import { useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { ago } from "@/state/time";
import { shownText } from "@/ui/shownText";
import { BotAvatar, Button, Dot, Group, IconButton, IconTile, radius, Row, space, T, Tap, useFrozenWhenHidden, useTheme } from "@/ui";
import { edgeSafeHitSlop, shouldCommitEdgeSwipe, trailingDirection } from "@/ui/edgeSwipe";
import { reviewGroup, reviewGroups, reviewStep } from "../../../../desktop/src/shared/inboxDecisions";
import { inboxDay } from "../../../../desktop/src/shared/inboxUpdates";
import type { AccessFor } from "./briefActivity";
import { type InboxUpdate, inboxUpdates } from "./inbox";

function QueueHeading({ title, action, onPress }: { title: string; action: string; onPress: () => void }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minHeight: 44 }}>
    <T variant="title2" accessibilityRole="header" style={{ flexGrow: 1 }}>{title}</T>
    <Tap onPress={onPress} accessibilityLabel={action} style={{ minHeight: 44, justifyContent: "center" }}>
      <T variant="subhead" weight="600">{action}</T>
    </Tap>
  </View>;
}

export function NeedsYou({ needs }: { needs: Need[] }) {
  const [pass, setPass] = useState<{ keys: string[]; skipped: string[] }>();
  const step = pass && reviewStep(pass.keys, needs, pass.skipped);
  const { height } = useWindowDimensions();
  const { colors } = useTheme();
  const complete = !!pass && !step;
  useEffect(() => { if (complete) setPass(undefined); }, [complete]);
  if (!needs.length) return null;
  if (pass && step) {
    const need = step.item;
    const request = "request" in need.item ? need.item.request : undefined;
    const inline = request && request.kind !== "secure" && !isNodeJobRequest(request);
    const action = need.workflow ? "Review workflow" : request?.kind === "secure" ? "Open secure input" : need.chatId ? "Review request" : "Review task";
    return <View style={{ gap: space.sm }}>
      <QueueHeading title={`Review ${step.position} of ${step.total}`} action="Done" onPress={() => setPass(undefined)} />
      <View key={need.key} style={{ gap: space.md, backgroundColor: colors.surface, padding: space.md, borderRadius: radius.lg }}>
        <T variant="footnote" color="muted" accessibilityLiveRegion="polite">{need.caption}</T>
        {inline ? <RequestPanel request={request} bot={need.bot} maxHeight={Math.max(240, height * 0.6)} /> : <>
          <T variant="headline">{request?.kind === "permission" ? shownText(need.title) : need.title}</T>
          <Button title={action} onPress={need.onPress} />
        </>}
        <Button title="Skip for now" variant="ghost" onPress={() => setPass({ ...pass, skipped: [...pass.skipped, need.key] })} />
      </View>
    </View>;
  }
  const start = (items: Need[]) => setPass({ keys: items.map(item => item.key), skipped: [] });
  return <View>
    <QueueHeading title="Needs you" action={`Review ${needs.length}`} onPress={() => start(needs)} />
    <Group>{reviewGroups.map(group => {
      const items = needs.filter(need => reviewGroup(need.item) === group);
      return items.length ? <Row key={group} title={group} leading={<Dot tone="warning" />} chevron
        value={String(items.length)} onPress={() => start(items)} /> : null;
    })}</Group>
  </View>;
}

function open(row: InboxUpdate) {
  if (row.kind === "task") router.push({ pathname: "/task/[id]", params: { id: row.id } });
  else if (row.kind === "card") openChat(row.id, row.at === undefined ? undefined : { at: String(row.at) });
  else if (row.kind === "chat") openChat(row.id, { sheet: "1" });
  else router.push({ pathname: "/inbox-update", params: { id: row.id } });
}

function UpdateRow({ row, bot, art, clear }: { row: InboxUpdate; bot?: Bot; art?: ReactNode; clear: () => void }) {
  const { colors } = useTheme();
  const clearLabel = row.kind === "card" ? "Clear card" : "Clear update";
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
            accessibilityActions={[{ name: "dismiss", label: clearLabel }]}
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
          <IconButton icon={X} size={44} color={colors.muted} label={`${clearLabel}: ${row.title}`} onPress={clear}
            style={{ position: "absolute", end: 0, bottom: space.sm }} />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

type Props = { chats: ChatSummary[]; tasks?: BotTask[]; access: AccessFor; bots: Map<string, Bot>; renderUpdateArt?: (row: InboxUpdate) => ReactNode };

export function InboxUpdates({ chats, tasks, access, bots, renderUpdateArt }: Props) {
  const primary = useApp(state => state.pairing?.serverId ?? state.parts.meta?.serverId ?? "");
  const active = useApp(state => state.parts.live?.active);
  const streams = useApp(state => state.parts.live?.streams);
  const requests = useApp(state => state.parts.live?.requests);
  const board = useApp(state => state.parts.board);
  const parts = useFrozenWhenHidden({ chats, tasks, board, live: { active, streams, requests } });
  const visible = useAppActive(useIsFocused());
  const [day, setDay] = useState(() => inboxDay(Date.now()).start);
  useEffect(() => {
    if (!visible) return;
    const today = inboxDay(Date.now());
    setDay(today.start);
    const timer = setTimeout(() => setDay(inboxDay(Date.now()).start), Math.max(1, today.end - Date.now()));
    return () => clearTimeout(timer);
  }, [day, visible]);
  const rows = useMemo(() => inboxUpdates({ ...parts, day }, access, primary), [parts, day, access, primary]);
  return <OptionalItems key={primary} rows={rows} bots={bots} renderUpdateArt={renderUpdateArt} />;
}

function OptionalItems({ rows, bots, renderUpdateArt }: Pick<Props, "bots" | "renderUpdateArt"> & { rows: InboxUpdate[] }) {
  const { colors } = useTheme();
  const cleared = usePrefs(state => state.inboxCleared);
  const [undo, setUndo] = useState<string[]>([]);
  const [group, setGroup] = useState<"Chat cards" | "While you were away">();
  const hidden = new Set(cleared);
  const visible = rows.filter(row => !hidden.has(row.key));
  const cards = visible.filter(row => row.kind === "card");
  const updates = visible.filter(row => row.kind !== "card");
  const detail = group === "Chat cards" ? cards : updates;
  const restoring = new Set(undo);
  const restorable = rows.filter(row => hidden.has(row.key) && restoring.has(row.key));
  useEffect(() => {
    if (!undo.length) return;
    const timer = setTimeout(() => setUndo([]), 10000);
    return () => clearTimeout(timer);
  }, [undo]);
  useEffect(() => { if (group && !detail.length) setGroup(undefined); }, [group, detail.length]);
  const clear = (items: InboxUpdate[]) => {
    const saved = usePrefs.getState().inboxCleared;
    const previous = new Set(saved);
    const added = items.map(item => item.key).filter(key => !previous.has(key));
    if (!added.length) return;
    // Bound old fingerprints, never evict a currently hidden item during a large clear.
    const current = new Set(rows.map(row => row.key));
    const stale = saved.filter(key => !current.has(key)).slice(-INBOX_CLEAR_LIMIT);
    setPrefs({ inboxCleared: [...stale, ...saved.filter(key => current.has(key)), ...added] });
    setUndo(added);
  };
  const restore = () => {
    const keys = new Set(restorable.map(item => item.key));
    setPrefs({ inboxCleared: usePrefs.getState().inboxCleared.filter(key => !keys.has(key)) });
    setUndo([]);
  };
  if (!visible.length && !restorable.length) return null;
  return (
    <View>
      {visible.length > 0 && (group ? <QueueHeading title={group} action="Back" onPress={() => setGroup(undefined)} /> : <>
        <QueueHeading title="Optional" action={`Clear all ${visible.length}`} onPress={() => clear(visible)} />
        <Group>
          {cards.length > 0 && <Row title="Chat cards" value={String(cards.length)} chevron onPress={() => setGroup("Chat cards")} />}
          {updates.length > 0 && <Row title="While you were away" titleLines={2} value={String(updates.length)} chevron onPress={() => setGroup("While you were away")} />}
        </Group>
      </>)}
      {restorable.length > 0 && <View style={{ flexDirection: "row", alignItems: "center", padding: space.md, backgroundColor: colors.sunken, borderRadius: radius.md }}>
        <T variant="subhead" accessibilityLiveRegion="polite" style={{ flex: 1 }}>{restorable.length === 1 ? "Item cleared" : `${restorable.length} items cleared`}</T>
        <Button title="Undo" variant="ghost" onPress={restore} />
      </View>}
      {group && detail.map((row, index) => (
        <View key={row.key} style={{ borderTopWidth: index ? StyleSheet.hairlineWidth : 0, borderTopColor: colors.line }}>
          <UpdateRow row={row} bot={row.botId ? bots.get(row.botId) : undefined} art={index === 0 && row.kind !== "card" && renderUpdateArt?.(row)} clear={() => clear([row])} />
        </View>
      ))}
    </View>
  );
}
