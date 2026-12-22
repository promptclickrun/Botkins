// One bot's profile on the phone, as on the desktop (desktop/src/face/FaceProfile.tsx; Face spec
// pages 7 and 28): holding a band on Face Home, or tapping the avatar in a chat, opens
// /face-profile?bot=<id>&from=home|chat. What matters now comes first: a decision the bot waits on,
// then what it is working on. Under them are its Main chat's context and todos, its helpers at work,
// the plans it draws on, and the doors to the rest. It is a door to one bot's work, not a second
// dashboard: empty groups are left out, and a reading nobody gave is unknown, never zero.
// Beside a chat in its second pane it is the same component, told its bot, chat and way out by props.
import { type Href, router, useLocalSearchParams } from "expo-router";
import { Activity, Bookmark, Copy, Eye, EyeOff, MessageCircle, Pencil, Pin, SlidersHorizontal, Star, Trash2 } from "lucide-react-native";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { Alert, useWindowDimensions, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { usePlaces } from "@/features/all/usePlaces";
import { toggleHidden } from "@/features/bots/menus";
import { contextPercent, contextTone, tokens } from "@/features/chat/contextMath";
import { chatForTap } from "@/features/chat/habits";
import { latestTurn } from "@/features/chat/helpers";
import { openChat } from "@/features/chat/navigate";
import { RequestPanel } from "@/features/chat/RequestPanel";
import { TodoList, TodoSummaryLine } from "@/features/chat/TodoList";
import { openWorker, useChildWork, WorkerMark } from "@/features/chat/workers";
import { type ChildWorkRow, isWorking, previewWords, workersByChat, workerStatusWords } from "@/features/chat/childWork";
import { useElapsedClock } from "@/features/chat/useElapsedClock";
import { canUseChat } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { agoWords, limitTone, percentWords, resetWords } from "@/features/models/limits";
import type { Bot, ProviderLimit, ProviderUsage } from "@/link/types";
import { useBot, useBots, useCan, useCanArrange, useChats, useMember, usePart, useReady, useSettings, useWatchedChat } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useProviderUsage } from "@/state/providerUsage";
import { chatContext, useApp } from "@/state/store";
import { activityLabel, chatActivity } from "@/state/sessionActivity";
import { BotAvatar, EmptyState, Group, IconButton, IconTile, Label, Loading, radius, Row, Sheet, space, T, Tap, TurningRing, useTheme } from "@/ui";
import { canAnswer, currentRequest } from "../../../../desktop/src/shared/inboxDecisions";
import { sessionTodos } from "../../../link-host/session-todos";
import { openFace, useFaceState } from "./FaceHome";
import { FACE_TOUCH, useFaceRoles, useFaceType } from "./tokens";

/** How much of each group fits a glance. */
const TODOS = 6;
const PLANS = 3;
const WINDOWS = 2;

/** What closes the profile: the pane it is in, or else the sheet's own way back. */
const Close = createContext(() => router.back());

/** The profile closes before a page opens, so the page isn't under it. */
function useLeave() {
  const close = useContext(Close);
  return (open: () => void) => {
    close();
    open();
  };
}

export type FaceProfileProps = {
  /** In a chat's pane, which has no route of its own: the bot, the chat beside it and what closes the pane. */
  botId?: string;
  chatId?: string;
  close?: () => void;
};

export default function FaceProfile({ botId, chatId, close }: FaceProfileProps) {
  const params = useLocalSearchParams<{ bot: string; from?: string }>();
  const bot = useBot(botId ?? params.bot);
  const ready = useReady();
  const back = close ?? (() => router.back());
  return (
    <Close.Provider value={back}>
      <Sheet title="Bot profile" onClose={close}>
        {bot ? <Profile key={bot.id} bot={bot} chatId={chatId} fromChat={!botId && params.from === "chat"} />
          : ready ? <EmptyState title="This bot is gone" action="Close" onAction={back} /> : <Loading />}
      </Sheet>
    </Close.Provider>
  );
}

