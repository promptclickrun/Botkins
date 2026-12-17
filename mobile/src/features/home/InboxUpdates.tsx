import { router } from "expo-router";
import { Circle, CircleCheck, X } from "lucide-react-native";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Alert, I18nManager, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { openChat } from "@/features/chat/navigate";
import { RequestPanel } from "@/features/chat/RequestPanel";
import { isSecretField, looksSecret } from "@/features/chat/request/logic";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import type { Need } from "@/features/work/Work";
import type { Bot, BotTask, ChatSummary } from "@/link/types";
import { INBOX_CLEAR_LIMIT, setPrefs, usePrefs } from "@/state/prefs";
import { isNodeJobRequest } from "@/state/pushRouting";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { shownText } from "@/ui/shownText";
import { BotAvatar, Button, DecisionModal, Dot, Group, IconButton, IconTile, InlineCard, radius, Row, space, T, Tap, useFrozenWhenHidden, useTheme } from "@/ui";
import { edgeSafeHitSlop, shouldCommitEdgeSwipe, trailingDirection } from "@/ui/edgeSwipe";
import { reviewGroup, reviewGroups, reviewStep } from "../../../../desktop/src/shared/inboxDecisions";
import { useInboxDay } from "@/state/useInboxDay";
import type { AccessFor } from "./briefActivity";
import { type InboxUpdate, inboxUpdates } from "./inbox";

function QueueHeading({ title, action, onPress, primary, onSelect }: { title: string; action: string; onPress: () => void; primary?: boolean; onSelect?: () => void }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minHeight: 44 }}>
    <T variant="title2" accessibilityRole="header" style={{ flexGrow: 1 }}>{title}</T>
    {onSelect && <Button title="Select" variant="ghost" size="sm" style={{ minHeight: 44 }} onPress={onSelect} />}
    {primary ? <Button title={action} variant="accent" style={{ minHeight: 48 }} onPress={onPress} /> : <Tap onPress={onPress} accessibilityLabel={action} style={{ minHeight: 44, justifyContent: "center" }}>
      <T variant="subhead" weight="600">{action}</T>
    </Tap>}
  </View>;
}

function saveDismissals(day: number, keys: string[], hide: boolean) {
  if (!keys.length || day !== new Date().setHours(0, 0, 0, 0)) return;
  const saved = usePrefs.getState().inboxDismissed;
  const refs = new Set(saved?.day === day ? saved.refs : []);
  for (const key of keys) {
    if (hide) refs.add(key);
    else refs.delete(key);
  }
  setPrefs({ inboxDismissed: { day, refs: [...refs] } });
}

function needTitle(need: Need) {
  if (!("request" in need.item)) return need.title;
  const { request } = need.item;
  if (request.kind === "secure" || (request.kind === "question" && looksSecret(request.title, request.label)) ||
    (request.kind === "form" && Object.entries(request.schema?.properties ?? {}).some(([name, field]) => isSecretField(name, field)))) return "Secure input";
  return shownText(need.title);
}

function SelectNeeds({ needs, close, dismiss }: { needs: Need[]; close: () => void; dismiss: (keys: string[]) => void }) {
  const { colors } = useTheme();
  const [batch, setBatch] = useState(() => needs.map(item => item.key));
  const [selected, setSelected] = useState(() => new Set<string>());
  const current = new Map(needs.map(item => [item.key, item]));
  const rows = batch.flatMap(key => current.get(key) ?? []);
  const keys = rows.filter(item => selected.has(item.key)).map(item => item.key);
  const all = rows.length === keys.length;
  useLayoutEffect(() => {
    if (!rows.length) return close();
    // A reconnected computer cannot put a vanished selection back into this batch.
    if (rows.length < batch.length) {
      setBatch(rows.map(item => item.key));
      setSelected(new Set(keys));
    }
  });
  return <DecisionModal title="Select items to dismiss" closeLabel="Close selection" close={close} actions={
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button title="Cancel" variant="secondary" onPress={close} wrapLabel style={{ flexGrow: 1, minHeight: 48 }} />
      <Button title={`Dismiss ${keys.length}`} disabled={!keys.length} onPress={() => dismiss(keys)} wrapLabel style={{ flexGrow: 1, minHeight: 48 }} />
    </View>}>
    <T variant="subhead" color="ink2">This only hides selected items on this device. Requests stay open.</T>
    <Button title={all ? "Deselect all" : "Select all"} variant="ghost" onPress={() => setSelected(new Set(all ? [] : rows.map(item => item.key)))} />
    <View>{rows.map(need => {
      const checked = selected.has(need.key);
      const Mark = checked ? CircleCheck : Circle;
      const title = needTitle(need);
      const detail = ["action" in need.item && need.bot?.name, need.caption,
        "request" in need.item && need.item.time && ago(need.item.time)].filter(Boolean).join(" · ");
      return <Tap key={need.key} sink={1} hitSlop={0} feel="select" accessibilityRole="checkbox" accessibilityLabel={`${title}, ${detail}`}
        accessibilityState={{ checked }} onPress={() => setSelected(current => {
          const next = new Set(current);
          if (next.has(need.key)) next.delete(need.key); else next.add(need.key);
          return next;
        })} style={{ flexDirection: "row", alignItems: "center", minHeight: 52, gap: space.md, paddingVertical: space.md, borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth }}>
        <Mark size={23} color={checked ? colors.accentText : colors.muted} />
        <View style={{ flex: 1, gap: 2 }}><T variant="headline">{title}</T><T variant="footnote" color="ink2">{detail}</T></View>
      </Tap>;
    })}</View>
  </DecisionModal>;
}

