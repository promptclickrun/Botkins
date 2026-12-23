import { panelRefreshing } from "@/state/sessionActivity";
import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ChevronDown, ChevronRight, Clock, Ellipsis, ExternalLink, HelpCircle, MessageCircle, Plus, RotateCcw, ThumbsDown, ThumbsUp } from "lucide-react-native";
import { type ComponentRef, createContext, type ReactNode, type RefObject, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Dimensions, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { AlertActions } from "@/features/bots/AlertActions";
import { openChat } from "@/features/chat/navigate";
import { actOnIdea, discussBoardItem } from "@/features/chat/open";
import type { BoardItem, Bot, CardProvenance, Panel, ProvenanceSource } from "@/link/types";
import { cronLabel } from "@/features/work/cron";
import { useBots, useCan, useCapability, usePart, useReady } from "@/state/hooks";
import { api, attempt, startBotThread } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { ago, upcoming } from "@/state/time";
import { Badge, Blocks, BotAvatar, Button, EmptyState, Field, Glass, Group, Label, lift, Loading, Mascot, PlainRows, radius, Row, Segmented, space, T, Tap, tint, TwoUp, useTheme } from "@/ui";
import { A2uiSurface } from "../chat/A2uiSurface";
import { panelText } from "../../../../desktop/src/shared/legacyCard";
import { formatDeadlineLabel, rankBoardItems } from "./feedRanking";
import { botCards } from "@/features/bots/botSpace";
import { FollowingUp } from "./FollowingUp";
import { GoalsList, openGoal } from "./GoalWorkspace";

type Segment = "feed" | "idea" | "goal" | "panels";
const SEGMENTS: { value: Segment; label: string }[] = [
  { value: "feed", label: "Feed" },
  { value: "idea", label: "Ideas" },
  { value: "goal", label: "Goals" },
  { value: "panels", label: "Panels" },
];
const EMPTY: Record<Segment, string> = { feed: "Nothing new today", idea: "No ideas right now", goal: "No goals yet", panels: "Build your first panel" };
/** What "Ask <bot>" on an empty Feed, Ideas or Goals puts in a new chat's message box (the computer's own words). */
const ASK: Record<BoardItem["kind"], string> = {
  feed: "Post a few things to my Today feed that you think I'd find useful right now. Use board_post.",
  idea: "Suggest a few ideas on my Today board for things I could do this week. Use board_post with kind idea.",
  goal: "Help me set two or three goals and add them to my Today board with board_post and kind goal. Ask me what matters first.",
};
/** Why a person wants less like an item, as the computer offers. */
const REASONS = ["Not relevant", "Too frequent", "Already knew", "Wrong timing"];
const SIZES: { value: Panel["size"]; label: string }[] = [
  { value: "small", label: "Small" },
  { value: "wide", label: "Wide" },
  { value: "tall", label: "Tall" },
];
/** Asks before a panel loses the flow that refreshes it. */
export const confirmRemoveFlow = (panel: Pick<Panel, "title">, remove: () => void) =>
  Alert.alert("Remove the flow?", panel.title + " stays, and stops refreshing by itself.", [
    { text: "Cancel", style: "cancel" },
    { text: "Remove flow", style: "destructive", onPress: remove },
  ]);
// These routes are new; their types are generated the next time Metro starts.
const openNewPanel = () => router.push("/today/new" as Href);
const openPanelRoutine = (id: string) => router.push({ pathname: "/today/routine", params: { id } } as unknown as Href);

/** Starts a chat with a bot with text waiting in its message box. */
async function askBot(botId: string, text: string) {
  const id = await attempt(startBotThread(botId));
  if (id) openChat(id, { draft: text });
}
const BODY_CLIP = 84; // About four lines of small Markdown.

// Each item is marked read once, the first time it is on screen.
const markedRead = new Set<string>();

/**
 * On a long page (Home) a card is drawn before it is seen. The page passes one of these and calls
 * `scrolled()` as it moves, so a card can check whether it has come into view. Without one, a card
 * counts as seen as soon as it is drawn (the Today page, where the list is the whole screen).
 */
export type SeenSignal = { scrolled: () => void; subscribe: (check: () => void) => () => void };
export function makeSeenSignal(): SeenSignal {
  const checks = new Set<() => void>();
  return {
    scrolled: () => checks.forEach((check) => check()),
    subscribe: (check) => {
      checks.add(check);
      return () => void checks.delete(check);
    },
  };
}
const Seen = createContext<SeenSignal | null>(null);
/** Room the tab bar takes at the bottom of a tab's page. */
const UNDER_TAB_BAR = 90;

function Card({ children, inner }: { children: ReactNode; inner?: RefObject<ComponentRef<typeof View> | null> }) {
  const theme = useTheme();
  const { colors, dark } = theme;
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  if (useContext(PlainRows)) return <View ref={inner} collapsable={false} style={{ paddingVertical: space.lg, gap: space.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line }}>{children}</View>;
  if (hasBackdrop) {
    return (
      <View ref={inner} collapsable={false} style={lift(theme)}>
        <Glass tintColor={tint(colors.surface, dark ? 0.3 : 0.44)} style={{ padding: space.lg, gap: space.md, borderRadius: radius.lg, overflow: "hidden" }}>
          {children}
        </Glass>
      </View>
    );
  }
  return (
    <View ref={inner} collapsable={false} style={[{ padding: space.lg, gap: space.md, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }, lift(theme)]}>
      {children}
    </View>
  );
}

function Byline({ bot, time, unread, note, hostLabel }: { bot?: Bot; time: number; unread?: boolean; note?: string; hostLabel?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <BotAvatar bot={bot} size={26} badge={false} />
      <T variant="footnote" weight="600" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }}>
        {bot?.name ?? "A bot"}
      </T>
      {!!hostLabel && <Badge label={hostLabel} tone="neutral" />}
      <T variant="footnote" color="faint" numberOfLines={1} style={{ flexShrink: 1 }}>
        {"· " + ago(time) + (note ? " · " + note : "")}
      </T>
      {unread && <T variant="caption" color="accentText">New</T>}
    </View>
  );
}