function Profile({ bot, chatId, fromChat }: { bot: Bot; chatId?: string; fromChat: boolean }) {
  const leave = useLeave();
  const type = useFaceType();
  const { status, pose, colors } = useFaceState(bot);
  const { accent } = useFaceRoles(colors);
  const chats = useChats();
  const viewer = useWorkAccess()(bot.id);
  const canManage = useCan("agents", "manage");
  const activity = usePlaces().includes("activity");
  // Only this person's own Main chat with the bot, never another member's.
  const main = useMemo(
    () => (viewer?.viewChats ? chatForTap(chats.filter((chat) => !chat.archived), bot.id, "main", viewer.personId)?.id : undefined),
    [chats, bot.id, viewer?.viewChats, viewer?.personId],
  );
  // Beside another chat of the bot's own, the reading is that chat's.
  const beside = viewer?.viewChats ? chats.find((chat) => chat.id === chatId && chat.botId === bot.id && !chat.botIds) : undefined;
  const shown = beside?.id ?? main;
  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, borderRadius: radius.lg, backgroundColor: colors.fill }}>
        <BotAvatar bot={bot} state={pose} size={84} animated />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T accessibilityRole="header" numberOfLines={2} maxFontSizeMultiplier={1.4} style={[type.title, { color: colors.ink }]}>{bot.name}</T>
          <T variant="footnote" numberOfLines={2} style={{ color: colors.ink }}>{status.label + (bot.role ? " · " + bot.role : "")}</T>
        </View>
        {canManage && <IconButton icon={Pencil} size={FACE_TOUCH} label={"Edit " + bot.name} color={colors.ink} onPress={() => router.push({ pathname: "/bot/[id]/edit", params: { id: bot.id } })} />}
      </View>

      <Decisions bot={bot} />
      <Assignment bot={bot} accent={accent} />
      {!!shown && <ChatGlance key={shown} chatId={shown} title={beside && !beside.main ? beside.title : "Main chat"} accent={accent} />}
      <Helpers bot={bot} />
      <Plans bot={bot} accent={accent} />

      <Group>
        {!fromChat && !(chatId && chatId === main) && !!viewer && canUseChat(viewer) && <Row leading={<IconTile icon={MessageCircle} />} title="Main chat" subtitle={"Continue with " + bot.name} chevron onPress={() => leave(() => openFace(bot.id))} />}
        <Row leading={<IconTile icon={Bookmark} />} title={bot.name + "’s space"} subtitle="Updates, feed, ideas and goals" chevron onPress={() => leave(() => router.push({ pathname: "/bot/[id]", params: { id: bot.id } }))} />
        {canManage && <Row leading={<IconTile icon={SlidersHorizontal} />} title="Bot defaults" subtitle="Model and reasoning" chevron onPress={() => router.push({ pathname: "/chat/model", params: { scope: "bot", id: bot.id } })} />}
        {activity && <Row leading={<IconTile icon={Activity} />} title="Activity" subtitle="Recent runs and their steps" chevron onPress={() => leave(() => router.push("/work/activity" as Href))} />}
      </Group>

      <Manage bot={bot} />
    </>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View>
      <Label>{label}</Label>
      {children}
    </View>
  );
}

/**
 * What the bot waits on the person for, with the request itself: the same one the chat and Inbox
 * show, by its id, so an answer in any of them clears it here too.
 */
function Decisions({ bot }: { bot: Bot }) {
  const { height } = useWindowDimensions();
  const requests = usePart("live")?.requests;
  const chats = useChats();
  const access = useWorkAccess();
  const open = (requests ?? []).filter((request) => request.botId === bot.id && !request.nodeJob && currentRequest(request) && canAnswer(request, access(request.id)));
  if (!open.length) return null;
  const [first, ...rest] = open;
  const place = (chatId: string) => chats.find((chat) => chat.id === chatId)?.title || "Chat";
  return (
    <Section label="Needs you">
      <View style={{ gap: space.sm }}>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>{"In " + place(first.chatId)}</T>
        <RequestPanel key={first.id} request={first} bot={bot} maxHeight={Math.max(280, height * 0.55)} />
        {rest.length > 0 && (
          <Group>
            {rest.map((request) => <Row key={request.id} title={request.title} subtitle={"In " + place(request.chatId)} chevron onPress={() => router.push({ pathname: "/chat/request", params: { id: request.id, chatId: request.chatId } })} />)}
          </Group>
        )}
      </View>
    </Section>
  );
}