export function NeedsYou({ needs: queue }: { needs: Need[] }) {
  const day = useInboxDay();
  const needs = queue.filter(item => !item.dismissed);
  const hidden = queue.filter(item => item.dismissed).map(item => item.key);
  const [select, setSelect] = useState(false);
  const [undo, setUndo] = useState<Set<string>>();
  const recent = hidden.filter(key => undo?.has(key));
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(undefined), 10000);
    return () => clearTimeout(timer);
  }, [undo]);
  const [pass, setPass] = useState<{ keys: string[]; skipped: string[] }>();
  const step = pass && reviewStep(pass.keys, needs, pass.skipped);
  const { height } = useWindowDimensions();
  const complete = !!pass && !step;
  useEffect(() => { if (complete) setPass(undefined); }, [complete]);
  const dismiss = (keys: string[]) => {
    saveDismissals(day, keys, true);
    setPass(undefined);
    setSelect(false);
    setUndo(new Set(keys));
  };
  if (!queue.length && !select) return null;
  if (pass && step) {
    const need = step.item;
    const request = "request" in need.item ? need.item.request : undefined;
    const embedded = request && request.kind !== "secure" && !isNodeJobRequest(request);
    const skip = () => setPass({ ...pass, skipped: [...pass.skipped, need.key] });
    const hide = () => Alert.alert("Dismiss from Inbox?", "This only hides this item on this device. Requests stay open.", [
      { text: "Cancel", style: "cancel" }, { text: "Dismiss item", onPress: () => dismiss([need.key]) },
    ]);
    if (embedded) return <RequestPanel key={need.key} request={request} bot={need.bot} maxHeight={Math.max(240, height - 88)}
      close={() => setPass(undefined)} skip={step.total > 1 ? skip : undefined} dismissFromInbox={hide} />;
    const action = "action" in need.item ? "Open request" : "task" in need.item && need.item.task.status === "review" ? "Review" : "Respond";
    const title = needTitle(need);
    return <View style={{ gap: space.sm }}>
      <QueueHeading title={`${action} ${step.position} of ${step.total}`} action="Done" onPress={() => setPass(undefined)} />
      <View key={need.key} style={{ gap: space.sm }} accessibilityLiveRegion="polite">
        <A2uiSurface rich chatId={need.chatId ?? ""} surface={statusSurface({ id: `inbox-${need.key}`, title, caption: need.caption })} />
        <Button title={action} variant="accent" wide onPress={need.onPress} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Button title="Dismiss from Inbox" variant="ghost" size="sm" wrapLabel style={{ minHeight: 44 }} onPress={hide} />
          <Button title="Skip for now" variant="ghost" size="sm" wrapLabel style={{ minHeight: 44 }} onPress={skip} />
        </View>
      </View>
    </View>;
  }
  const start = (items: Need[]) => setPass({ keys: items.map(item => item.key), skipped: [] });
  return <View>
    {needs.length > 0 && <><QueueHeading title={`Needs you · ${needs.length}`} action="Respond" primary onPress={() => start(needs)} onSelect={() => setSelect(true)} />
    <Group>{reviewGroups.map(group => {
      const items = needs.filter(need => reviewGroup(need.item) === group);
      return items.length ? <Row key={group} title={group} leading={<Dot />} chevron
        value={String(items.length)} onPress={() => start(items)} /> : null;
    })}</Group></>}
    {select && <SelectNeeds needs={needs} close={() => setSelect(false)} dismiss={dismiss} />}
    {recent.length ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <T variant="subhead" accessibilityLiveRegion="polite" style={{ flex: 1 }}>{recent.length === 1 ? "Item dismissed" : `${recent.length} items dismissed`}</T>
      <Button title="Undo" variant="ghost" onPress={() => { saveDismissals(day, recent, false); setUndo(undefined); }} />
    </View> : hidden.length > 0 && <Button title={`Restore dismissed (${hidden.length})`} variant="ghost" wrapLabel onPress={() => saveDismissals(day, hidden, false)} />}
  </View>;
}