/** Markdown that folds to about four lines, with "More" when there is more. */
function Body({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  // Text measures shorter once the fold clips it, so keep the tallest height seen for this
  // text: otherwise the fold clips, measures short, unclips, measures tall, and loops.
  const [measured, setMeasured] = useState({ text, height: 0 });
  const height = measured.text === text ? measured.height : 0;
  const long = height > BODY_CLIP + 8;
  const onMeasure = (next: number) =>
    setMeasured((prev) => {
      const base = prev.text === text ? prev.height : 0;
      return next > base ? { text, height: next } : prev.text === text ? prev : { text, height: next };
    });
  return (
    <View style={{ gap: space.xs }}>
      <View style={{ maxHeight: open || !long ? undefined : BODY_CLIP, overflow: "hidden" }}>
        <View onLayout={(event) => onMeasure(event.nativeEvent.layout.height)}>
          <A2uiSurface rich panel="markdown" chatId="" surface={panelText(text, "body")} />
        </View>
      </View>
      {long && (
        <Tap onPress={() => setOpen(!open)} feel="select" sink={1} style={{ alignSelf: "flex-start", minHeight: 48, justifyContent: "center" }} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={open ? "Show less" : "Show more"}>
          <T variant="subhead" weight="600" color="accentText">
            {open ? "Less" : "More"}
          </T>
        </Tap>
      )}
    </View>
  );
}

/** The kinds of goal the computer keeps (its GOAL_CATEGORIES), in the words a person reads. */
const GOAL_KINDS = [
  { id: "health", name: "Health" },
  { id: "relationships", name: "Relationships" },
  { id: "finance", name: "Finance" },
  { id: "career", name: "Career" },
  { id: "interests", name: "Interests" },
  { id: "productivity", name: "Productivity" },
  { id: "other", name: "Other" },
];

/** "More like this" rates an item up (again: not any more). "Less like this" asks why first, as the computer does. */
function Rate({ item, value }: { item: BoardItem; value: "up" | "down" }) {
  const { colors } = useTheme();
  const canUse = useCan("today", "use");
  if (!canUse) return null;
  const on = item.rating === value;
  const Icon = value === "up" ? ThumbsUp : ThumbsDown;
  const label = value === "up" ? "More like this" : "Less like this";
  const look = { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: on ? colors.accentSoft : "transparent" } as const;
  const icon = <Icon size={19} color={on ? colors.accentText : colors.muted} fill={on ? colors.accentText : "none"} strokeWidth={2.1} />;
  if (value === "up")
    return (
      <Tap onPress={() => void attempt(api.boardAct(item.id, "up"))} feel="select" sink={0.9} accessibilityLabel={label} accessibilityState={{ selected: on }} style={look}>
        {icon}
      </Tap>
    );
  return (
    <MenuView title="Less like this because…" actions={REASONS.map((reason) => ({ id: reason, title: reason }))} onPressAction={({ nativeEvent }) => void attempt(api.boardAct(item.id, "down", nativeEvent.event))}>
      <View accessible accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} style={look}>
        {icon}
      </View>
    </MenuView>
  );
}

const RETIRED_REASONS: Record<string, string> = {
  expired: "Expired",
  task_done: "Task done",
  task_cancelled: "Task cancelled",
  event_passed: "Event passed",
};