/** What the bot is doing now, in every chat it answers. A row opens that turn's own activity. */
function Assignment({ bot, accent }: { bot: Bot; accent: string }) {
  const leave = useLeave();
  const live = usePart("live");
  const runs = usePart("runs");
  const chats = useChats();
  if (!live) return null;
  // The same chats that make its face work (botActivity in state/sessionActivity.ts).
  const working = chats.filter((chat) => chat.id in live.streams && (chat.botId === bot.id || !!chat.botIds?.includes(bot.id)) && !(chat.botIds && live.speakers[chat.id] && live.speakers[chat.id] !== bot.id));
  if (!working.length) return null;
  return (
    <Section label="Working on">
      <Group>
        {working.map((chat) => {
          const run = runs?.find((one) => one.chatId === chat.id && one.status === "Working");
          const doing = live.intents[chat.id]?.trim() || activityLabel(chatActivity(live, chat.id));
          return (
            <Row key={chat.id} leading={<TurningRing color={accent} />} title={run?.title || chat.title} titleLines={3} subtitle={doing || undefined} subtitleLines={2} chevron
              onPress={() => (run ? router.push({ pathname: "/chat/activity", params: { chatId: chat.id, runId: run.id } }) : leave(() => openChat(chat.id)))} />
          );
        })}
      </Group>
    </Section>
  );
}

/** One chat at a glance: the Main chat, or the one the profile is beside. It follows the chat while the profile is on show, so an open profile keeps up. */
function ChatGlance({ chatId, title, accent }: { chatId: string; title: string; accent: string }) {
  const view = useWatchedChat(chatId);
  const running = useApp((state) => state.running[chatId]);
  const context = useApp((state) => chatContext(state, state.parts.chats?.find((chat) => chat.id === chatId)));
  // The list the chat's own todo pill shows (TodoSheet.tsx).
  const todos = sessionTodos((running ?? (view && latestTurn(undefined, view.messages, view.runs)))?.todos, view?.todos) ?? [];
  const known = !!context && context.limit > 0 && context.current >= 0;
  return (
    <>
      {known && (
        <Section label="Context">
          <Group>
            <ContextRing title={title} accent={accent} percent={contextPercent(context)} used={tokens(context.current)} window={tokens(context.limit)} open={() => router.push({ pathname: "/chat/context", params: { id: chatId } })} />
          </Group>
        </Section>
      )}
      {todos.length > 0 && (
        <Section label="Todos">
          <View style={{ gap: space.xs }}>
            <View style={{ paddingHorizontal: space.xs }}><TodoSummaryLine todos={todos} /></View>
            <TodoList todos={todos.slice(0, TODOS)} />
            {todos.length > TODOS && <Group><Row title={"See all " + todos.length} chevron onPress={() => router.push({ pathname: "/chat/todos", params: { id: chatId } })} /></Group>}
          </View>
        </Section>
      )}
    </>
  );
}