function open(row: InboxUpdate, openThread?: typeof openChat) {
  if (row.kind === "task") router.push({ pathname: "/task/[id]", params: { id: row.id } });
  else if (row.kind === "card") (openThread ?? openChat)(row.id, row.at === undefined ? undefined : { at: String(row.at) });
  else if (row.kind === "chat" && openThread) openThread(row.id);
  else if (row.kind === "chat") openChat(row.id, { sheet: "1" });
  else router.push({ pathname: "/inbox-update", params: { id: row.id } });
}

function UpdateRow({ row, bot, art, clear, openThread }: { row: InboxUpdate; bot?: Bot; art?: ReactNode; clear: () => void; openThread?: typeof openChat }) {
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
          <Tap hitSlop={0} onPress={() => open(row, openThread)} accessibilityLabel={[row.title, caption, row.detail].filter(Boolean).join(", ")}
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

type Props = { chats: ChatSummary[]; tasks?: BotTask[]; access: AccessFor; bots: Map<string, Bot>; renderUpdateArt?: (row: InboxUpdate) => ReactNode; openThread?: typeof openChat };

export function useInboxUpdateGroups({ chats, tasks, access }: Pick<Props, "chats" | "tasks" | "access">) {
  const primary = useApp(state => state.pairing?.serverId ?? state.parts.meta?.serverId ?? "");
  const active = useApp(state => state.parts.live?.active);
  const streams = useApp(state => state.parts.live?.streams);
  const requests = useApp(state => state.parts.live?.requests);
  const board = useApp(state => state.parts.board);
  const parts = useFrozenWhenHidden({ chats, tasks, board, live: { active, streams, requests } });
  const day = useInboxDay();
  const rows = useMemo(() => inboxUpdates({ ...parts, day }, access, primary), [parts, day, access, primary]);
  const cleared = usePrefs(state => state.inboxCleared);
  const dismissed = usePrefs(state => state.inboxDismissed);
  const decisions = new Set(dismissed?.day === day ? dismissed.refs : []);
  const hidden = new Set(cleared);
  const moved = rows.flatMap(row => row.decision && decisions.has(row.decision) && !hidden.has(row.key) ? [row.decision] : []);
  const visible = rows.filter(row => !hidden.has(row.key) && !(row.decision && decisions.has(row.decision)));
  const cards = visible.filter(row => row.kind === "card");
  const updates = visible.filter(row => row.kind !== "card");
  return { primary, rows, hidden, visible, cards, updates, moved, day };
}

export function InboxUpdates({ bots, renderUpdateArt, openThread, ...parts }: Props) {
  const groups = useInboxUpdateGroups(parts);
  return <OptionalItems key={groups.primary} groups={groups} bots={bots} renderUpdateArt={renderUpdateArt} openThread={openThread} />;
}

function OptionalItems({ groups, bots, renderUpdateArt, openThread }: Pick<Props, "bots" | "renderUpdateArt" | "openThread"> & { groups: ReturnType<typeof useInboxUpdateGroups> }) {
  const { colors } = useTheme();
  const { rows, hidden, visible, cards, updates, moved, day } = groups;
  const [undo, setUndo] = useState<string[]>([]);
  const [group, setGroup] = useState<"Chat cards" | "While you were away">();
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
  if (!visible.length && !restorable.length && !moved.length) return null;
  return (
    <View>
      {visible.length > 0 && (group ? <QueueHeading title={group} action="Back" onPress={() => setGroup(undefined)} /> : <>
        <QueueHeading title="Optional" action={`Clear all ${visible.length}`} onPress={() => clear(visible)} />
        <Group>
          {cards.length > 0 && <Row title="Chat cards" value={String(cards.length)} chevron onPress={() => setGroup("Chat cards")} />}
          {updates.length > 0 && <Row title="While you were away" titleLines={2} value={String(updates.length)} chevron onPress={() => setGroup("While you were away")} />}
        </Group>
      </>)}
      {moved.length > 0 && <Button title={`Restore dismissed cards (${moved.length})`} variant="ghost" wrapLabel onPress={() => saveDismissals(day, moved, false)} />}
      {restorable.length > 0 && <View style={{ flexDirection: "row", alignItems: "center", padding: space.md, backgroundColor: colors.sunken, borderRadius: radius.md }}>
        <T variant="subhead" accessibilityLiveRegion="polite" style={{ flex: 1 }}>{restorable.length === 1 ? "Item cleared" : `${restorable.length} items cleared`}</T>
        <Button title="Undo" variant="ghost" onPress={restore} />
      </View>}
      {group && detail.length > 0 && <InlineCard>{detail.map((row, index) => (
        <View key={row.key} style={{ borderTopWidth: index ? StyleSheet.hairlineWidth : 0, borderTopColor: colors.line }}>
          <UpdateRow row={row} bot={row.botId ? bots.get(row.botId) : undefined} art={index === 0 && row.kind !== "card" && renderUpdateArt?.(row)} clear={() => clear([row])} openThread={openThread} />
        </View>
      ))}</InlineCard>}
    </View>
  );
}