function sourceTime(src: ProvenanceSource): string {
  const ms = src.type === "tool" ? src.at : src.type === "chat" ? src.messageTime : undefined;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function sourceLabel(src: ProvenanceSource): string {
  if (src.type === "tool") return src.tool || "Tool";
  if (src.type === "chat") return "Chat";
  if (src.type === "import") return src.file ? `Imported (${src.provider}): ${src.file}` : `Imported (${src.provider})`;
  if (src.type === "legacy") return src.file ? `${src.file}:${src.line}` : "Saved note";
  const count = Array.isArray(src.from) ? src.from.length : 0;
  return count === 1 ? "Derived from 1 note" : count > 1 ? `Derived from ${count} notes` : "Derived";
}

function verifiedSourceUrl(src: ProvenanceSource): string | undefined {
  if (src.type !== "tool" || typeof src.url !== "string") return undefined;
  const trimmed = src.url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

function hasProvenance(provenance?: CardProvenance): provenance is CardProvenance {
  return Boolean(provenance && (provenance.rationale?.trim() || provenance.evidence?.length));
}

/** Editable plain-text Feed Brief shown in the Feed header on Today and the Feed Space. */
export function FeedBriefHeader() {
  const supported = useCapability("feed-brief-v1");
  const canEdit = useCan("today", "use");
  const rev = usePart("revs")?.feedBrief ?? 0;
  const [savedText, setSavedText] = useState("");
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const dirtyRef = useRef(false);
  const dirty = draft.trim() !== savedText.trim();
  dirtyRef.current = dirty;

  useEffect(() => {
    if (!supported) return;
    let alive = true;
    api
      .feedBrief()
      .then((res) => {
        if (!alive) return;
        const next = res?.text ?? "";
        setSavedText(next);
        if (!dirtyRef.current) setDraft(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [supported, rev]);

  if (!supported) return null;

  const save = async () => {
    if (!canEdit || saving) return;
    setSaving(true);
    setStatus("");
    try {
      const res = await attempt(api.setFeedBrief(draft));
      if (!res) return;
      const next = res.text ?? draft.trim();
      setSavedText(next);
      setDraft(next);
      setStatus("Saved.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <T variant="footnote" weight="600" color="muted" style={{ flex: 1 }}>
          Topics important to you
        </T>
        {!!status && (
          <T variant="caption" color="accentText" numberOfLines={1} accessibilityLiveRegion="polite" style={{ flexShrink: 1 }}>
            {status}
          </T>
        )}
      </View>
      <Field
        area
        value={draft}
        editable={canEdit && !saving}
        maxLength={2000}
        onChangeText={(next) => {
          setDraft(next);
          if (status) setStatus("");
        }}
        placeholder="Add to what your bots know. For example, more space news, less celebrity coverage."
        accessibilityLabel="Topics important to you"
      />
      {canEdit && (dirty || saving) && (
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Button title={saving ? "Saving…" : "Save"} size="sm" disabled={saving} onPress={() => void save()} />
        </View>
      )}
    </Card>
  );
}

/** What the person already did with an item, for its byline: "Career", "Said yes", "Done", "Retired". */
function noteOf(item: BoardItem) {
  const parts: string[] = [];
  if (item.kind === "goal" && item.category) parts.push(GOAL_KINDS.find((kind) => kind.id === item.category)?.name ?? item.category);
  if (item.answer === "yes") parts.push("Said yes");
  else if (item.answer === "goal") parts.push("Became a goal");
  if (item.status === "done" && item.kind === "goal") parts.push("Done");
  if (item.status === "retired") {
    const why = item.retiredReason ? RETIRED_REASONS[item.retiredReason] ?? item.retiredReason : "";
    parts.push(why ? `Retired (${why})` : "Retired");
  }
  return parts.join(" · ") || undefined;
}

/** `onSeen`: called each time the card is on screen (a space then marks it seen for this person). */
export function ItemCard({ item, bot, onSeen, hostLabel }: { item: BoardItem; bot?: Bot; onSeen?: () => void; hostLabel?: string }) {
  const { colors } = useTheme();
  const canUse = useCan("today", "use");
  const canCreate = useCan("today", "create");
  const canDelete = useCan("today", "delete");
  const canChat = useCan("agents", "chat");
  const [provOpen, setProvOpen] = useState(false);
  const seen = useContext(Seen);
  const card = useRef<ComponentRef<typeof View>>(null);
  useEffect(() => {
    const unread = () => canUse && !item.read && !markedRead.has(item.id);
    if (!unread() && !onSeen) return;
    const mark = () => {
      onSeen?.();
      if (!unread()) return;
      markedRead.add(item.id);
      // Quietly: a failed read mark isn't worth a toast.
      api.boardAct(item.id, "read").catch(() => markedRead.delete(item.id));
    };
    if (!seen) return mark();
    // Seen once its title is on screen, above the tab bar.
    const check = () =>
      card.current?.measureInWindow((_x, y, _width, height) => {
        if ((!unread() && !onSeen) || !height) return;
        if (y >= 0 && y + Math.min(height, 110) <= Dimensions.get("window").height - UNDER_TAB_BAR) mark();
      });
    const stop = seen.subscribe(check);
    const first = setTimeout(check, 600);
    return () => {
      stop();
      clearTimeout(first);
    };
  }, [item.id, item.read, seen, canUse, onSeen]);
  const act = (action: "clear" | "goal" | "notToday" | "done" | "reopen" | "delete", done?: string, value?: string) => void attempt(api.boardAct(item.id, action, value), done);
  const remove = () =>
    Alert.alert("Delete " + item.title + "?", undefined, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => act("delete", "Deleted") },
    ]);
  const finished = item.status !== "open";
  const deadline = formatDeadlineLabel(item.deadlineAt, Date.now());
  const provenance = hasProvenance(item.provenance) ? item.provenance : null;
  // Discuss starts a chat with the bot with this item pinned to it, so the bot knows what it is about.
  const discuss = canChat ? <Button title="Discuss" icon={MessageCircle} variant="ghost" size="sm" onPress={() => void discussBoardItem(item)} accessibilityLabel={"Discuss with " + (bot?.name ?? "the bot")} /> : null;
  const alert = item.alert?.runId ? item.alert : undefined;
  const links = !!item.links?.length && (
    <View style={{ gap: space.xs }}>
      {item.links.map(link => (
        <Tap key={link.url} onPress={() => void WebBrowser.openBrowserAsync(link.url)} feel="select" sink={0.98}
          accessibilityRole="link" accessibilityLabel={link.title || link.url}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
          <T variant="subhead" weight="600" color="accentText" numberOfLines={1} style={{ flex: 1 }}>{link.title || link.url}</T>
          <ExternalLink size={15} color={colors.accentText} strokeWidth={2.3} />
        </Tap>
      ))}
    </View>
  );
  const sources = provenance && (alert || provOpen) && (
    <View style={{ gap: space.xs, padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
      {!!provenance.rationale && <T variant="footnote" color="ink2">{provenance.rationale}</T>}
      {provenance.evidence?.map((src, idx) => {
        const url = verifiedSourceUrl(src);
        const time = sourceTime(src);
        const label = sourceLabel(src) + (time ? ` (${time})` : "");
        if (!url) return <T key={`${src.type}-${idx}`} variant="caption" color="muted">{label}</T>;
        return (
          <Tap key={`${src.type}-${idx}`} onPress={() => void WebBrowser.openBrowserAsync(url)} feel="select" sink={0.98}
            accessibilityRole="link" accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 44 }}>
            <ExternalLink size={12} color={colors.accentText} strokeWidth={2.2} />
            <T variant="caption" weight="600" color="accentText" numberOfLines={1} style={{ flexShrink: 1 }}>{label}</T>
          </Tap>
        );
      })}
    </View>
  );
  return (
    <Card inner={card}>
      <Byline bot={bot} time={item.createdAt} unread={!item.read} note={noteOf(item)} hostLabel={hostLabel} />
      {alert ? <AlertActions key={alert.runId} botId={item.botId} alert={alert} title={item.title} body={item.body}
        deadlineAt={item.deadlineAt} showActions={!finished} discuss={() => discussBoardItem(item)} provenance={sources}>{links}</AlertActions> : <>
        {deadline && <Badge label={deadline.label} tone={deadline.tone === "overdue" ? "danger" : deadline.tone === "soon" ? "accent" : "neutral"} icon={Clock} />}
        <View style={{ gap: space.sm }}>
          <A2uiSurface rich panel="label" chatId="" surface={panelText(item.title, "h3")} />
          {!!item.body.trim() && <Body text={item.body} />}
        </View>
        {links}
        {provenance && <View style={{ gap: space.xs }}>
          <Tap onPress={() => setProvOpen(!provOpen)} feel="select" sink={0.99} accessibilityRole="button"
            accessibilityState={{ expanded: provOpen }} accessibilityLabel="Why this appeared"
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 44, alignSelf: "flex-start" }}>
            <HelpCircle size={14} color={colors.muted} strokeWidth={2.2} />
            <T variant="footnote" weight="600" color="muted">Why this appeared</T>
            {provOpen ? <ChevronDown size={14} color={colors.muted} strokeWidth={2.2} /> : <ChevronRight size={14} color={colors.muted} strokeWidth={2.2} />}
          </Tap>
          {sources}
        </View>}
      </>}
      {finished ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          {canUse && (
            <Button
              title={item.status === "retired" ? "Undo retire" : "Reopen"}
              icon={item.status === "retired" ? RotateCcw : undefined}
              variant="secondary"
              size="sm"
              onPress={() => act("reopen", item.status === "retired" ? "Restored" : "Reopened")}
            />
          )}
          {canDelete && <Button title="Delete" variant="ghost" size="sm" onPress={remove} />}
        </View>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          {canUse && item.kind === "feed" && <Button title="Clear" variant="secondary" size="sm" onPress={() => act("clear")} />}
          {canCreate && item.kind === "idea" && (
            <>
              {/* The bot is told to go ahead, in a chat of its own, and the idea is marked as taken up. */}
              {canChat && <Button title="Let's do it" size="sm" onPress={() => void actOnIdea(item)} />}
              <MenuView title="What kind of goal?" actions={GOAL_KINDS.map((kind) => ({ id: kind.id, title: kind.name }))} onPressAction={({ nativeEvent }) => act("goal", "Added to goals", nativeEvent.event)}>
                <Button title="Make it a goal" variant="secondary" size="sm" onPress={() => {}} />
              </MenuView>
              <Button title="Not now" variant="ghost" size="sm" onPress={() => act("clear")} />
            </>
          )}
          {canUse && item.kind === "goal" && (
            <>
              <Button title="Mark done" size="sm" onPress={() => act("done", "Goal done")} />
              <Button title="Not today" variant="ghost" size="sm" onPress={() => act("notToday", "Back tomorrow")} />
            </>
          )}
          <Rate item={item} value="up" />
          <Rate item={item} value="down" />
          <View style={{ flex: 1 }} />
          {!alert && discuss}
        </View>
      )}
    </Card>
  );
}

/** The panel's Manage menu: refresh, size, order, its own routine, its chats, hide and remove (the computer's Manage dialog). */
function PanelMenu({ panel, first, last }: { panel: Panel; first: boolean; last: boolean }) {
  const { colors } = useTheme();
  const canUse = useCan("today", "use");
  const canManage = useCan("today", "manage");
  const canDelete = useCan("today", "delete");
  const refreshing = useRefreshing(panel);
  const routine = panel.routine;
  const off = (disabled: boolean) => (disabled ? { attributes: { disabled: true } } : {});
  const managed: MenuAction[] = [
    {
      id: "size",
      title: "Panel size",
      subtitle: SIZES.find((size) => size.value === panel.size)?.label,
      image: "rectangle.expand.vertical",
      subactions: SIZES.map((size) => ({ id: "size:" + size.value, title: size.label, state: panel.size === size.value ? ("on" as const) : ("off" as const) })),
    },
    {
      id: "order",
      title: "Order",
      displayInline: true,
      subactions: [
        { id: "earlier", title: "Earlier", image: "arrow.up", ...off(first) },
        { id: "later", title: "Later", image: "arrow.down", ...off(last) },
      ],
    },
    routine
      ? {
          id: "routine",
          title: "Flow",
          subtitle: cronLabel(routine.cron) + " · " + routine.timezone,
          image: "calendar.badge.clock",
          subactions: [
            { id: "routine:edit", title: "Edit flow", image: "pencil" },
            routine.enabled ? { id: "routine:pause", title: "Pause flow", image: "pause" } : { id: "routine:resume", title: "Resume flow", image: "play" },
            ...(canDelete ? [{ id: "routine:remove", title: "Remove flow", image: "trash", attributes: { destructive: true } }] : []),
          ],
        }
      : { id: "routine:edit", title: "Set a flow", image: "calendar.badge.clock" },
    {
      id: "chats",
      title: "Chats",
      displayInline: true,
      subactions: [{ id: "chat", title: "Open original chat", image: "bubble.left" }, ...(panel.refreshChatId ? [{ id: "history", title: "Open refresh history", image: "clock.arrow.circlepath" }] : [])],
    },
    { id: "hide", title: panel.hidden ? "Show on Today" : "Hide from Today", image: panel.hidden ? "eye" : "eye.slash" },
  ];
  const actions: MenuAction[] = [
    ...(canUse ? [{ id: "refresh", title: "Refresh", image: "arrow.clockwise", ...off(refreshing) } as MenuAction] : []),
    ...(canManage ? managed : []),
    ...(canDelete ? [{ id: "delete", title: "Remove panel", image: "trash", attributes: { destructive: true } } as MenuAction] : []),
  ];
  const remove = () =>
    Alert.alert(routine ? "Remove " + panel.title + " and the flow that refreshes it?" : "Remove " + panel.title + "?", undefined, [
      { text: "Cancel", style: "cancel" },
      { text: routine ? "Remove panel and flow" : "Remove panel", style: "destructive", onPress: () => void attempt(api.changePanel(panel.id, "delete"), "Panel removed") },
    ]);
  return (
    <MenuView
      title={panel.title}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event;
        if (action === "refresh") void attempt(api.refreshPanel(panel.id), "Refreshing");
        else if (action.startsWith("size:")) void attempt(api.changePanel(panel.id, action.slice(5) as Panel["size"]));
        else if (action === "earlier" || action === "later") void attempt(api.changePanel(panel.id, action));
        else if (action === "routine:edit") openPanelRoutine(panel.id);
        else if (action === "routine:pause") void attempt(api.routine(panel.id, { action: "pause" }), "Flow paused");
        else if (action === "routine:resume") void attempt(api.routine(panel.id, { action: "resume" }), "Flow resumed");
        else if (action === "routine:remove") confirmRemoveFlow(panel, () => void attempt(api.routine(panel.id, { action: "remove" }), "Flow removed"));
        else if (action === "chat") openChat(panel.chatId);
        else if (action === "history" && panel.refreshChatId) openChat(panel.refreshChatId);
        else if (action === "hide") void attempt(api.changePanel(panel.id, panel.hidden ? "show" : "hide"), panel.hidden ? "Shown on Today" : "Hidden");
        else if (action === "delete") remove();
      }}
    >
      <View accessible accessibilityRole="button" accessibilityLabel={"Manage " + panel.title} style={{ width: 44, height: 44, marginRight: -space.sm, marginTop: -space.sm, alignItems: "center", justifyContent: "center" }}>
        <Ellipsis size={20} color={colors.muted} strokeWidth={2.2} />
      </View>
    </MenuView>
  );
}

/** Whether the panel is refreshing now: its refresh chat has a turn under way. */
function useRefreshing(panel: Panel) {
  const streams = usePart("live")?.streams;
  return panelRefreshing(streams, panel.refreshChatId);
}

/** "Updated 5m", or "Refreshing…"; then "Next Tomorrow 9:00 AM" or "Flow paused" when it has a flow. */
function panelCaption(panel: Panel, bot: Bot | undefined, refreshing: boolean) {
  const parts = [bot?.name, refreshing ? "Refreshing…" : "Updated " + ago(panel.updatedAt)];
  if (panel.routine) parts.push(panel.routine.enabled && panel.routine.nextAt ? "Next " + upcoming(panel.routine.nextAt) : "Flow paused");
  return parts.filter(Boolean).join(" · ");
}

/** A panel as a card. `order` places it among all the panels, for Earlier and Later; without it the card has no menu. */
export function PanelCard({ panel, bot, order }: { panel: Panel; bot?: Bot; order?: { first: boolean; last: boolean } }) {
  const refreshing = useRefreshing(panel);
  const canUse = useCan("today", "use");
  const canManage = useCan("today", "manage");
  const canDelete = useCan("today", "delete");
  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
        <BotAvatar bot={bot} size={36} badge={false} state={refreshing ? "thinking" : undefined} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="headline" numberOfLines={2} accessibilityRole="header">
            {panel.title}
          </T>
          <T variant="footnote" color="muted" numberOfLines={2}>
            {panelCaption(panel, bot, refreshing)}
          </T>
        </View>
        {order && (canUse || canManage || canDelete) && <PanelMenu panel={panel} first={order.first} last={order.last} />}
      </View>
      <Blocks blocks={panel.blocks} title={panel.title} />
    </Card>
  );
}