/** Input held over the window this chat really has, both said beside the ring. */
function ContextRing({ title, accent, percent, used, window, open }: { title: string; accent: string; percent: number; used: string; window: string; open: () => void }) {
  const { colors } = useTheme();
  const length = 2 * Math.PI * 32;
  const tone = contextTone(percent);
  return (
    <Tap onPress={open} feel="select" sink={1} hitSlop={0} accessibilityLabel={`Context, ${percent}% used, ${used} of ${window}`} accessibilityHint="Shows what fills the context window"
      style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md }}>
      <View style={{ width: 72, height: 72, alignItems: "center", justifyContent: "center" }}>
        <Svg width={72} height={72} style={{ position: "absolute" }}>
          <Circle cx={36} cy={36} r={32} stroke={colors.sunken} strokeWidth={7} fill="none" />
          {percent > 0 && <Circle cx={36} cy={36} r={32} stroke={tone === "warning" || tone === "danger" ? colors[tone] : accent} strokeWidth={7} fill="none" strokeLinecap="round" strokeDasharray={length} strokeDashoffset={length * (1 - percent / 100)} transform="rotate(-90 36 36)" />}
        </Svg>
        <T variant="subhead" weight="700" maxFontSizeMultiplier={1.2} style={{ fontVariant: ["tabular-nums"] }}>{percent + "%"}</T>
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1, gap: 2 }}>
        <T variant="callout" weight="500" style={{ fontVariant: ["tabular-nums"] }}>{used + " of " + window + " used"}</T>
        <T variant="footnote" color="muted" numberOfLines={2}>{title}</T>
      </View>
    </Tap>
  );
}

/** Subagents and teammates at work for this bot, in any of its chats. */
function Helpers({ bot }: { bot: Bot }) {
  const work = useChildWork();
  const chats = useChats();
  const rows = useMemo(() => {
    const byChat = workersByChat(work, chats);
    return chats.filter((chat) => chat.botId === bot.id).flatMap((chat) => byChat.get(chat.id) ?? []).filter(isWorking);
  }, [work, chats, bot.id]);
  return rows.length ? <HelperRows rows={rows} /> : null;
}

/** Its own component: only these rows are drawn again as the clock ticks. */
function HelperRows({ rows }: { rows: ChildWorkRow[] }) {
  const leave = useLeave();
  const bots = useBots();
  const now = useElapsedClock(true);
  return (
    <Section label="Helpers at work">
      <Group>
        {rows.map((row) => {
          const { status, elapsed } = workerStatusWords(row, now);
          // A task is labeled with its work, anyone else with their name.
          const name = bots.find((one) => one.id === row.workerBotId)?.name ?? row.label;
          const assignment = name === row.label ? row.intent : row.label;
          const last = previewWords(row);
          return (
            <Row key={row.id} leading={<WorkerMark row={row} bots={bots} size={32} />} title={name} value={status + " · " + elapsed}
              subtitle={[assignment, last !== assignment && last].filter(Boolean).join("\n")} subtitleLines={4} chevron onPress={() => leave(() => openWorker(row))} />
          );
        })}
      </Group>
    </Section>
  );
}

const hasReading = (limit: ProviderLimit) => limit.unlimited || limit.percentRemaining !== undefined;

/**
 * The plans on the bot's own computer, the one its model runs on first. They belong to the
 * subscription, not to the bot. Only the computer's owner can read them; an API key has none.
 */
function Plans({ bot, accent }: { bot: Bot; accent: string }) {
  const { items } = useProviderUsage(bot.hostId);
  const settings = useSettings();
  const own = (bot.model ?? settings?.model)?.provider;
  const plans = (items ?? [])
    .filter((plan) => plan.account !== "api-key" && (plan.provider === own || plan.limits.some((limit) => limit.primary || hasReading(limit))))
    .sort((a, b) => Number(b.provider === own) - Number(a.provider === own))
    .slice(0, PLANS);
  if (!plans.length) return null;
  return (
    <Section label="Plan limits">
      <Group>{plans.flatMap((plan) => planRows(plan, accent))}</Group>
    </Section>
  );
}

/** A plan's windows that count every model, else one line that says the reading is unknown. */
function planRows(plan: ProviderUsage, accent: string) {
  const name = plan.plan ?? plan.name ?? plan.provider;
  const all = plan.limits.filter((limit) => !limit.model);
  const windows = all.filter(hasReading).slice(0, WINDOWS);
  const shown = windows.length ? windows : [all.find((limit) => limit.primary) ?? all[0]];
  return shown.map((limit) => <PlanWindow key={plan.provider + ":" + (limit?.id ?? "")} name={name} plan={plan} limit={limit} accent={accent} />);
}