/** The panels bots keep, on a computer without spaces: everyone's on Today, one bot's on its page. */
export function Panels({ botId }: { botId?: string }) {
  const all = usePart("panels") ?? [];
  const allBots = useBots();
  const canCreate = useCan("today", "create");
  const canManage = useCan("today", "manage");
  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const listed = botId ? all.filter((panel) => panel.botId === botId) : all;
  const shownPanels = listed.filter((panel) => !panel.hidden);
  const hiddenPanels = listed.filter((panel) => panel.hidden);
  return (
    <>
      {shownPanels.length === 0 &&
        (hiddenPanels.length ? (
          <EmptyState art={<Mascot size={96} />} title="All panels are hidden" />
        ) : (
          <EmptyState art={<Mascot size={96} />} title={EMPTY.panels} action={canCreate ? "Ask a bot" : undefined} onAction={canCreate ? openNewPanel : undefined} />
        ))}
      <TwoUp>
        {shownPanels.map((panel) => {
          const index = all.indexOf(panel);
          return <PanelCard key={panel.id} panel={panel} bot={bots.get(panel.botId)} order={{ first: index === 0, last: index === all.length - 1 }} />;
        })}
      </TwoUp>
      {shownPanels.length > 0 && canCreate && <Button title="Create panel" icon={Plus} variant="secondary" size="sm" onPress={openNewPanel} style={{ alignSelf: "center" }} />}
      {hiddenPanels.length > 0 && (
        <View style={{ marginTop: space.sm }}>
          <Label>Hidden</Label>
          <Group>
            {hiddenPanels.map((panel) => {
              const bot = bots.get(panel.botId);
              return (
                <Row
                  key={panel.id}
                  leading={<BotAvatar bot={bot} size={32} badge={false} />}
                  title={panel.title}
                  subtitle={bot?.name}
                  trailing={canManage ? <Button title="Show" variant="ghost" size="sm" onPress={() => void attempt(api.changePanel(panel.id, "show"))} accessibilityLabel={"Show " + panel.title} /> : undefined}
                />
              );
            })}
          </Group>
        </View>
      )}
    </>
  );
}

/** One bot's Feed, Ideas or Goals, in full. `item`: the card a link names comes first, open or finished. */
export function BotCards({ bot, kind, item, primary, seen }: { bot: Bot; kind: BoardItem["kind"]; item?: string; seen: SeenSignal; /** Following up and the feed's topics are the person's, not a bot's: the primary bot's page has them. */ primary: boolean }) {
  const synced = useReady();
  const board = usePart("board");
  const allBots = useBots();
  const following = usePart("improvement");
  const canChat = useCan("agents", "chat");
  const workspaces = useCapability("goal-workspaces-v1");
  const linked = item ? board?.find((card) => card.id === item && card.botId === bot.id && card.kind === kind) : undefined;
  const [asked, setFinished] = useState<boolean>();
  const [limit, setLimit] = useState(30);
  const finished = asked ?? (!!linked && linked.status !== "open");
  // What was read when the page opened: reading a card must not move it.
  const [read] = useState(() => new Map<string, boolean>());
  const bots = useMemo(() => new Map(allBots.map((one) => [one.id, one])), [allBots]);
  const cards = useMemo(() => {
    const now = Date.now();
    const list = botCards(board, bot.id, kind, now, finished);
    for (const card of list) if (!read.has(card.id)) read.set(card.id, !!card.read);
    const sorted = finished ? [...list].sort((a, b) => b.updatedAt - a.updatedAt)
      : kind === "goal" ? [...list].sort((a, b) => Number(read.get(a.id)) - Number(read.get(b.id)) || b.createdAt - a.createdAt)
      : rankBoardItems(list, { now, readSnapshot: read });
    const first = sorted.filter((card) => card.id === item);
    return [...first, ...sorted.filter((card) => card.id !== item)];
  }, [board, bot.id, kind, finished, item, read]);
  const named = kind === "goal" && workspaces ? linked?.id : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!named || opened.current) return;
    opened.current = true;
    openGoal(named);
  }, [named]);
  if (!board) return synced ? <EmptyState title="Nothing was shared from this computer" /> : <Loading />;
  const list = kind === "goal" && workspaces;
  const none = list ? cards.every((card) => card.parentGoalId) : !cards.length;
  return (
    <Seen.Provider value={seen}>
      {synced && !!item && !linked && <T variant="callout" color="muted">This isn’t here any more. It was deleted, or it isn’t shared with you.</T>}
      {kind === "feed" && primary && <FeedBriefHeader />}
      {kind === "goal" && primary && !finished && !!following && <FollowingUp bots={allBots} goals={board.filter((card) => card.kind === "goal")} openGoal={openGoal} />}
      {list ? <GoalsList botId={bot.id} items={cards} allGoals={board} bots={bots} showFinished={finished} /> : <TwoUp>{cards.slice(0, limit).map((card) => <ItemCard key={card.id} item={card} bot={bot} />)}</TwoUp>}
      {!list && cards.length > limit && <Button title="Show more" variant="secondary" style={{ minHeight: 44, alignSelf: "center" }} onPress={() => setLimit(limit + 30)} />}
      {none && (finished ? <EmptyState title="Nothing finished yet" /> : (
        <EmptyState title={EMPTY[kind]} action={canChat ? "Ask " + bot.name : undefined} onAction={canChat ? () => void askBot(bot.id, ASK[kind]) : undefined} />
      ))}
      <Button title={finished ? "Show open" : "Show finished"} variant="ghost" style={{ minHeight: 44, alignSelf: "center" }} onPress={() => setFinished(!finished)} />
    </Seen.Provider>
  );
}