function PlanWindow({ name, plan, limit, accent }: { name: string; plan: ProviderUsage; limit?: ProviderLimit; accent: string }) {
  const { colors } = useTheme();
  const now = Date.now();
  const left = limit?.unlimited ? undefined : limit?.percentRemaining;
  const reset = limit?.resetAt ? resetWords(limit.resetAt, { now }, false) : "";
  const value = limit?.unlimited ? "Unlimited" : left === undefined ? "Unknown" : percentWords(left) + " left";
  const title = limit ? name + " · " + limit.label : name;
  const under = [reset && "Resets " + reset, plan.updatedAt !== undefined && "Updated " + agoWords(plan.updatedAt, now)].filter(Boolean).join(" · ");
  const tone = left === undefined ? "ok" : limitTone(left);
  return (
    <View accessible accessibilityLabel={[title, value, under].filter(Boolean).join(", ")} style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: 6 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: space.sm }}>
        <T variant="callout" weight="500" style={{ flexGrow: 1, flexShrink: 1 }}>{title}</T>
        <T variant="subhead" weight="600" color={left === undefined ? "muted" : "ink"} style={{ fontVariant: ["tabular-nums"] }}>{value}</T>
      </View>
      {/* No bar without a percent, so unknown never looks like empty. */}
      {left !== undefined && (
        <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.sunken, overflow: "hidden" }}>
          <View style={{ width: `${left}%`, minWidth: left > 0 ? 3 : 0, height: 6, borderRadius: 3, backgroundColor: tone === "out" ? colors.danger : tone === "low" ? colors.warning : accent }} />
        </View>
      )}
      {!!under && <T variant="footnote" color="muted">{under}</T>}
    </View>
  );
}

/** What the bot's held menu offers elsewhere (BotMenu in features/home/BotBoard.tsx), with the same permissions. */
function Manage({ bot }: { bot: Bot }) {
  const leave = useLeave();
  const { colors } = useTheme();
  const bots = useBots();
  const member = useMember();
  const canArrange = useCanArrange();
  const canManage = useCan("agents", "manage");
  const canCreate = useCan("agents", "create");
  const canDelete = useCan("agents", "delete");
  const primary = bots[0]?.id === bot.id;
  const stays = primary && !member && !bot.hidden;
  const remove = () =>
    Alert.alert("Delete " + bot.name + "?", "Its chats and history are deleted too.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => leave(() => void attempt(api.deleteBot(bot.id), bot.name + " deleted")) },
    ]);
  const makesPrimary = canManage && !member && !primary;
  if (!canArrange && !makesPrimary && !canCreate && !canDelete) return null;
  return (
    <Section label="Manage">
      <Group>
        {canArrange && <Row leading={<IconTile icon={Pin} color={colors.ink2} />} title="Pinned" toggled={!!bot.pinned} onToggle={(pinned) => void attempt(api.setBotFlags(bot.id, { pinned }))} />}
        {makesPrimary && <Row leading={<IconTile icon={Star} color={colors.ink2} />} title="Make primary" subtitle="Shown first on Home" onPress={() => void attempt(api.makePrimary(bot.id), bot.name + " is first now")} />}
        {canCreate && <Row leading={<IconTile icon={Copy} color={colors.ink2} />} title="Duplicate" onPress={() => void attempt(api.duplicateBot(bot.id), "Bot duplicated")} />}
        {canArrange && <Row leading={<IconTile icon={bot.hidden ? Eye : EyeOff} color={colors.ink2} />} title={bot.hidden ? "Show" : "Hide"} subtitle={stays ? "The primary bot can't be hidden" : undefined} disabled={stays} onPress={() => toggleHidden(bot)} />}
        {canDelete && <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title="Delete bot" tone="danger" disabled={bots.length < 2} onPress={remove} />}
      </Group>
    </Section>
  );
}