/** What the bots put on the board today, and their panels. `seen` is for a page that shows it below other things. */
export function TodayContent({ seen }: { seen?: SeenSignal }) {
  const synced = useReady();
  const allBots = useBots();
  const board = usePart("board");
  const panels = usePart("panels");
  const [chosen, setChosen] = useState<Segment>("feed");
  const [finished, setFinished] = useState(false);
  const canView = useCan("today", "view");
  const canChat = useCan("agents", "chat");
  const canGoalWorkspaces = useCapability("goal-workspaces-v1");

  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const primary = allBots[0];
  const openAll = useMemo(() => {
    const now = Date.now();
    return (board ?? []).filter((item) => item.status === "open" && !(item.snoozedUntil && item.snoozedUntil > now));
  }, [board]);
  const allGoals = useMemo(() => (board ?? []).filter((item) => item.kind === "goal"), [board]);
  const following = usePart("improvement");
  const done = useMemo(() => (board ?? []).filter((item) => item.status !== "open").sort((a, b) => b.updatedAt - a.updatedAt), [board]);

  const count = (segment: Segment) =>
    segment === "panels"
      ? (panels?.length ?? 0)
      : segment === "goal" && canGoalWorkspaces
        ? openAll.filter((item) => item.kind === "goal" && !item.parentGoalId).length
        : openAll.filter((item) => item.kind === segment).length;
  const filled = SEGMENTS.filter((segment) => count(segment.value) > 0);
  // Panels stays offered, so a first panel can always be asked for.
  const options = filled.length >= 2 ? SEGMENTS.filter((segment) => segment.value === "panels" || (segment.value === "goal" && following) || count(segment.value) > 0) : SEGMENTS;
  const segment = options.some((option) => option.value === chosen) ? chosen : options[0].value;
  const showing = segment !== "panels" && finished;

  // Pin initial read state per visit so auto-marking a card read on screen never jumps list order mid-visit.
  const visitKey = `${segment}:${showing ? "done" : "open"}`;
  const readSnapshotRef = useRef<{ key: string; map: Map<string, boolean> }>({ key: "", map: new Map() });
  if (readSnapshotRef.current.key !== visitKey) {
    readSnapshotRef.current = { key: visitKey, map: new Map() };
  }

  const list = useMemo(() => {
    if (segment === "panels") return [];
    if (showing) return done.filter((item) => item.kind === segment).slice(0, 30);
    const kindItems = openAll.filter((item) => item.kind === segment);
    const snapshot = readSnapshotRef.current.map;
    for (const item of kindItems) {
      if (!snapshot.has(item.id)) snapshot.set(item.id, Boolean(item.read));
    }
    if (segment === "feed" || segment === "idea") {
      return rankBoardItems(kindItems, { now: Date.now(), readSnapshot: snapshot }).slice(0, 30);
    }
    return [...kindItems].sort((a, b) => Number(snapshot.get(a.id) ?? a.read) - Number(snapshot.get(b.id) ?? b.read) || b.createdAt - a.createdAt).slice(0, 30);
  }, [segment, showing, done, openAll, visitKey]);
  if (!canView) return <EmptyState title="Your team role can't view Today" />;

  return (
    <Seen.Provider value={seen ?? null}>
      <Segmented options={options} value={segment} onChange={setChosen} />
      {!synced ? (
        <Loading />
      ) : (
        <Animated.View key={segment} entering={FadeIn.duration(180)} style={{ gap: space.lg }}>
          {segment !== "panels" ? (
            <>
              {segment === "feed" && <FeedBriefHeader />}
              {segment === "goal" && !showing && following && <FollowingUp bots={allBots} goals={allGoals} openGoal={openGoal} />}
              {segment === "goal" && canGoalWorkspaces ? (
                <>
                  <GoalsList items={list} allGoals={allGoals} bots={bots} showFinished={showing} />
                  {list.filter((item) => !item.parentGoalId).length === 0 &&
                    (showing ? (
                      <EmptyState title="Nothing finished yet" />
                    ) : (
                      <EmptyState
                        art={<Mascot size={96} state="idle" />}
                        title={EMPTY[segment]}
                        action={primary && canChat ? "Ask " + primary.name : undefined}
                        onAction={primary && canChat ? () => void askBot(primary.id, ASK[segment]) : undefined}
                      />
                    ))}
                </>
              ) : list.length === 0 ? (
                showing ? (
                  <EmptyState title="Nothing finished yet" />
                ) : (
                  <EmptyState
                    art={<Mascot size={96} state={segment === "feed" ? "completed" : "idle"} />}
                    title={EMPTY[segment]}
                    action={primary && canChat ? "Ask " + primary.name : undefined}
                    onAction={primary && canChat ? () => void askBot(primary.id, ASK[segment]) : undefined}
                  />
                )
              ) : (
                <TwoUp>{list.map((item) => <ItemCard key={item.id} item={item} bot={bots.get(item.botId)} />)}</TwoUp>
              )}
              <Button title={finished ? "Show open" : "Show finished"} variant="ghost" size="sm" onPress={() => setFinished(!finished)} style={{ alignSelf: "center" }} />
            </>
          ) : (
            <Panels />
          )}
        </Animated.View>
      )}
    </Seen.Provider>
  );
}
