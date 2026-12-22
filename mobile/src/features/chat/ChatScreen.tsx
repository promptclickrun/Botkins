import { useThreadsTabPress } from "./threadsTab";
import { useChangeCounts } from "./useChangeCounts";
import { AgentPage, WorkerLedger, useChatWorkers } from "./workers";
import { foregroundRequests, workersOf } from "./childWork";
import { agentsRailSegment } from "../../../../desktop/src/shared/contextRail";
import { chatHeaderEdges, chatWorkLayout, tabletopCanvas, workSlots } from "@/ui/duoLayout";
import { Sheet } from "@/ui/Screen";
import { NativeTabCount } from "@/ui/windowRegion";
import { fitHeaderWork, workActions, workMenu, workPlacement, type WorkKey, type WorkOverflow } from "./duoActions";
import { DuoBar, useWorkPicker, WorkChoices, WorkSurface } from "./DuoWork";
import { ChatPaneContent } from "../pane/PaneSheet";
import { PullRequestSheet } from "../pane/PullRequestSheet";
import RunActivity from "./RunActivity";
import { TodoBody } from "./TodoSheet";
import { chatPullRequests } from "../pane/pullRequest";
import { ComposerSlot } from "./ComposerSlot";
import { CompactionPill } from "./CompactionPill";
import { isCompactCommand } from "./compactionModel";
import { triggerCompaction, useCompactionPill } from "./compactionStore";
import { randomUUID } from "expo-crypto";
import { canUseChat } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { openPlace } from "@/features/all/open";
import { ChatOptions } from "./ChatOptions";
import { useCanEditTopicChannel } from "./useTopicChannelAccess";
import { ChatGoalSheet, ChatGoalTarget } from "./ChatGoalSheet";
import { type Href, router, Stack, useIsFocused, useLocalSearchParams } from "expo-router";
import { ArrowUpLeft, ChevronDown, ChevronLeft, ChevronRight, Ellipsis, PanelLeft, PanelsTopLeft, Repeat, SquarePen, X } from "lucide-react-native";
import { AgentsButton, BotChatHeader, ChatTitleRow, ThreadBotHeader, TodoButton, type HomeBar } from "./BotChatHeader";
import { ChatViews } from "./ChatViews";
import { type ComponentRef, type ReactNode, type RefObject, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState, findNodeHandle, Keyboard, Platform, ScrollView, type StyleProp, StyleSheet, type TextInput, useWindowDimensions, View, type ViewStyle } from "react-native";
import { BlurTargetView } from "expo-blur";
import { shownText } from "@/ui/shownText";
import { canvasPage, clearedLabel } from "../../../../desktop/src/shared/chatCanvas";
import Svg, { Circle } from "react-native-svg";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { FadeIn, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withRepeat, withSequence, withTiming } from "react-native-reanimated";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { ScrollToTopGuard } from "react-native-screens/experimental";
import type { Bot, ChatContext, ChatSummary, Message, MessagePin, Preferences, Project, QueuedMessage, Run } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { type AvatarState, useBot, useBots, useCan, useCapability, useChat, useChatActivity, useChatAvatarState, useModelsFor, usePart, useSettings, useWatchedChat } from "@/state/hooks";
import { usePickerHost } from "@/features/models/ModelPickerHost";
import { api, attempt, hostView, loadEarlier, primeChat, reactToMessage, startBotThread } from "@/state/link";
import { StopExternalTask } from "@/features/work/StopExternalTask";
import { parseScopedId } from "@/state/unified";
import { ScreenHelp, useScreenAction } from './ScreenHelp';
import { activeFor, visualTurn, useAssist, stopAssist } from '@/state/assist';
import { authorizeAI } from '@/state/aiChoice';
import { detectClientTimeZone } from "@/state/timezones";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { effectiveModel, effortLabel, findModel, modelName } from "@/state/models";
import { AgentChip } from "@/features/projects/AgentChip";
import { agentFor, coordinatorModel, holdMessageModel, messageAgent, projectAgents, projectChatStatus, useAgentPicks } from "@/features/projects/projectChat";
import { type ChatView, chatContext, pendingSends, showToast, useApp } from "@/state/store";
import { byId } from "@/state/byId";
import { trackCommand, trackedLabel } from "../../../../desktop/src/shared/following";
import { call as followingCall, outbox as followingOutbox } from "@/features/today/followingOutbox";
import { usePrefs } from "@/state/prefs";
import { useAppActive } from "@/state/useAppActive";
import { ChatDecisionDepth, PendingResponse, useLiveDecisions } from "@/ui/Decision";
import { frostUnder, rowTop, STRIP } from "@/features/home/strip";
import { contextPercent, contextTone, formatCacheStatus } from "./contextMath";
import { useCacheClock, useCacheVisible } from "./useCacheClock";
import { chatDockRoom, dockGap, isTablet } from "@/ui/shape";
import { AvatarMotion, BackdropLayer, BotAvatar, Button, EmptyState, Group, Frost, Glass, hasGlass, IconButton, LinkBanner, Loading, PhoneMenu, radius, slopFor, space, T, Tap, tint, triggerAccessibilityEscape, useOnShow, useShape, useTextPrompt, useTheme } from "@/ui";
import { VeiledChat } from "@/ui/theme";
import { backdropVeil } from "../../../../desktop/src/shared/backdropVeil";
import { speakText, stopSpeech } from "@/features/voice/tts";
import { endTalk, TalkBar, useTalk } from "../voice/api";
import { useLiveCall } from "../voice/liveCall";
import { GreetingPortrait, VoiceAvatarTransition } from "../voice/VoiceAvatarTransition";
import { VoiceDock } from "../voice/VoiceDock";
import { completions } from "./completion";
import { useChatScreenState } from "./useChatScreenState";
import { type ChatPosition, createChatViewport, restingDockHeight } from "./scroll";
import { ChatPullRequestsSheet, usePullRequestPill } from "./PullRequestCard";
import { QueuedHandoff } from "./IncomingAgentMessage";
import { ChatFeed, type ChatFeedHandle, type ChatFeedProps } from "./ChatFeed";
import { type FeedLook, FeedLookContext, useFeedLook } from "./feedLook";
import { FEED, type FeedRow } from "./feedModel";
import { useFeedItems } from "./useFeedItems";
import { LATEST_TARGET, ScrollToLatest } from "./ScrollToLatest";
import type { SheetHeader } from "./InboxChatSheet";
import { ScrollTimeline } from "./ScrollTimeline";
import type { MobileTimelineAnchor } from "./scrollTimelineModel";
import { GroupFace } from "./bits";
import { ImageGenRow } from "./ImageGenRow"; // Image generation mount
import { arrived, type DraftMention, finishDraftCommand, goalIntent, MAX_MENTIONS, queuedActionLabel, waitingCopies, withBoardQuote } from "./compose";
import { archivesWhenLeft } from "./habits";
import { formatTypingLabel, myPlace, myself, OWNER } from "./people";
import { messagePinKey } from "./messagePins";
import { useMessagePins } from "./useMessagePins";
import { keptUnread } from "./unread";
import { ChatPeopleLook } from "./ChatPeopleLook";
import { openChat as openChatRoute } from "./navigate";
import { archiveChatFromMenu, inChatManageActions, restoreChatFromMenu, threadDestination, type InChatArchiveTarget } from "./chatMenu";
import { regenerateTitle, regenerateTitleAction, useCanRegenerateTitle } from "./titleActions";
import { ChatFindBar } from "./ChatFindBar";
import { clampMatch, closeChatFind, followMatch, findMatches, openChatFind, useChatFind } from "./find";
import { ComposerWithDraft, type ModelPill, type SendOptions, useComposerDraft } from "./Composer";
import { MediaInView } from "./GifMedia";
import { ChangesView } from "./Changes";
import { ContextMeter } from "./ContextMeter";
import { clearThreadTarget, drafts, openFromList, setChatListShown, useChatSplit } from "./split";
import { computerEpoch, holdChat, markWrote, quoteStore, restoreDraft, restoreQuote, setUnsure, useUnsureSends } from "./continuity";
import { RECORDS_ONLY_TEXT, withRailSource } from "./rail";
import { sessionTodos, showTodoPill, todoProgress } from "../../../link-host/session-todos";
import { openTodoSheet } from "./todoSheetOpen";
import { latestTurn } from "./helpers";
import { answerReceiptLabel, isAgentMessage, isAnswerReceipt } from "./agentRailModel";
import { LiveTurn, TurnText } from "./LiveTurn";
// The turn under way: its one action above Ripple, its work above the dots.
import { McpAppViewport } from "./McpAppCard";
import { LiveWork } from "./LiveSegment";
import { EndedNote, KeptNote, McpAppRow, type MessageActions, MessageRow, UserBubble } from "./Messages";
import { ChatDivider, HandoffDivider } from "./TurnRoute";
import { buildMessageReminderInput, formatReminderConfirmation } from "./messageReminder";
import { MessageDates } from "./MessageDates";
import { type FoldHold, FoldRow, WorkerLine } from "./FoldRow";
import { createTimelineRunSelector, isA2uiProtocolPrompt, underWay } from "./turn";
import { ProjectPill, projectActions, runProjectChoice, type Side, SideAnswer } from "./ChatProject";
import { quoteOf, sideQuestionOf } from "./side";
import { useWatchedReasoning } from "./useWatchedReasoning";
import { endSelecting, selectionEnds } from "./selecting";
import { composerOutsideTap } from "./composerOutsideTap";
import { MessageLink, openLink } from "@/ui/LinkHold";
import { pullRequestUrl } from "../../../link-host/pr-url.mjs";
import { summarizeA2uiSurface } from "../../../link-host/a2ui.mjs";
import { usePane } from "../pane/usePane";
import { ScreenCard } from "../pane/ScreenCard";
import { RequestOverlay } from "./RequestOverlay";
import { isSecretField, looksSecret } from "./request/logic";
import { A2uiSurface, LiveCardIds, pendingDecision, pendingPurchase } from "./A2uiSurface";
import { PlanButton, PlanReaderHost } from "./PlanReview";
import { ConnectCard } from "./ConnectCard";
import { readAloudText } from "./readAloudText";
import { starterPrompts } from "./starterPrompts";
import { useFilesMenu } from "@/features/files/menu"; // Files mount

const EMPTY_CHAT: ChatView = { from: 0, total: 0, messages: [], runs: {} };

function TypingDot({ delay, color, reduced }: { delay: number; color: string; reduced: boolean }) {
  const pulse = useSharedValue(reduced ? 0.65 : 0.4);
  useEffect(() => {
    if (reduced) {
      pulse.value = 0.65;
      return;
    }
    pulse.value = withDelay(
      delay,
      withSequence(
        withRepeat(
          withSequence(withTiming(1, { duration: 420 }), withTiming(0.4, { duration: 420 })),
          3,
          false,
        ),
        withTiming(0.65, { duration: 240 }),
      ),
    );
  }, [delay, pulse, reduced]);
  const style = useAnimatedStyle(() => ({
    opacity: pulse.value,
    transform: [{ translateY: reduced ? 0 : (pulse.value - 0.4) * -3 }],
  }));
  return <Animated.View style={[{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: color }, style]} />;
}

function TypingRow({ label }: { label: string }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  return (
    <View
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      accessibilityLabel={label}
      style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
        <TypingDot delay={0} color={colors.muted} reduced={reduced} />
        <TypingDot delay={150} color={colors.muted} reduced={reduced} />
        <TypingDot delay={300} color={colors.muted} reduced={reduced} />
      </View>
      <T variant="caption" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}…
      </T>
    </View>
  );
}

// Outside iOS the guard is a Fragment, so use a View to preserve title layout.
const ChatTitleSlot = Platform.OS === "ios" ? ScrollToTopGuard : View;

// UIKit can give a long title a slot that starts under the glass Back button.
// Keep clearance inside the slot so the text, not the face, yields to the meter.
const nativeChatTitleStyle = {
  flexShrink: 1,
  paddingStart: Platform.OS === "ios" ? space.md : 0,
  paddingEnd: Platform.OS === "ios" ? space.xxl : space.sm,
} as const;

function ChatTitle({ chat, bot, bots, state, model, docked, editChannel }: { editChannel?: () => void; chat: ChatSummary; bot?: Bot; bots: Map<string, Bot>; state: AvatarState; model: string; /** The bot is on the voice dock: the title leaves its face out, so it shows once. */ docked?: boolean }) {
  const { colors } = useTheme();
  const group = !!chat.botIds && chat.botIds.length > 1;
  // A project's own chat is named for its project, whoever answers ("project-chat-v1").
  const name = group || chat.projectChat || chat.topicChannel ? chat.title || "Group chat" : (bot?.name ?? chat.title);
  const status = chat.topicChannel ? (group ? "Lead · " + (bot?.name ?? "Channel") : bot?.name)
    : chat.projectChat ? projectChatStatus(chat, [...bots.values()]) : chat.main ? "Main chat" : (!group && chat.title) || model;
  const body = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, maxWidth: "100%" }}>
      {/* The face of the agent you're with moves (avatarMotion.tsx); the rest of the chat holds still. */}
      {group ? <GroupFace bots={chat.botIds!.slice(0, 2).map((id) => bots.get(id))} size={30} state={state} animated /> : docked ? null : <BotAvatar bot={bot} size={30} state={state} animated />}
      <View style={{ flexShrink: 1 }}>
        <T variant="name" numberOfLines={1}>
          {name}
        </T>
        {!!status && (
          <T variant="caption" color="muted" numberOfLines={1}>
            {status}
          </T>
        )}
      </View>
      {editChannel && <ChevronDown size={15} color={colors.muted} />}
    </View>
  );
  if (editChannel) return (
    <Tap onPress={editChannel} feel="select" accessibilityLabel={"Edit channel, " + name + (status ? ", " + status : "")}
      style={{ minHeight: 44, maxWidth: "100%", justifyContent: "center" }}>{body}</Tap>
  );
  if (group || chat.topicChannel || !bot) return body;
  return (
    <Tap onPress={() => router.push({ pathname: "/bot/[id]", params: { id: bot.id } })} feel="select" sink={0.98} accessibilityLabel={name + (status ? ", " + status : "") + ", bot page"}>
      {body}
    </Tap>
  );
}

function ChatMenu({ chat, bot, bots, started, working, projects, settings, onArchive, onRestore, panes = 0, onPane, simulatorOpen, onNew, editChannel, home, context, onGoal, onViews, onWork, onVisible, todoMenu, onAgents }: {
  todoMenu?: { title: string; open: () => void };
  onAgents?: () => void;
  home?: boolean; context?: ChatContext; panes?: number; onPane?: () => void; simulatorOpen?: () => void;
  onNew?: () => void; editChannel?: () => void; chat: ChatSummary; bot?: Bot; bots: Map<string, Bot>; started: boolean;
  working?: boolean; projects?: Project[]; settings?: Preferences; onArchive: () => void; onRestore: () => void;
  onGoal?: () => void; onViews?: () => void; onWork?: () => void; onVisible?: (visible: boolean) => void;
}) {
  const { colors } = useTheme();
  const project = projects?.find((p) => p.id === chat.projectId);
  const compactionPill = useCompactionPill(chat.id);
  const compacting = compactionPill?.status === "compacting";
  // The people in a chat ("team-people-v1"). Someone invited takes part; renaming, compacting,
  // archiving and the chat's model, project and people are its starter's (and the owner's).
  const multiple = useCapability("project-folders-v1");
  const savesMode = useCapability("project-mode-v1");
  const canShare = useCapability("team-people-v1") && !chat.hostDispatch;
  const canChat = useCan("agents", "chat");
  const teamSize = usePart("team")?.people?.length ?? 0;
  const person = myself(usePart("meta"));
  const place = myPlace(chat, person);
  const mine = place === "manages";
  const manage = useCan("chats", "manage") && mine;
  const remove = useCan("chats", "delete") && mine;
  const invite = useCan("chats", "invite") && mine;
  const canPin = useCan("agents", "chat");
  const canRegenerate = useCanRegenerateTitle(chat, manage);
  const prompt = useTextPrompt();
  const rename = () => prompt.ask({ title: "Rename chat", value: chat.title, onSubmit: (title) => void attempt(api.renameChat(chat.id, title)) });
  const used = context ? contextPercent(context) : undefined;
  const [open, setOpen] = useState(false);
  const cacheNow = useCacheClock(context?.cache, useCacheVisible() && open);
  const cacheSummary = context?.cache ? formatCacheStatus(context.cache, cacheNow) : null;
  const diff = useChangeCounts(project?.id, chat.folder ?? project?.folder);
  const files = useFilesMenu(chat.id); // Files mount
  const toggle = (next: boolean) => { setOpen(next); onVisible?.(next); };
  const actions = [
    ...(project?.folder ? [{ id: "changes", title: "Project changes", subtitle: diff ? diff.added + " lines added · " + diff.removed + " removed" : undefined }] : []),
    ...(onNew ? [{ id: "new", title: "New thread", subtitle: project ? "In " + project.name : bot ? "With " + bot.name : undefined }] : []),
    ...(editChannel ? [{ id: "channel", title: "Edit channel" }] : []),
    ...(!chat.main && canShare && (mine ? teamSize > 1 : place === "invited") ? [{ id: "people", title: invite ? "Invite" : "People in this chat", image: mine ? "person.badge.plus" : "person.2" }] : []),
    // Before the first message the chat can still change its project and mode.
    ...(started || person !== "owner" || chat.main || chat.topicChannel || chat.projectChat ? [] : projectActions({ chat, projects, settings, bots }, multiple)),
    ...(panes > 0 ? [{ id: "pane", title: "Open Studio", image: "sidebar.right" }] : []),
    ...files.actions, // Files mount
    ...(simulatorOpen ? [{ id: "simulator", title: "Device simulator", image: "iphone" }] : []),
    ...(todoMenu ? [{ id: "todos", title: todoMenu.title }] : []),
    ...(onAgents ? [{ id: "agents", title: "Agents" }] : []),
    ...(onGoal ? [{ id: "goal", title: chat.chatGoal ? "Manage goal" : "Start goal" }] : []),
    ...inChatManageActions({ chat, person, started, canChat, canRegenerate, regenerateAction: regenerateTitleAction, working: !!working, compacting }).filter((action) => action.id === "pin" ? canPin : action.id === "delete" ? remove : manage),
  ];
  return (
    <>
    {prompt.node}
    {open && <ChatOptions
      key={JSON.stringify([chat.hostId, chat.id, chat.activeFork])}
      contextSummary={used !== undefined ? "Context · " + used + "% used" + (cacheSummary ? " · " + cacheSummary : "") : undefined}
      main={chat.main}
      started={started}
      actions={actions}
      onViews={onViews ? () => { toggle(false); onViews(); } : undefined}
      onWork={onWork ? () => { toggle(false); onWork(); } : undefined}
      onClose={() => toggle(false)}
      onPick={(action) => {
        toggle(false);
        if (action === "todos") return todoMenu?.open();
        if (action === "agents") return onAgents?.();
        if (action === "goal") return onGoal?.();
        if (action === "threads") {
          const split = useChatSplit.getState();
          if (!home && split.active && split.id === chat.id) return setChatListShown(true);
          return openPlace("chats");
        }
        if (runProjectChoice(chat, action, savesMode)) return;
        if (action === "context") return void router.push({ pathname: "/chat/context", params: { id: chat.id } });
        if (action === "pane") return void onPane?.();
        if (files.run(action)) return; // Files mount
        if (action === "simulator") return void simulatorOpen?.();
        if (action === "find") return void openChatFind(chat.id);
        if (action === "clearCanvas") return void attempt(api.changeMainFork(chat.id, "clear", undefined, chat.activeFork));
        if (action === "people") return void router.push({ pathname: "/chat/people", params: { id: chat.id } });
        if (action.startsWith("changes") && project) router.push(("/chat/changes?id=" + encodeURIComponent(project.id) + "&chatId=" + encodeURIComponent(chat.id)) as Href);
        else if (action === "new") onNew?.();
        else if (action === "channel") editChannel?.();
        else if (action === "pin") void attempt(api.setChatFlags(chat.id, { pinned: !chat.pinned }), chat.pinned ? "Unpinned" : "Pinned");
        else if (action === "rename") rename();
        else if (action === regenerateTitleAction.id) regenerateTitle(chat.id);
        else if (action === "reset") void attempt(api.changeMainFork(chat.id, "reset", undefined, chat.activeFork));
        else if (action === "compact") {
          if (working || compacting) return;
          void triggerCompaction(chat.id, () => api.compact(chat.id), { busy: !!working });
        }
        else if (action === "archive") onArchive();
        else if (action === "restore") onRestore();
      }}
    />}
    <Tap onPress={() => toggle(true)} hitSlop={slopFor(44)} accessibilityRole="button" accessibilityLabel={"Chat options" + (used !== undefined ? ", context " + used + "% used" : "")}>
      <View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
        <Ellipsis size={22} color={colors.ink} strokeWidth={2.2} />
        {used !== undefined && <ContextRing size={36} percent={used} style={{ position: "absolute", left: 4, top: 4 }} />}
      </View>
    </Tap>
    </>
  );
}

/** The chat's context window as a ring: a quiet track, and an arc for the share in use, tinted by how full it is. */
function ContextRing({ size, percent, style }: { size: number; percent: number; style?: StyleProp<ViewStyle> }) {
  const { colors } = useTheme();
  const stroke = 3;
  const r = (size - stroke) / 2;
  const length = 2 * Math.PI * r;
  return (
    <View pointerEvents="none" style={style}>
      <Svg width={size} height={size}>
        <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors.line} strokeWidth={stroke} fill="none" />
        {percent > 0 && (
          <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors[contextTone(percent)]} strokeWidth={stroke} fill="none" strokeLinecap="round" strokeDasharray={length} strokeDashoffset={length * (1 - Math.max(0.04, percent / 100))} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
        )}
      </Svg>
    </View>
  );
}

function RoutineBanner({ chat }: { chat: ChatSummary }) {
  const { colors } = useTheme();
  const routine = chat.schedules?.find((schedule) => schedule.routine);
  if (!routine) return null;
  return (
    <Tap
      onPress={() => router.push({ pathname: "/routine/[id]", params: { id: chat.id } })}
      feel="select"
      sink={0.98}
      accessibilityLabel={"Routine, " + (routine.name ?? chat.title)}
      style={{ marginHorizontal: space.lg, marginBottom: space.sm, minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.infoSoft }}
    >
      <Repeat size={16} color={colors.info} strokeWidth={2.4} />
      <T variant="subhead" weight="600" color="info" numberOfLines={1} style={{ flex: 1 }}>
        {routine.name ?? "Routine"}
      </T>
      <ChevronRight size={16} color={colors.info} strokeWidth={2.4} />
    </Tap>
  );
}

/** Messages waiting for the turn under way. Matches desktop: "Steer now" when live steering can take it, "Interrupt & send" when it must stop the active turn first, else "Send now". */
function Queued({ chatId, items, steerable, working, bots, calledBotId }: { chatId: string; items: QueuedMessage[]; steerable: boolean; working: boolean; bots: Map<string, Bot>; calledBotId?: string }) {
  const { colors } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const { height } = useWindowDimensions();
  const cards = items.some(item => item.from || item.handoffFrom);
  return (
    <ScrollView horizontal={!cards} style={cards ? { maxHeight: height * 0.4 } : undefined} showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.sm }}>
      {items.map((item) => {
        const label = isA2uiProtocolPrompt({ role: "user", text: item.text }) ? "Card response" : isAnswerReceipt({ role: "user", text: item.text }) ? answerReceiptLabel(item) : item.text;
        const actionLabel = queuedActionLabel(working, steerable, item);
        const inner = (
          <>
            <T variant="subhead" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }} accessibilityLabel={"Queued: " + label}>
              {item.from || item.handoffFrom ? "Queued" : label}
            </T>
            <Tap onPress={() => void attempt(api.sendNow(chatId, item.id))} feel="select" hitSlop={{ top: 4, bottom: 4 }} accessibilityLabel={actionLabel} style={{ height: 40, justifyContent: "center", paddingLeft: space.md, paddingRight: space.xs }}>
              <T variant="footnote" weight="700" color="accentText">
                {actionLabel}
              </T>
            </Tap>
            {working && steerable && !item.text.startsWith("/") && !item.steerFailed && (
              <Tap onPress={() => void attempt(api.sendNow(chatId, item.id, { mode: "interrupt" }))} feel="select" hitSlop={{ top: 4, bottom: 4 }} accessibilityLabel="Interrupt and send" style={{ height: 40, justifyContent: "center", paddingHorizontal: space.xs }}>
                <T variant="footnote" weight="600" color="ink2">
                  Interrupt
                </T>
              </Tap>
            )}
            <Tap onPress={() => void attempt(api.unqueue(chatId, item.id))} feel="select" hitSlop={{ top: 4, bottom: 4, right: 4 }} accessibilityLabel="Remove from queue" style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}>
              <X size={15} color={colors.muted} strokeWidth={2.4} />
            </Tap>
          </>
        );
        if (item.from || item.handoffFrom) return <View key={item.id}>
          <QueuedHandoff item={item} chatId={chatId} bots={bots} calledBotId={calledBotId} />
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>{inner}</View>
        </View>;
        if (hasBackdrop) {
          return (
            <Glass key={item.id} style={{ height: 40, maxWidth: 300, flexDirection: "row", alignItems: "center", paddingLeft: space.md, borderRadius: radius.pill, overflow: "hidden" }}>
              {inner}
            </Glass>
          );
        }
        return (
          <View key={item.id} style={{ height: 40, maxWidth: 300, flexDirection: "row", alignItems: "center", paddingLeft: space.md, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line }}>
            {inner}
          </View>
        );
      })}
    </ScrollView>
  );
}

function Hello({ chat, bot, bots, projects, settings, onPick, canChooseProject }: {
  chat: ChatSummary; bot?: Bot; bots: Map<string, Bot>; projects?: Project[]; settings?: Preferences;
  onPick?: (text: string) => void; canChooseProject: boolean;
}) {
  const { colors } = useTheme();
  const group = !!chat.botIds && chat.botIds.length > 1;
  return (
    <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentContainerStyle={{ flexGrow: 1, justifyContent: "center", alignItems: "center", padding: space.xl }}>
      <Animated.View entering={FadeIn.duration(260).reduceMotion(ReduceMotion.System)} style={{ width: "100%", maxWidth: 460, alignItems: "center", gap: space.lg }}>
        {group ? <GroupFace bots={chat.botIds!.slice(0, 2).map(id => bots.get(id))} size={96} still /> : (
          <GreetingPortrait><BotAvatar bot={bot} size={96} state="idle" /></GreetingPortrait>
        )}
        <T variant="title2" center accessibilityRole="header">
          {chat.main && bot ? "Hi, I’m " + bot.name + "." : group || chat.topicChannel || chat.projectChat ? chat.title || "Group chat" : bot?.name ?? chat.title}
        </T>
        {chat.main && <T center color="muted">What can I help you with?</T>}
        {chat.topicChannel && (
          <View style={{ gap: space.sm }}>
            {!!chat.topicChannel.purpose && <T center>{chat.topicChannel.purpose}</T>}
            <T center variant="subhead" color="muted">
              {group ? "Mention one or more agents with @, or @everyone. " + (bot?.name ?? "The Lead") + " answers when it’s unclear who should help." : (bot?.name ?? "Your agent") + " replies here."}
            </T>
          </View>
        )}
        {onPick && !chat.topicChannel && (
          <Group style={{ width: "100%" }}>
            {starterPrompts(group ? undefined : bot).map(starter => (
              <Tap key={starter} onPress={() => onPick(starter)} hitSlop={0} sink={1} feel="select"
                accessibilityLabel={starter} accessibilityHint="Adds this idea to your draft"
                style={{ minHeight: 52, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg }}>
                <T variant="callout" style={{ flex: 1 }}>{starter}</T>
                <ArrowUpLeft size={18} color={colors.muted} />
              </Tap>
            ))}
          </Group>
        )}
        {canChooseProject && <ProjectPill chat={chat} projects={projects} settings={settings} bots={bots} />}
      </Animated.View>
    </ScrollView>
  );
}

/** How long the list must stay unchanged after a reply finishes before it is shown from its beginning. */
const SETTLE_MS = 350;
const NO_MATCHES: string[] = [];

type RowProps = {
  chatId: string;
  group: boolean;
  bot?: Bot;
  bots: Map<string, Bot>;
  sendText: (text: string) => void;
  draftText: (text: string) => void;
  messageActions: MessageActions;
  openPanel: (id: string) => void;
  openChat: (id: string) => void;
};
/** Brief soft backdrop behind a jumped-to non-bubble row that fades out cleanly and unmounts when cleared. */
function RowHighlightBackdrop({ seq }: { seq: number }) {
  const { colors } = useTheme();
  const still = !!useReducedMotion();
  const opacity = useSharedValue(still ? 0.75 : 0.9);

  useEffect(() => {
    if (still) {
      opacity.value = 0.75;
      return;
    }
    opacity.value = 0.9;
    opacity.value = withDelay(240, withTiming(0, { duration: 1200 }));
  }, [seq, still, opacity]);

  const animStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          top: -6,
          // The row's own space under it (FEED.GAP) is not part of what is lit.
          bottom: FEED.GAP - 6,
          left: -8,
          right: -8,
          borderRadius: radius.lg,
          backgroundColor: colors.accentSoft,
        },
        animStyle,
      ]}
    />
  );
}

/**
 * One row of the list. It is drawn again only when its item is another object or what it is handed
 * changed (ChatFeed.tsx), and it follows two things of its own, each a plain value: whether it is
 * on screen (for the rows that move or stream) and whether it was just jumped to.
 */
const TimelineRow = memo(function TimelineRow({ item, chatId, group, bot, bots, sendText, draftText, messageActions, openPanel, openChat, holdFold, viewport, active, replyRef, continues }: RowProps & {
  item: FeedRow;
  continues?: boolean;
  holdFold: FoldHold;
  viewport: ReturnType<typeof createChatViewport>;
  active: boolean;
  replyRef?: RefObject<ComponentRef<typeof View> | null>;
}) {
  const inView = useStore(viewport.rows, (rows) => active && rows.has(item.key));
  const highlightSeq = useStore(viewport.highlight, (h) => (h?.key === item.key ? h.seq : 0));
  const { timestamps } = useFeedLook();
  const isUserBubble =
    item.kind === "message" &&
    item.message.role === "user" &&
    !isAgentMessage(item.message) &&
    !item.receipt &&
    !isAnswerReceipt(item.message);
  const row = item.kind === "pending" ? (
    // Sent from this phone and not in the chat's page yet.
    <UserBubble id={item.message.clientMessageId} message={item.message} index={-1} timestamps={timestamps} media={NO_MEDIA} />
  ) : item.kind === "message" ? (
    <MessageRow replyRef={replyRef} item={item} chatId={chatId} group={group} bots={bots} onSend={sendText} onDraft={draftText} onOpenChat={openChat} actions={messageActions} holdFold={holdFold} continues={continues} highlightSeq={isUserBubble ? highlightSeq : 0} />
  ) : item.kind === "text" ? (
    <TurnText chatId={chatId} item={item} />
  ) : item.kind === "screen" ? (
    <ScreenCard chatId={chatId} panel={item.panel} inView={inView} onOpen={() => openPanel(item.panel.id)} />
  ) : item.kind === "image" ? (
    // Image generation mount: one row per picture a bot made, keyed by its id (ImageGenRow.tsx).
    <ImageGenRow item={item} inView={inView} />
  ) : item.kind === "call" ? (
    <ChatDivider text={item.text} live={item.live} />
  ) : item.kind === "ended" ? (
    <EndedNote run={item.run} ending={item.ending} retry={item.retry} lined={item.lined} />
  ) : item.kind === "handoff" ? (
    <HandoffDivider step={item.step} />
  ) : item.kind === "kept" ? (
    <KeptNote line={item.line} />
  ) : item.kind === "mcp-app" ? (
    <McpAppRow chatId={chatId} item={item} actions={messageActions} />
  ) : item.kind === "work-alert" ? (
    <WorkerLine chatId={chatId} runId={item.runId} row={item.row} />
  ) : item.kind === "fold" ? (
    // Work display: a finished turn with no reply, its quiet line on its own row (FoldRow.tsx).
    <FoldRow chatId={chatId} item={item} hold={holdFold} />
  ) : (
    <LiveTurn chatId={chatId} bot={bot} group={group} bots={bots} item={item} />
  );
  return (
    <>
      {!isUserBubble && highlightSeq > 0 && <RowHighlightBackdrop seq={highlightSeq} />}
      <MediaInView.Provider value={inView}>{row}</MediaInView.Provider>
    </>
  );
});
const NO_MEDIA: never[] = [];

/** Keep text and legacy turn marks at the list that orders them with messages and steps. */
function ChatTimelineList({ chatId, view, pending, runPart, streaming, ripple, background, group, bot, bots, chatBotId, projectChat, at, pin, finishJump, feed, position, setPosition, resumeLatest, followLatest, sendText, draftText, messageActions, openPanel, openChat, emptyView, room, viewport, dismissRail }: RowProps & {
  ripple?: ChatFeedProps["ripple"];
  /** Say above Ripple how much runs in the background (not on Duo, whose Touch Bar counts the agents). */
  background: boolean;
  dismissRail: RefObject<(() => void) | null>;
  /** Which rows are on screen: the screen reads it too, to show the capsule only while the island is away. */
  viewport: ReturnType<typeof createChatViewport>;
  view: ChatView;
  pending: (Message & { clientMessageId: string })[];
  runPart?: Run | null;
  streaming: boolean;
  /** The chat's own bot and whether it is a project's chat: its rows read them from the list (feedLook.ts). */
  chatBotId?: string;
  projectChat: boolean;
  at?: string;
  pin?: MessagePin;
  finishJump: () => void;
  feed: RefObject<ChatFeedHandle | null>;
  position: ChatPosition;
  setPosition: (position: ChatPosition) => void;
  /** Re-engage following latest content after the person finishes scrolling back to the bottom, without forcing a scroll jump. */
  resumeLatest: () => void;
  followLatest: (animated?: boolean) => void;
  emptyView?: ReactNode;
  /**
   * What floats over the list's ends: the see-through bar and banners at the top, the message box at
   * the bottom. `dock` is the resting bottom inset (without the scroll-up-only status line);
   * `bottom` includes the status line when visible so overlays clear it.
   */
  room: { top: number; dock: number; bottom: number };
}) {
  const { type } = useTheme();
  const { fontScale } = useWindowDimensions();
  // The newest message is out of view: the button that goes back to it shows.
  const { latest } = viewport;
  const awayNow = useStore(latest.controls, state => state.away);
  const showLatest = useStore(latest.controls, state => state.showLatest);
  const edges = useRef(room);
  useEffect(() => {
    edges.current = room;
  });
  const latestReply = useRef<ComponentRef<typeof View>>(null);
  // A fold that opens or closes keeps its line where it was tapped (ChatFeed.tsx).
  const holdFold = useCallback<FoldHold>((place) => feed.current?.holdFold(place), [feed]);

  // The chat in the order things happened (turn.ts), oldest first: steps, thinking and text in
  // place, a steer or an answer where it came, and how a turn ended when it didn't finish. Built a
  // stretch at a time, so a row that didn't change is the same object and isn't drawn again (useFeedItems.ts).
  const summary = useChat(chatId);
  const findQuery = useChatFind((state) => (state.chatId === chatId ? state.query : ""));
  const marker = summary?.activeFork === view.activeFork ? summary?.canvasClear : undefined;
  const [revealed, reveal] = useState<number>();
  const target = pin?.index ?? (at !== undefined && /^\d{1,7}$/.test(at) ? Number(at) : undefined);
  const inspecting = marker && target !== undefined && target < marker.before;
  useEffect(() => { if (inspecting) reveal(marker.at); }, [inspecting, marker?.at]);
  const clear = findQuery || inspecting || revealed === marker?.at ? undefined : marker;
  const canvas = useMemo(() => {
    if (!clear || clear.before <= view.from) return view;
    const { messages, from } = canvasPage(view.messages, view.from, clear.before);
    return { ...view, messages, from };
  }, [view, clear?.before]);
  const rowsOf = useFeedItems({ chatId, view: canvas, runPart, streaming, group, pending, statusInFooter: !!ripple });
  const data = rowsOf.items;
  const liveThinking = rowsOf.prefs.work !== "off" && rowsOf.prefs.showThinking !== false;
  // What every row needs from the chat's settings and the chat itself, read once here (feedLook.ts).
  const chatLook = useChatPrefs(useShallow((prefs) => ({ rich: true, markdown: prefs.markdown, timestamps: prefs.timestamps, highlight: prefs.highlight, wrapCode: prefs.wrapCode, usageLine: prefs.usageLine, showModelUsed: prefs.showModelUsed })));
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const me = myself(usePart("meta"));
  const look = useMemo<FeedLook>(() => ({ ...chatLook, agentMessages, agentBubbleColor, me, chatBotId, projectChat }), [chatLook, agentMessages, agentBubbleColor, me, chatBotId, projectChat]);
  const { timestamps } = chatLook;

  // Going to one message: earlier pages are loaded until it is there, then the list scrolls to it.
  const still = useReducedMotion();
  const pageAttempt = useRef({ from: -1, tries: 0 });
  useEffect(() => {
    viewport.clearHighlight();
    if (target !== undefined) pageAttempt.current = { from: -1, tries: 0 };
  }, [chatId, target, pin?.fork, viewport]);
  const from = view.from;
  const loadingEarlier = !!view.loadingEarlier;
  // Looked for only while there is somewhere to go: a chat at rest doesn't read its rows for it.
  const targetKey = useMemo(() => (target === undefined ? undefined : data.find(item => item.kind === "message" && item.index === target
    && (pin?.time === undefined || item.message.time === pin.time))?.key), [target, pin?.time, data]);
  useEffect(() => {
    if (target === undefined || loadingEarlier || (pin && pin.fork !== view.activeFork)) return;
    if (from > target) {
      // Keep paging while making progress, even when the pin is thousands of messages back.
      const last = pageAttempt.current;
      pageAttempt.current = { from, tries: from === last.from ? last.tries + 1 : 1 };
      if (pageAttempt.current.tries <= 3) {
        void loadEarlier(chatId);
        return;
      }
    }
    if (!targetKey) {
      if (pin) showToast("Couldn't find this pinned message");
      finishJump();
      return;
    }
    // Let the newly loaded rows reach the list before asking it to center one.
    const timer = setTimeout(() => {
      latest.jumpToMessage();
      setPosition("history");
      if (pin) viewport.flashHighlight(targetKey);
      feed.current?.toRow(targetKey, 0.5, { animated: !still });
      finishJump();
    }, 300);
    return () => clearTimeout(timer);
  }, [target, pin, from, loadingEarlier, targetKey, view.activeFork, chatId, feed, latest, viewport, setPosition, still, finishJump]);

  // "Show beginning of completed response": once a reply this phone saw under way has finished and
  // is drawn, the list scrolls once so the reply's top is at the top of the view (completion.ts has
  // the rules). Each change waits a moment again, so a refresh right after the reply lands first.
  const completionPosition = useChatPrefs((prefs) => prefs.completionPosition);
  const onShow = useOnShow();
  const turnLive = streaming || !!underWay(runPart);
  const inFront = useWatchedReasoning(chatId, onShow && turnLive && liveThinking);
  useLayoutEffect(() => {
    if (turnLive && position === "completion") followLatest();
  }, [turnLive, position, followLatest]);
  const liveRow = rowsOf.live;
  useEffect(() => {
    const step = completions.check(chatId, {
      mode: completionPosition,
      running: runPart,
      messages: view.messages,
      from: view.from,
      runs: view.runs,
      visible: onShow && inFront,
      // Read while the reply streams (completion.ts keeps it with the run): a reply that lands all at once moves the list too.
      following: position !== "history",
      drawn: !turnLive && !liveRow,
    });
    if (step.kind !== "jump") return;
    if (position === "history" || pending.length) {
      completions.done(chatId, step.runId);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const key = "m" + step.index;
      const land = (replyTop?: number) => {
        if (cancelled) return;
        completions.done(chatId, step.runId);
        // At the latest position, a short reply and the activity beneath it can fit together.
        // Scrolling to that reply alone would put its activity under the composer.
        const where = feed.current?.where();
        if (replyTop !== undefined && where && where.height > 0 && replyTop - where.fromEnd >= where.top + edges.current.top) {
          followLatest();
          return;
        }
        // Its top at the top of what shows, clear of the bar and banners over the list (room.top).
        if (!feed.current?.toRow(key, 0, { offset: edges.current.top, animated: !still })) return;
        latest.jumpToMessage();
        setPosition("completion");
      };
      if (step.index === view.from + view.messages.length - 1 && latestReply.current) {
        latestReply.current.measureInWindow((_x, top, _width, height) => land(height > 0 ? top : undefined));
      } else land();
    }, SETTLE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [view, runPart, liveRow, completionPosition, onShow, inFront, position, turnLive, pending.length, chatId, still, feed, latest, setPosition, followLatest]);

  // Find in chat (find.ts): the rows that hold the words, newest first, and the one shown. Nothing is read while the bar is closed.
  const findAt = useChatFind((state) => state.at);
  const found = useMemo(() => (findQuery.trim() ? findMatches(data, findQuery).reverse() : NO_MATCHES), [data, findQuery]);
  useEffect(() => {
    const now = useChatFind.getState();
    if (now.chatId !== chatId) return;
    const at = clampMatch(found.length, now.at);
    if (now.count !== found.length || now.at !== at) useChatFind.setState({ count: found.length, at });
  }, [found.length, chatId]);
  const foundKey = found[clampMatch(found.length, findAt)];
  // Only a new match moves the list: rows that change while a reply streams don't pull it back.
  // No match forgets the last one, so the same match found again scrolls and flashes again (followMatch).
  const shownMatch = useRef<string | undefined>(undefined);
  useEffect(() => {
    const next = followMatch(shownMatch.current, foundKey);
    shownMatch.current = next.shown;
    if (!next.move || !foundKey) return;
    if (!feed.current?.toRow(foundKey, 0.5, { animated: !still })) return;
    latest.jumpToMessage();
    setPosition("history");
    viewport.flashHighlight(foundKey);
  }, [foundKey, feed, latest, setPosition, viewport, still]);
  // Leaving the chat closes its find bar.
  useEffect(() => () => {
    if (useChatFind.getState().chatId === chatId) closeChatFind();
  }, [chatId]);
  const jumpToTimelineAnchor = useCallback((anchor: MobileTimelineAnchor) => {
    // A little above the middle, so the turn's reply shows under its message.
    if (!feed.current?.toRow(anchor.itemKey, 0.4, { animated: !still })) return;
    latest.jumpToMessage();
    setPosition("history");
    viewport.flashHighlight(anchor.itemKey);
  }, [feed, latest, viewport, setPosition, still]);
  const onPosition = useCallback((next: ChatPosition) => (next === "latest" ? resumeLatest() : setPosition(next)), [resumeLatest, setPosition]);
  const onEarlier = useCallback(() => void loadEarlier(chatId), [chatId]);
  // What a row is handed stays the same from one render to the next (see "Row props" in AGENTS.md):
  // this function is the same until one of them changes, and only then are the mounted rows asked again.
  const live = onShow && inFront;
  const renderRow = useCallback((item: FeedRow, continues: boolean) => (
    <TimelineRow item={item} chatId={chatId} group={group} bot={bot} bots={bots} sendText={sendText}
      draftText={draftText} messageActions={messageActions} openPanel={openPanel} openChat={openChat} holdFold={holdFold} viewport={viewport} continues={continues}
      replyRef={item.kind === "message" && item.latest && item.message.role === "assistant" ? latestReply : undefined}
      active={live && (item.kind === "screen" || item.kind === "live" || (item.kind === "image" && item.status === "working") || (item.kind === "fold" && !!item.live)
        || item.kind === "mcp-app"
        || (item.kind === "text" && /MEDIA:/i.test(item.text))
        || ((item.kind === "message" || item.kind === "pending") && (!!item.message.attachments?.length || /MEDIA:/i.test(item.message.text))))} />
  ), [chatId, group, bot, bots, sendText, draftText, messageActions, openPanel, openChat, holdFold, viewport, live]);
  // The footer reads the growing thought directly so streaming it never redraws the list.
  const work = useCallback((dots: ReactNode) => <LiveWork chatId={chatId} ripple={dots} background={background} status={rowsOf.status} writing={rowsOf.writing} />, [chatId, background, rowsOf.status, rowsOf.writing]);
  if (emptyView) return emptyView;
  const transcript = (
    <View style={{ flex: 1 }} {...selectionEnds} onTouchStartCapture={() => dismissRail.current?.()}>
      <FeedLookContext.Provider value={look}>
        <ChatFeed
          key={chatId}
          ref={feed}
          rows={rowsOf.rows}
          ripple={ripple}
          work={work}
          renderRow={renderRow}
          me={me}
          viewport={viewport}
          room={room}
          position={position}
          onPosition={onPosition}
          earlier={from > (clear?.before ?? 0)}
          cleared={clear && from <= clear.before ? { label: clearedLabel(clear.at), show: () => void attempt(api.changeMainFork(chatId, "show", undefined, view.activeFork)) } : undefined}
          loadingEarlier={loadingEarlier}
          onEarlier={onEarlier}
          jumping={target !== undefined}
          // A turn's activity line is one line of this type: while it fits its row, the row's height is known.
          activityLine={(type.subhead.lineHeight ?? 0) * fontScale}
        />
      </FeedLookContext.Provider>
      {/* Keep the scrubber stable when the arrow fades in or out during a drag. */}
      <ScrollTimeline
        chatId={chatId}
        data={data}
        viewport={viewport}
        top={room.top}
        bottom={room.bottom + LATEST_TARGET}
        atLatest={!awayNow && position === "latest"}
        onJump={jumpToTimelineAnchor}
      />
      <ScrollToLatest
        bottom={room.bottom + space.sm}
        shown={showLatest}
        onPress={() => followLatest(!still)}
      />
    </View>
  );
  return <MessageDates active={timestamps && onShow && inFront}>{transcript}</MessageDates>;
}

/**
 * `pane` shows the chat beside the Chats list (two panes, see split.ts) instead of on its own page:
 * it draws its own bar, and `onLeave` takes the place of going back.
 */
function ChatScreenScreen({ pane: paneId, panePin, onLeave: leavePane, onList, listShown, beside, compact, covered, onWork, bar, onOpen, sheet }: ChatScreenProps) {
  const { colors, dark } = useTheme();
  // `board` pins a Today card to the composer, for the first message (discussBoardItem in open.ts).
  // `at` lands on one message (its place in the whole chat, from 0): Open chat on an artifact.
  const params = useLocalSearchParams<{ id: string; draft?: string; board?: string; at?: string; pin?: string }>();
  const chatId = paneId ?? params.id;
  const target = useChatSplit(state => paneId && !bar && state.target?.id === paneId ? state.target : undefined);
  const { draft, board, at } = paneId ? target ?? {} : params;
  const requestedPin = paneId ? panePin : params.pin;
  const finishJump = useCallback(() => {
    if (paneId) clearThreadTarget(paneId, "at");
    else router.setParams({ at: undefined, pin: undefined });
  }, [paneId]);
  const shape = useShape();
  const leave = () => (leavePane ? leavePane() : router.back());
  const openChat = useCallback((id: string) => {
    if (onOpen) return onOpen(id);
    if (paneId && !byId(useApp.getState().parts.chats, id)?.main) return openFromList(id);
    openChatRoute(id);
  }, [onOpen, paneId]);
  const { width: screenWidth, height: windowHeight, insets } = shape.viewport;
  const screenHeight = sheet?.height ?? windowHeight;
  // The request overlay shares the chat's keyboard-adjusted viewport.
  const keyboardUp = useKeyboardState((state) => state.isVisible);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const visibleChatHeight = Math.max(240, screenHeight - (keyboardUp ? keyboardHeight : insets.bottom) - insets.top - 120);
  const returnToRequest = useRef<string | undefined>(undefined);
  const requestSource = useRef<ComponentRef<typeof View>>(null);
  const ledgerMaxHeight = Math.max(88, Math.min(280, Math.round(visibleChatHeight * 0.42)));
  const chat = useChat(chatId);
  const planHost = useApp(state => chat?.hostId ?? state.pairing?.serverId);
  const context = useApp((state) => chatContext(state, chat));
  const { forChat, setPin, loaded: phonePinsLoaded } = useMessagePins();
  const pins = useMemo(() => chat && forChat(chat), [chat, forChat]);
  const destinationPin = requestedPin ? pins?.find(one => messagePinKey(one) === requestedPin) : undefined;
  useEffect(() => {
    if (requestedPin && chat && phonePinsLoaded && !destinationPin) {
      showToast("This message is no longer pinned");
      finishJump();
    }
  }, [requestedPin, chat, destinationPin, finishJump, phonePinsLoaded]);
  const focused = useIsFocused() && !covered;
  useEffect(() => { if (covered) Keyboard.dismiss(); }, [covered]);
  useEffect(()=>{
    if(focused && chat && planHost && useAssist.getState().active && !activeFor(planHost,chatId,chat.botId))stopAssist();
  },[focused,planHost,chatId,chat?.botId]);
  const [viewsOpen, setViewsOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const dismissRail = useRef<(() => void) | null>(null);
  const [goalChat, setGoalChat] = useState<string>();
  useEffect(() => { if (!focused || goalChat !== chatId) setGoalChat(undefined); }, [focused, chatId, goalChat]);
  const chatFiles = useFilesMenu(chatId);
  useEffect(() => { if (!focused) setViewsOpen(false); }, [focused]);
  const view = useWatchedChat(chatId, focused);
  const pending = useSyncExternalStore(pendingSends.subscribe, () => pendingSends.rows(chatId));
  const bot = useBot(chat?.botId);
  const allBots = useBots();
  const bots = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots]);
  const settings = useSettings();
  // The chat's own computer's models: its providers run the turn (the unified view shows several computers).
  const { value: models } = useModelsFor(chat?.hostId);
  const state = useChatActivity(chatId);
  const streaming = useApp((state) => Object.hasOwn(state.parts.live?.streams ?? {}, chatId));
  // The chat's run part: the turn under way, or its newest turn when that ended without a reply.
  const selectRun = useMemo(createTimelineRunSelector, [chatId]);
  const runPart = useApp((state) => selectRun(state.running[chatId]));
  const turnRun = underWay(runPart);
  const liveRequests = useApp((state) => state.parts.live?.requests);
  const requests = useMemo(() => liveRequests?.filter((request) => request.chatId === chatId) ?? [], [liveRequests, chatId]);
  const queued = useApp((state) => state.parts.live?.queued[chatId]);
  const steerable = useApp((state) => !!state.parts.live?.steerable?.[chatId]);
  const working = streaming || !!turnRun;
  const [viewport] = useState(createChatViewport);
  useEffect(() => () => viewport.dispose(), [viewport]);
  const group = !!chat?.topicChannel || (!!chat?.botIds && chat.botIds.length > 1);
  const access = useWorkAccess();
  const canEditChannel = useCanEditTopicChannel(chat);
  // A reply from the computer may arrive after a swipe or a tab change.
  const starting = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { starting.current = null; }, [chatId, focused]);
  const picker = usePickerHost(chat?.hostId);
  const canChat = sheet?.chat ?? picker.access.chat;
  const online = useApp(state => state.synced && !state.pendingBaselines?.includes(chat?.hostId ?? state.pairing?.serverId ?? "") && (state.unified && chat?.hostId
    ? state.unifiedHosts.some(host => host.id === chat.hostId && host.included && host.state === "online")
    : state.link === "online"));
  const shown = useOnShow();
  const foreground = useAppActive(focused && shown && (sheet?.live ?? true));
  const [windowFocused, setWindowFocused] = useState(true);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const blur = AppState.addEventListener("blur", () => setWindowFocused(false));
    const focus = AppState.addEventListener("focus", () => setWindowFocused(true));
    return () => { blur.remove(); focus.remove(); };
  }, []);
  const meta = usePart("meta");
  const sendCaps = picker.access.capabilities;
  const stopTarget = pending.at(-1);
  const pendingStop = stopTarget?.stopOnSend && sendCaps?.includes("stop-submission-v1") ? stopTarget.clientMessageId : undefined;
  const stopEpoch = computerEpoch();
  const stopComposer = (id?: string) => {
    if (stopEpoch !== computerEpoch()) return;
    if (!id) return void attempt(api.stop(chatId));
    void attempt(pendingSends.stop(chatId, id, async clientMessageId => {
      if (stopEpoch === computerEpoch()) return api.stop(chatId, { clientMessageId });
    }));
  };
  const member = picker.access.member;
  const openGoal = canChat && !member && picker.access.capabilities?.includes("chat-goal-v1") && (chat?.canGoal || chat?.chatGoal)
    ? () => { Keyboard.dismiss(); setGoalChat(chatId); } : undefined;
  const showingGoal = !!openGoal && goalChat === chatId;
  // Own live decisions outside the virtualized transcript, even before the first reply.
  const cards = useMemo(() => (turnRun?.a2uiSurfaces ?? []).filter(surface =>
    !surface.hostPlan && (!member || (surface.allowMembers && !pendingPurchase(surface))) && pendingDecision(surface))
    .map(surface => ({ surface, id: `${pendingPurchase(surface) ? "purchase" : "surface"}:${surface.surfaceId}` })), [turnRun?.a2uiSurfaces, member]);
  const managed = useMemo(() => canChat && cards.length ? new Set(cards.map(card => card.surface.surfaceId)) : null, [cards, canChat]);
  const connects = useMemo(() => member ? [] : (turnRun?.connects ?? []).filter(c => c.status === "needed"), [member, turnRun?.connects]);
  const launchers = useMemo(() => [
    ...requests.map(r => {
      const privateFields = r.kind === "secure" || (r.kind === "question" && looksSecret(r.title, r.label)) ||
        (r.kind === "form" && Object.entries(r.schema?.properties ?? {}).some(([key, field]) => isSecretField(key, field)));
      return { id: r.id, botId: r.botId, title: privateFields ? "Secure input" : shownText(r.title) };
    }),
    ...cards.map(({ surface, id }) => ({ id, botId: surface.ownerBotId ?? chat?.botId ?? "", title: pendingPurchase(surface) ? "Purchase confirmation" : shownText(summarizeA2uiSurface(surface).lines[0] || "Request") })),
    ...connects.map(c => ({ id: `connect:${c.id}`, botId: chat?.botId ?? "", title: `Connect ${shownText(c.name)}` })),
  ], [requests, cards, connects, chat?.botId]);
  // A worker's question remains tappable. It must not auto-open over an unrelated turn.
  const requestWorkers = useApp(state => requests.length ? state.parts.childWork : undefined);
  const routedRequests = useMemo(() => foregroundRequests(requests, workersOf(requestWorkers, chatId, chat)),
    [requests, requestWorkers, chatId, chat?.main, chat?.activeFork]);
  const decisions = useMemo(() => [...routedRequests, ...cards, ...connects.map(c => ({ id: `connect:${c.id}` }))], [routedRequests, cards, connects]);
  const { active: openRequest, show: setOpenRequest, setDepth, covered: decisionOpen } = useLiveDecisions(chatId,
    foreground && online && picker.live && !!view && !!chat && canChat && !viewsOpen && !!liveRequests, decisions, windowFocused);
  const connect = connects.find(c => `connect:${c.id}` === openRequest);
  useLayoutEffect(() => {
    if (!showingGoal) return;
    setDepth(n => n + 1);
    return () => setDepth(n => n - 1);
  }, [showingGoal, setDepth]);
  const canControl = useCan("chats", "control");
  const canVoice = useCan("chats", "voice");
  const canFork = useCan("chats", "create");

  // Unfolding on a chat that came from the Chats list: it goes back beside the list, still chosen.
  // Only while this page is in front: with a sheet over it, going back would close the sheet.
  const splitActive = useChatSplit((split) => split.active);
  useEffect(() => {
    if (paneId || !splitActive || !focused || useChatSplit.getState().pushed !== chatId) return;
    useChatSplit.setState({ id: chatId, pin: requestedPin, pushed: null, target: at || board ? { id: chatId, at, board } : undefined });
    if (router.canGoBack()) router.back();
  }, [paneId, splitActive, focused, chatId, requestedPin, at, board]);
  useEffect(() => {
    if (paneId) return;
    return () => {
      if (useChatSplit.getState().pushed === chatId) useChatSplit.setState({ pushed: null });
    };
  }, [paneId, chatId]);
  // A draft goes with the chat between the pane and its own page (folding or unfolding the phone).
  const { store: draftStore, hasText } = useComposerDraft(chatId);
  const setText = draftStore.setState;
  const headerAvatarState = useChatAvatarState(chatId, {
    failed: !!runPart && (runPart.status === "Needs you" || runPart.status === "Interrupted" || runPart.status === "Stopped"),
    idleSince: view?.messages?.length ? chat?.time : undefined,
    composerTyping: hasText,
  });
  const [pinnedId, setPinnedId] = useState(board);
  useLayoutEffect(() => {
    if (!draft) return;
    setText(draft);
    if (paneId) clearThreadTarget(paneId, "draft");
    else router.setParams({ draft: undefined });
  }, [draft, setText, paneId]);
  useEffect(() => {
    if (board) setPinnedId(board);
  }, [board]);
  const pinned = usePart("board")?.find((item) => item.id === pinnedId);
  const liveTyping = useApp((state) => (chatId ? state.parts.live?.typing?.[chatId] : undefined));
  const typingLabel = formatTypingLabel(liveTyping, myself(meta));
  const boardMentions = !!meta?.capabilities.includes("board-mentions-v1");
  const unpin = () => {
    setPinnedId(undefined);
    if (board && paneId) clearThreadTarget(paneId, "board");
    else if (board) router.setParams({ board: undefined });
  };
  // Only while the chat isn't in the list: it is loading until the computer says it's gone, and blank on an unfocused page.
  const missing = useChatScreenState(chatId, !focused);
  // A message being replied to (Reply in its menu): it goes with the next message as a quote.
  const quotes = useMemo(() => quoteStore(chatId), [chatId]);
  const quote = useStore(quotes);
  const setQuote = quotes.setState;
  // The latest side question (/btw, /ask) and its answer, shown beside the chat and never in it.
  const [side, setSide] = useState<Side | null>(null);
  const projects = usePart("projects");
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const outsideTap = useMemo(() => composerOutsideTap(input), [input]);
  const feed = useRef<ChatFeedHandle>(null);
  const revealPlan = useCallback((top: number, bottom: number) => feed.current?.holdFold({ was: top, top, bottom }), []);
  // An automatic completion jump lasts one turn. An intentional scroll into history lasts until
  // the person returns to the latest content or sends a message.
  const [position, setPosition] = useState<ChatPosition>("latest");
  const resumeLatest = useCallback(() => {
    viewport.latest.followLatest();
    setPosition("latest");
  }, [viewport]);
  const followLatest = useCallback((animated = false) => {
    resumeLatest();
    feed.current?.toEnd(animated);
  }, [resumeLatest]);
  // Opening a chat wakes its bot up and marks it read.
  useEffect(() => {
    if (chatId) api.warmChat(chatId).catch(() => {});
  }, [chatId]);
  // Leaving a chat nobody wrote in archives it (archivesWhenLeft in habits.ts), so chats that were
  // only opened don't pile up. Only when the person really left it: a layout change that makes this
  // screen again holds the chat through (continuity.ts). Read then, from the store as it is then.
  useEffect(() => {
    if (!chatId) return;
    return holdChat(chatId, () => {
      const now = useApp.getState();
      const live = now.parts.live;
      const kept = drafts.get(chatId);
      const left = {
        messages: now.chats[chatId]?.messages.length ?? 0,
        working: !!underWay(now.running[chatId]) || (!!live && chatId in live.streams),
        waiting: live?.queued[chatId]?.length ?? 0,
        draft: [kept?.text, kept?.quote].filter(Boolean).join("\n"),
        attached: (kept?.files?.length ?? 0) + (kept?.refs?.length ?? 0) + (kept?.mentions?.length ?? 0),
      };
      if (archivesWhenLeft(now.parts.chats?.find((item) => item.id === chatId), left)) api.setChatFlags(chatId, { archived: true }).catch(() => {});
    });
  }, [chatId]);
  const unread = !!chat?.unread && !isRoutineChat(chat) && (!sheet || sheet.live);
  useEffect(() => {
    if (foreground && chatId && unread && !keptUnread.has(chatId)) api.setChatFlags(chatId, { unread: false }).catch(() => {});
  }, [foreground, chatId, unread]);
  // Marked unread from a message's drawer: kept so until the chat is left.
  useEffect(() => () => void keptUnread.delete(chatId), [chatId]);

  // A project's own chat ("project-chat-v1"): the person picks the agent, and its model, for each message.
  const projectChat = !!chat?.projectChat;
  const screenAction = useScreenAction(
    focused && canChat && chat && planHost && !member && !chat.botIds?.length && !projectChat && !chat.hostDispatch &&
    !chat.archived && !chat.panelId && !chat.invited?.length && (chat.createdBy ?? OWNER) === OWNER && picker.access.capabilities?.includes('screenAssist')
      ? { host: planHost, chatId, botId: chat.botId } : undefined,
  );
  const chatProject = projectChat ? projects?.find((item) => item.id === chat?.projectId) : undefined;
  const agents = useMemo(() => projectAgents(allBots, settings, chatProject), [allBots, settings, chatProject]);
  const agentPick = useAgentPicks((state) => state.picks[chatId]);
  const pickAgent = useAgentPicks((state) => state.pick);
  // The project's coordinator answers by default ("project-coordinator-v1"), on its own model and thinking.
  const coordinatorOn = useCapability("project-coordinator-v1");
  const coordinator = coordinatorOn ? chatProject?.coordinator : undefined;
  const agentBot = projectChat && chat ? agentFor(chat, agents, agentPick?.botId, coordinator?.botId) : undefined;
  const nextAgent = projectChat ? messageAgent(agentBot?.id, agentPick) : undefined;
  const coordinatorChoice = coordinatorModel(coordinator, agentBot?.id, effectiveModel(picker.settings, agentBot));
  const choice = projectChat ? nextAgent?.model ?? coordinatorChoice ?? effectiveModel(picker.settings, agentBot) : effectiveModel(picker.settings, bot, chat);
  const info = models ? findModel(models, choice) : undefined;
  const model: ModelPill = {
    provider: choice?.provider ?? info?.provider,
    name: modelName(choice, models),
    effort: choice?.reasoningEffort ? effortLabel(choice.reasoningEffort) : undefined,
  };

  // The helpers of the chat's newest turn, above the composer.
  const newest = runPart ?? (view && latestTurn(undefined, view.messages, view.runs));

  const todos = sessionTodos(newest?.todos, view?.todos) ?? [];
  const hasTodos = showTodoPill(todos, newest?.status);
  const progress = canChat && todos.length ? todoProgress(todos) : undefined;

  const clearSentDraft = (fromComposer: boolean) => {
    if (fromComposer) input.current?.clear();
    setText("");
    if (fromComposer && !useChatPrefs.getState().keepKeyboardOpenAfterSend) input.current?.blur();
  };
  const askSide = (command: string, question: string) => {
    if (!question) {
      showToast("Enter a side question after /" + command + ".", "error");
      return false;
    }
    if (side && !side.answer && !side.error) {
      showToast("Your previous side question is still running.", "error");
      return false;
    }
    clearSentDraft(true);
    setSide({ question });
    const finish = (result: Omit<Side, "question">) => setSide((current) => (current?.question === question ? { question, ...result } : current));
    api.sideQuestion(chatId, question).then(
      (answer) => finish({ answer }),
      (error: unknown) => finish({ error: error instanceof Error ? error.message : "Couldn't answer that." }),
    );
    return true;
  };
  /** `fromComposer`: what the person wrote, so a pinned card and a quote go with it. A reply's own buttons send plain text. */
  const send = (value: string, options?: SendOptions, fromComposer = true, mentions: DraftMention[] = []): Promise<boolean> => {
    const screen = chat && planHost && activeFor(planHost,chatId,chat.botId);
    if (fromComposer && screen) {
      if(!value.trim() || options?.attachments?.length || options?.refs?.length || pinned || quote || mentions.length || value.startsWith('/')) {
        showToast('Send a screen question by itself, or end screen help first.','error');
        return Promise.resolve(false);
      }
      return visualTurn(screen,value.trim()).then(()=>{clearSentDraft(true);return true;},error=>{showToast(error?.message || 'The screen is unavailable.','error');return false;});
    }
    if (planHost && choice && !useApp.getState().hostedDemo) {
      return authorizeAI(planHost,[choice.provider??info?.provider,choice.model,choice.source].filter(Boolean).join(' / '),'chat')
        .then(ok=>ok && sendNormal(value,options,fromComposer,mentions));
    }
    return sendNormal(value,options,fromComposer,mentions);
  };
  const sendNormal = (value:string,options?:SendOptions,fromComposer=true,mentions:DraftMention[]=[]):Promise<boolean> => {
    const typed = value.trim() ? value : "";
    // Expand picked pull requests into links without moving them in the prompt.
    const composed = withRailSource(typed, fromComposer ? options?.refs : undefined, options?.promptTags);
    if (fromComposer && /^\/plan(?:\s|$)/i.test(composed) && !picker.access.capabilities?.includes("chat-plan-v1")) {
      showToast("Update Botkins on your computer to use plan mode.", "error");
      return Promise.resolve(false);
    }
    const intent = fromComposer && goalIntent(composed);
    if (intent && openGoal) {
      if (options?.attachments?.length || options?.mentions?.length || pinned || quote) {
        showToast("Send attachments and quoted messages separately from /goal.", "error");
        return Promise.resolve(false);
      }
      if (intent === "manage") {
        clearSentDraft(true);
        openGoal();
        return Promise.resolve(true);
      }
      if (intent === "pause" || intent === "resume") {
        const goal = chat?.chatGoal;
        if (!goal) { showToast("This chat has no goal.", "error"); return Promise.resolve(false); }
        return attempt(api.changeChatGoal(chatId, { action: intent, expected: goal.revision }).then(() => true))
          .then(finishDraftCommand(draftStore, value, () => clearSentDraft(true)));
      }
    }
    if (options?.attachments?.length && (sideQuestionOf(composed) || isCompactCommand(composed) || (chat?.main && /^\/(?:new|clear)$/i.test(composed)))) {
      showToast("Send attachments separately from this command.", "error");
      return Promise.resolve(false);
    }
    // "/btw" and "/ask" are answered beside the chat, also while the bot works.
    const asked = fromComposer && chatId ? sideQuestionOf(composed) : null;
    if (asked) return Promise.resolve(askSide(asked.command, asked.question));
    // In a Main chat "/new" and "/clear" clear its context in place; the Main chat stays the same chat.
    if (chat?.main && fromComposer && /^\/(?:new|clear)$/.test(composed.toLowerCase())) {
      return attempt(api.changeMainFork(chatId, "reset", undefined, chat.activeFork))
        .then(finishDraftCommand(draftStore, value, () => clearSentDraft(true)));
    }
    // "/compact" runs compaction out-of-band without appending a chat message bubble.
    if (fromComposer && chatId && isCompactCommand(composed)) {
      clearSentDraft(true);
      const trimmed = composed.trim();
      const agent = projectChat ? messageAgent(agentBot?.id, agentPick) : undefined;
      const useSend = trimmed.toLowerCase() !== "/compact" || !!agent;
      return triggerCompaction(
        chatId,
        () => (useSend ? api.send(chatId, trimmed, { ...(agent && { agent }) }) : api.compact(chatId)),
        { busy: working },
      );
    }
    const card = fromComposer ? pinned : undefined;
    const quoted = fromComposer ? quote : "";
    const files = options?.attachments?.length ?? 0;
    if ((!composed && !files && !card && !options?.mentions?.length) || !chatId) return Promise.resolve(false);
    // The computer wants some words with a file, so files sent alone get a plain line.
    let message = composed || (files === 1 ? "See the attached file." : files ? "See the attached files." : options?.mentions?.length ? RECORDS_ONLY_TEXT : "");
    let sent: Omit<SendOptions, "command"> | undefined = options
      ? {
          ...(options.mentions ? { mentions: options.mentions } : {}),
          ...(options.promptTags ? { promptTags: options.promptTags } : {}),
          ...(options.attachments ? { attachments: options.attachments } : {}),
          ...(options.quote ? { quote: options.quote } : {}),
        }
      : undefined;
    // A pinned Today card goes with the first message: as a mention where the computer takes one,
    // else as a quote at the top of the text, so the bot always gets it and the chat shows it.
    if (card) {
      if (boardMentions) {
        message ||= "Let's talk about this.";
        sent = { ...sent, mentions: [{ kind: "board" as const, id: card.id }, ...(sent?.mentions ?? [])].slice(0, MAX_MENTIONS) };
      } else message = withBoardQuote(card, message);
      unpin();
    }
    if (quoted) {
      sent = { ...sent, quote: quoted };
      setQuote("");
    }
    clearSentDraft(fromComposer);
    markWrote(chatId);
    followLatest();
    const clientMessageId = randomUUID();
    const withIds = sendCaps?.includes("client-message-id-v1");
    const before = { length: view?.total ?? chat?.count ?? 0, waiting: waitingCopies(message, queued), clientMessageId: withIds ? clientMessageId : undefined };
    const agent = projectChat ? messageAgent(agentBot?.id, agentPick) : undefined;
    const bubble = { role: "user" as const, text: message, clientMessageId, time: Date.now(), attachments: sent?.attachments, quote: quoted, ...(agent && { agent }),
      stopOnSend: !!withIds && !working && fromComposer,
      promptTags: sent?.promptTags,
      mentions: card && boardMentions ? [{ kind: "board" as const, id: card.id, label: card.title, body: card.body, board: card.kind }, ...mentions].slice(0, MAX_MENTIONS) : mentions };
    const legacy = withIds ? undefined : { from: before.length, queued: new Set(queued?.map(q => q.id)) };
    const delivery = options?.delivery ?? useChatPrefs.getState().busyDelivery ?? "steer";
    // Resolve the destination chat's host owner identity before attaching client time zone.
    const destHostId = parseScopedId(chatId)?.hostId ?? useApp.getState().pairing?.serverId;
    const destOwner = destHostId ? hostView(destHostId).parts.meta?.you?.kind === "owner" : false;
    const clientTz = destOwner ? detectClientTimeZone() : undefined;
    const epoch = computerEpoch();
    return pendingSends.send(chatId, bubble, () => api.send(chatId, message, {
      ...sent, ...(withIds && { clientMessageId }), delivery, ...(agent && { agent }), ...(clientTz && { tz: clientTz }),
    }), legacy).then(
      () => {
        // A model picked in a project chat is for that one message: the next goes to the agent's default.
        if (agent?.model && epoch === computerEpoch()) pickAgent(chatId, { model: undefined });
        return true;
      },
      (error: unknown) => {
        if (epoch !== computerEpoch()) return false;
        // The computer can take a message and its answer still be lost on the way back. Then the
        // message is in the chat (or waiting its turn), and putting the draft back would show it twice.
        const now = useApp.getState();
        if (arrived(message, before, now.chats[chatId], now.parts.live?.queued[chatId])) return true;
        if (card) setPinnedId(card.id);
        if (quoted) restoreQuote(chatId, quoted);
        // Into the chat's one draft, on whichever screen shows it now (a fold can make it again).
        restoreDraft(chatId, typed);
        // It can also arrive a moment after the failure: the draft is taken out again then (below).
        setUnsure(chatId, { text: typed, message, before, quote: quoted });
        showToast(error instanceof Error ? error.message : "Couldn't send that.", "error");
        return false;
      },
    );
  };
  // A draft put back after a send that seemed to fail, while it is still as it was put back.
  // Kept per chat, so a late arrival is still taken out after a layout change makes this screen again.
  const unsure = useUnsureSends((all) => all[chatId]);
  const stillRestored = useStore(draftStore, text => !!unsure && text === unsure.text);
  const landed = !!unsure && arrived(unsure.message, unsure.before, view, queued);
  useEffect(() => {
    if (!unsure) return;
    if (!stillRestored) setUnsure(chatId, null);
    else if (landed) {
      setUnsure(chatId, null);
      setText("");
      if (unsure.quote && quotes.getState() === unsure.quote) setQuote("");
    }
  }, [chatId, unsure, stillRestored, landed, setText, quotes, setQuote]);
  // Stable row callbacks let the feed reuse messages when the computer sends new work.
  const latest = useRef({ send });
  useEffect(() => {
    latest.current = { send };
  });
  // A reply's own buttons send plain text; a pinned card waits for the person's message.
  const sendText = useCallback((value: string) => void latest.current.send(value, undefined, false), []);
  // A custom view hands over text: it goes after what is already written, for the person to read and send.
  const draftText = useCallback((value: string) => setText((current) => (current.trim() ? current.replace(/\s+$/, "") + "\n" + value : value)), [setText]);
  // The side pane a bot opened beside this chat: its sheet opens when a bot asks, and text a view in it hands over lands in the message box.
  const workEnabled = shape.duo && canChat && !chat?.hostDispatch;
  const tabletWork = !shape.duo && canChat && !chat?.hostDispatch && isTablet({
    width: screenWidth, height: windowHeight, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && Platform.isPad,
  });
  // UIKit can keep the same navigation controller when a fold moves the bar to another edge.
  // Reattach only its buttons. A readiness event belongs to the display that installed them.
  const barLayout = [screenWidth, windowHeight, shape.rail, shape.pose].join("/");
  const [readyLayout, setReadyLayout] = useState<string>();
  const reportBar = useCallback((ready: boolean) => {
    setReadyLayout(previous => ready ? barLayout : previous === barLayout ? undefined : previous);
  }, [barLayout]);
  const [work, setWork] = useState<{ chat: string; key: WorkKey; panel?: string }>();
  const closeWork = useCallback(() => {
    if (work?.chat === chatId && work.key === "panes") void api.sidePane(chatId, "closed").catch(() => {});
    setWork(undefined);
  }, [chatId, work]);
  useThreadsTabPress(() => {
    if (!onList) return;
    setViewsOpen(false);
    if (work) closeWork();
  });
  const showPanel = useCallback((panel?: string) => {
    setWork(previous => panel ? { chat: chatId, key: "panes", panel } : previous?.key === "panes" ? undefined : previous);
  }, [chatId]);
  const pane = usePane(chatId, draftText, workEnabled ? showPanel : undefined);
  const [workWidth, setWorkWidth] = useState(0);
  const [agentSummary, setAgentSummary] = useState<AgentSummary>();
  const agentCount = agentSummary?.chatId === chatId ? agentSummary.count : undefined;
  const openAgentsRef = useRef<(() => void) | null>(null);
  const [hasAgentsRail, setHasAgentsRail] = useState(false);
  const panelAgents = workEnabled || tabletWork;
  const showPulls = meta?.you?.kind !== "member" && meta?.capabilities.includes("pr-panel-v1");
  const openMessageLink = useCallback((url: string) => {
    const target = showPulls && pullRequestUrl(url);
    if (target) router.push({ pathname: "/chat/pane", params: { chatId, pull: target.url } });
    else openLink(url);
  }, [chatId, showPulls]);
  // What a held message's drawer offers (MessageSheet.tsx). A group chat can't be forked. A
  // reaction is sent as soon as it is tapped.
  const reactionsOn = useCapability("message-reactions-v1");
  const canRemind = useCan("routines", "create");
  // The owner's private Following up rows: absent for a member, an older computer, or while it is off.
  const following = usePart("improvement");
  const selfDestructOn = useCapability("routine-self-destruct-v1");
  const fork = view?.activeFork;
  const pinsByIndex = useMemo(() => new Map(pins?.filter(pin => pin.fork === fork).map(pin => [pin.index, pin])), [pins, fork]);
  const isPinned = useCallback((index: number, time?: number) => {
    const pin = pinsByIndex.get(index);
    return !!pin && (pin.time === undefined || pin.time === time);
  }, [pinsByIndex]);
  const me = myself(meta);
  const messageActions = useMemo<MessageActions>(
    () => ({
      canVoice,
      onReact: canChat && reactionsOn ? (index, time, emoji) => void attempt(reactToMessage(chatId, index, time ?? null, emoji)) : undefined,
      // The chat stays unread while it is open (it would be read again at once); leaving it and coming back reads it.
      onMarkUnread: canChat ? () => {
        keptUnread.add(chatId);
        void attempt(api.setChatFlags(chatId, { unread: true }), "Marked unread");
      } : undefined,
      onPin: chat ? (index, message) => {
        const add = !isPinned(index, message.time);
        const preview = message.text.trim() || message.attachments?.[0]?.name || message.actionCard?.title || "Message";
        const pin = { index, time: message.time, fork, preview: preview.slice(0, 240), pinnedAt: Date.now() };
        void attempt(setPin(chat, pin, add), add ? "Message pinned" : "Message unpinned");
      } : undefined,
      isPinned,
      actor: me === OWNER ? "owner" : "member:" + me,
      onEdit: canChat ? (value) => {
        setText(current => current ? current + "\n\n" + value : value);
        input.current?.focus();
      } : undefined,
      onReply: canChat ? (value) => {
        setQuote(quoteOf(value));
        input.current?.focus();
      } : undefined,
      onRemind:
        canRemind && chat
          ? async (message, when) => {
              const payload = buildMessageReminderInput({
                chat,
                message,
                when,
                botId: message.botId ?? chat.botId,
                deleteAfterRun: selfDestructOn,
              });
              await api.createRoutine(payload);
              showToast(formatReminderConfirmation(when.date, when.time), "success");
            }
          : undefined,
      remindAutoDelete: selfDestructOn,
      // Track this: one private Goals > Following up row, on a computer with Following up on (the owner's only).
      // Queued on the phone first, so an offline Track this reaches this same computer later, once.
      onTrack:
        following && !group && chat
          ? (message) => {
              if (typeof message.time !== "number") return;
              const cmd = trackCommand(following, { botId: chat.botId, chatId, messageTime: message.time, text: message.text, now: Date.now() });
              void followingOutbox
                .send(following.hostId, followingCall, cmd)
                .then((result) => {
                  const said = trackedLabel(result, followingOutbox.storage);
                  showToast(said.text, said.ok ? "success" : "error");
                })
                .catch((e) => showToast(e instanceof Error ? e.message : String(e), "error"));
            }
          : undefined,
      onFork: group || !canFork ? undefined : index => void attempt(api.forkChat(chatId, index)).then(id => id && openChat(id)),
      busy: working,
    }),
    [group, chat, meta?.you, me, chatId, working, paneId, canChat, canVoice, canFork, reactionsOn, canRemind, selfDestructOn, setPin, isPinned, fork, following],
  );
  const pick = (starter: string) => {
    draftText(starter);
    input.current?.focus();
  };
  const archiving = useRef(false);
  const archiveTarget: InChatArchiveTarget = bar
    ? { kind: "home" }
    : paneId
      ? {
          kind: "pane",
          open: openChat,
        }
      : {
          kind: "route",
          replace: (id) => router.replace({ pathname: "/chat/[id]", params: { id } }),
        };
  const archive = async () => {
    if (!chat || archiving.current) return;
    archiving.current = true;
    try {
      await archiveChatFromMenu(chat, {
        setChatFlags: (id, flags) => api.setChatFlags(id, flags),
        mainChat: (botId) => api.mainChat(botId),
        primeChat: (id) => primeChat(id, { withReply: true }),
        notify: showToast,
        leave,
        target: archiveTarget,
      });
    } finally {
      archiving.current = false;
    }
  };
  const restore = async () => {
    if (!chat || archiving.current) return;
    archiving.current = true;
    try {
      await restoreChatFromMenu(chat, {
        setChatFlags: (id, flags) => api.setChatFlags(id, flags),
        notify: showToast,
      });
    } finally {
      archiving.current = false;
    }
  };

  // With "Read replies aloud" on, each reply that arrives while the chat is open is read, in order.
  const readAloud = useChatPrefs((prefs) => prefs.readAloud) && canVoice;
  const heard = useRef<string | null>(null);
  const lastMessage = view?.messages[view.messages.length - 1];
  const lastKey = view && lastMessage ? "m" + (view.from + view.messages.length - 1) : "";
  useEffect(() => {
    if (!view) return;
    const before = heard.current;
    heard.current = lastKey;
    // What was already there when the chat opened isn't read.
    if (before === null || before === lastKey) return;
    // A talk by turns reads its replies itself (voice/talk.ts), so they aren't read twice.
    if (useTalk.getState().chatId === chatId) return;
    if (readAloud && lastMessage?.role === "assistant" && lastMessage.text) speakText(chatId + ":" + lastKey, readAloudText(lastMessage), { queue: true, quiet: true, botId: lastMessage.botId ?? chat?.botId });
  }, [view, lastKey, lastMessage, readAloud, chatId, chat?.botId]);
  // Leaving the chat ends what is being read, and a talk in this chat.
  useEffect(
    () => () => {
      if (useTalk.getState().chatId === chatId) endTalk();
      stopSpeech();
      endSelecting();
    },
    [chatId],
  );

  // Live voice in this chat takes the message box's place as the voice dock, until the person types.
  const calling = useLiveCall(state => !!state.call);
  const talking = useTalk(state => state.phase !== "off");
  const docked = useLiveCall((state) => state.call?.chatId === chatId && !state.call.typing);
  // The dock's keyboard button puts the message box back with the keyboard up.
  const typingInCall = useLiveCall((state) => state.call?.chatId === chatId && state.call.typing);
  useEffect(() => {
    if (typingInCall && focused) input.current?.focus();
  }, [typingInCall, focused]);

  // The composer rides the keyboard; with the keyboard down it clears the home indicator.
  const keyboard = useReanimatedKeyboardAnimation();
  // The room under the message box: the tab bar's for a chat in a tab, the home indicator's on a page (chatDockRoom has why).
  const bottomInset = chatDockRoom({ bottom: insets.bottom, tabRoom: shape.tabRoom, pane: !!paneId, nativeTabInset: Platform.OS === "ios" && !Platform.isPad && !shape.phoneDock, pad: space.sm, rail: shape.duo && !!shape.rail });
  const spacer = useAnimatedStyle(() => ({ height: Math.max(Math.abs(keyboard.height.value), bottomInset) }));
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  // Work display: on a colourful backdrop in dark mode, an even veil behind the chat and lighter quiet colours on it (backdropVeil.ts).
  const veil = backdropVeil(backdrop, dark);
  const [paneBar, setPaneBar] = useState(0);
  const [banners, setBanners] = useState(0);
  const bannerOffset = useSharedValue(0);
  const followHeader = useAnimatedStyle(() => ({ transform: [{ translateY: bannerOffset.value * STRIP.face }] }));
  const [dock, setDock] = useState(0);
  const [slotDock, setSlotDock] = useState(0);
  const [composerDock, setComposerDock] = useState(0);
  const [frostDock, setFrostDock] = useState(0);
  const pullMessages = canChat && !docked && !chat?.hostDispatch && showPulls ? view?.messages : undefined;
  const pullPill = usePullRequestPill(chatId, workEnabled ? undefined : pullMessages);
  const pulls = useMemo(() => chatPullRequests(workEnabled ? pullMessages : undefined), [workEnabled, pullMessages]);
  const box = { width: screenWidth, height: windowHeight, insets, shape };
  const tabs = useContext(NativeTabCount);
  const slots = shape.hasWorkRail ? workSlots(windowHeight, tabs) : 0;
  const placement = workPlacement({
    duo: workEnabled, tablet: tabletWork, active: focused && shown && !docked,
    sheet: !!sheet, rail: slots > 0, ready: readyLayout === barLayout,
  });
  const actions = workEnabled ? workActions({
    todos: hasTodos ? progress?.fraction : undefined,
    panes: pane.tabs, agents: agentCount, activity: working ? "" : undefined,
    pulls: pulls.length, queued: canControl ? queued?.length ?? 0 : 0,
  }) : [];
  const { buttons, choices } = workMenu(actions, slots, placement.native);
  const currentWork = work?.chat === chatId && (work.key === "todos" ? !!progress
    : work.key === "more" ? choices.length > 0
    : work.key === "agents" ? panelAgents && !!agentCount
    : actions.some(a => a.key === work.key)) ? work : undefined;
  const selected = currentWork?.key;
  useLayoutEffect(() => {
    if (!onWork || !selected) return;
    onWork(chatId);
    return () => onWork(null);
  }, [onWork, selected, chatId]);
  useEffect(() => {
    if (work && !currentWork) setWork(undefined);
  }, [work, currentWork]);
  const pickWork = useWorkPicker({
    focused, pane, selected, close: closeWork, select: key => setWork({ chat: chatId, key }),
    agents: panelAgents ? (agentCount ? "panel" : undefined) : hasAgentsRail ? () => openAgentsRef.current?.() : undefined,
  });
  // A pane that replaces Threads already owns the full safe width before onLayout catches up.
  const safeWidth = Math.max(0, screenWidth - insets.left - insets.right);
  const wideWork = !shape.duo && !sheet && workWidth >= 720 && windowHeight >= 500;
  const openTodos = () => {
    dismissRail.current?.();
    if (shape.duo || wideWork || selected === "todos") pickWork("todos");
    else openTodoSheet({ chatId, send: sendText });
  };
  const todoButton = placement.header && progress && hasTodos && (!shape.duo || workEnabled) ? { progress, onPress: openTodos, expanded: selected === "todos" } : undefined;
  const agentsButton = placement.agents && agentCount ? {
    expanded: selected === "agents", spoken: agentSummary?.spoken, waiting: agentSummary?.waiting,
    onPress: () => { dismissRail.current?.(); pickWork("agents"); },
  } : undefined;
  const widePanel = wideWork && (selected === "todos" || (tabletWork && selected === "agents"));
  const workLayout = widePanel
    ? { kind: "wide" as const, width: workWidth - 326, gap: 0 }
    : beside ? { kind: "sheet" as const, width: workWidth, gap: 0 }
    : chatWorkLayout(box, shape.duo ? safeWidth : workWidth || safeWidth, !!selected);
  const table = !sheet && shape.duo && workLayout.kind === "table" ? shape.fold : null;
  const workBody = selected === "todos" ? <TodoBody chatId={chatId} close={closeWork} send={sendText} />
    : selected === "panes" ? <ChatPaneContent embedded chatId={chatId} wanted={currentWork?.panel} select={showPanel} close={closeWork} />
    : selected === "activity" ? <RunActivity key={turnRun?.id ?? chatId} target={{ chatId, runId: turnRun?.id }} />
    : selected === "agents" ? <Sheet title="Agents"><AgentPage chatId={chatId} close={closeWork} /></Sheet>
    : selected === "queue" && queued && canControl ? <Sheet title="Queued messages"><Queued chatId={chatId} items={queued} bots={bots} calledBotId={chat?.botId} steerable={steerable} working={working} /></Sheet>
    : selected === "pr" && pulls.length === 1 ? <PullRequestSheet key={pulls[0]} url={pulls[0]!} />
    : selected === "pr" && currentWork?.panel && pulls.includes(currentWork.panel) ? <PullRequestSheet key={currentWork.panel} url={currentWork.panel} />
    : selected === "pr" ? <ChatPullRequestsSheet chatId={chatId} select={panel => setWork({ chat: chatId, key: "pr", panel })} />
    : selected === "more" ? <WorkChoices actions={choices} pick={pickWork} /> : null;
  const showWork = focused && !(onWork && beside) && !openRequest && !optionsOpen && !showingGoal && !docked;
  const workSurface = workBody && showWork ? <WorkSurface box={box} modal={!!sheet || workLayout.kind === "sheet"} close={closeWork}>{workBody}</WorkSurface> : null;
  // A reply or a tool can finish before the turn. Only the turn owns the working bubble.
  const turnWaits = routedRequests.some(request => !request.detached);
  const showingTurn = working && online && !chat?.waitingForOwner && !turnWaits;
  const chatUncovered = !decisionOpen && !optionsOpen && !showingGoal && !viewsOpen
    && !(workSurface && (sheet || workLayout.kind === "sheet"));
  const chatVisible = foreground && windowFocused && chatUncovered;
  const [pillHeight, setPillHeight] = useState(44);
  const [titleRowWidth, setTitleRowWidth] = useState(0);
  const individual = !!bot && !group && !projectChat;
  const corners = chatHeaderEdges(box, shape.duo && !sheet);
  const inset = sheet ? 0 : rowTop(insets.top + corners.top);
  const inlineHeader = individual || !!paneId || !!sheet || shape.duo;
  // Every chat on iPhone Duo has the landing chat's header: glass on the buttons, nothing behind the title.
  const floating = shape.duo && !sheet;
  const topBar = individual ? inset + (paneBar || 50) + space.xs : inlineHeader ? paneBar : 0;
  const threadsButton = onList && <ThreadsToggleButton compact={compact} listShown={listShown} onList={() => {
    if (selected) closeWork();
    onList();
  }} />;

  if (!chat)
    return (
      <View style={{ flex: 1, backgroundColor: hasBackdrop ? "transparent" : colors.canvas, justifyContent: "center" }}>
        {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
        {sheet && <View style={{ position: "absolute", top: 0, left: 0, right: 0 }}>{sheet.header()}</View>}
        {threadsButton && <View style={{ position: "absolute", top: inset, left: space.sm }}>{threadsButton}</View>}
        {missing === "gone" && !bar ? <EmptyState icon={X} title="This chat is gone" action="Back" onAction={leave} /> : missing === "loading" || paneId ? <Loading /> : null}
      </View>
    );

  const empty = !!view && view.messages.length === 0 && !pending.length && !working;
  const measured = context && context.limit > 0 ? context : undefined;
  // Group and project routes keep their own native title and menu.
  const goalButton = openGoal && chat.chatGoal ? <ChatGoalTarget goal={chat.chatGoal} onPress={openGoal} /> : null;
  // Only the native stack owns its Back button and title insets. Inline rows
  // report what's left after the chat list, sheet controls and safe edges.
  const headerWidth = inlineHeader ? titleRowWidth : Math.min(safeWidth, workLayout.width);
  const fixedHeader = 108 + 44 + (inlineHeader ? 0 : 84);
  const fit = fitHeaderWork(headerWidth, fixedHeader, todoButton?.progress.fraction, !!agentsButton);
  const spare = headerWidth - fixedHeader - fit.used;
  const showGoal = !!goalButton && spare >= 44;
  const compactSheet = spare < 44 + (showGoal ? 44 : 0);
  const compactMeter = individual || !!sheet || spare < 160 + (showGoal ? 44 : 0);
  const meter = measured && (individual || !compactSheet) ? <ContextMeter chatId={chat.id} context={measured} compact={compactMeter} /> : null;
  const viewsButton = (
    <IconButton icon={PanelsTopLeft} size={44} label="Chat views" accessibilityState={{ expanded: viewsOpen }}
      variant={viewsOpen && !individual ? "soft" : "plain"} color={viewsOpen ? colors.accent : colors.ink}
      onPress={() => { dismissRail.current?.(); setViewsOpen((open) => !open); }} />
  );
  const viewer = access(chat.projectId ?? chat.botId);
  const destination = viewer?.live && canUseChat(viewer) ? threadDestination(chat, viewer.projects && !!projects?.some(p => p.id === chat.projectId)) : undefined;
  const editChannel = canEditChannel ? () => router.push({ pathname: "/topic-channel", params: { chatId: chat.id } } as Href) : undefined;
  const newThread = destination ? () => {
    dismissRail.current?.();
    if (destination.project) return router.push({ pathname: "/chat/new", params: { project: destination.project } });
    if (!destination.bot || starting.current) return;
    const request = starting.current = Symbol();
    void attempt(startBotThread(destination.bot)).then(id => {
      if (starting.current !== request) return;
      starting.current = null;
      if (id) openChat(id);
    });
  } : undefined;
  // Reuse the existing, width-tested header slot. Chat views stays in the options menu.
  const quickStart = newThread && ((!!bar && chat.main) || projectChat);
  const headerAction = quickStart
    ? <IconButton icon={SquarePen} size={44} label="New thread" variant="plain" onPress={newThread} />
    : viewsButton;
  // A device simulator open in the side pane: the menu offers it only then.
  const simulator = view?.pane?.panels.find((panel) => panel.kind === "device");
  const chatMenu = (ring: boolean, includeViews: boolean, overflow: WorkOverflow) => <ChatMenu onGoal={openGoal} simulatorOpen={simulator ? () => pane.show(simulator.id) : undefined}
    home={!!bar} context={ring || bar ? measured : undefined} onVisible={setOptionsOpen} onViews={includeViews || quickStart ? () => setViewsOpen(value => !value) : undefined}
    todoMenu={progress && (!hasTodos || overflow.todos) ? { title: `Todos ${progress.fraction}`, open: openTodos } : undefined}
    onAgents={overflow.agents ? agentsButton?.onPress : undefined}
    onWork={choices.length && placement.header ? () => pickWork("more") : undefined}
    chat={chat} bot={bot} bots={bots} started={!!view && view.messages.length > 0} working={working} projects={projects} settings={picker.settings}
    onArchive={() => void archive()} onRestore={() => void restore()} panes={placement.native ? 0 : pane.tabs} onPane={() => pane.show()} onNew={newThread} editChannel={editChannel} />;
  const collapseViews = spare < 44 + (showGoal ? 44 : 0) + (meter ? 44 : 0);
  const menu = chatMenu(compactSheet, collapseViews, fit.overflow);
  // The Inbox sheet and native Liquid Glass headers already supply the background.
  const groupMenu = (controls: ReactNode) => goalButton && !sheet && !floating && (bar || paneId || !hasGlass()) ? (
    <Glass style={{ flexDirection: "row", alignItems: "center", borderRadius: radius.pill }}>{controls}</Glass>
  ) : controls;
  const barEnd = (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      {meter}
      {todoButton && fit.todo && <TodoButton {...todoButton} size={fit.todo} />}
      {agentsButton && fit.agents && <AgentsButton {...agentsButton} />}
      {groupMenu(<>{showGoal && goalButton}{!collapseViews && headerAction}{menu}</>)}
    </View>
  );
  const title = <ChatTitle chat={chat} bot={bot} bots={bots} state={headerAvatarState} model={model.name} docked={docked} editChannel={editChannel} />;
  const chrome = {
    active: focused && shown && windowFocused && !optionsOpen && !showingGoal && !openRequest, bannerOffset,
    status: chat.main ? "Main chat" : chat.title || model.name, state: headerAvatarState, docked,
    todos: todoButton, agents: agentsButton,
    meter: bar ? null : meter, goal: goalButton, views: headerAction, menu: chatMenu, onHeight: setPaneBar, dismiss: dismissRail, draft: draftStore,
    ...(floating && { floating }),
  };
  const header = individual && bot ? (
    <View pointerEvents="box-none" style={{ position: "absolute", top: inset, left: paneId || shape.duo ? corners.left : insets.left, right: paneId || shape.duo ? corners.right : insets.right, zIndex: 2 }}>
      {bar ? <BotChatHeader {...bar} {...chrome} home /> : sheet ? sheet.header(undefined, (close, expand) => (
        <ThreadBotHeader key={chatId} {...chrome} bot={bot} leading={close} expand={expand}
          open={id => openChatRoute(id, expand ? { sheet: "1" } : { sheet: "1", expanded: "1" })} />
      )) : <ThreadBotHeader key={chatId} {...chrome} bot={bot} open={openChat}
        extraLeading={!paneId || (!!onList && !listShown)} leading={paneId ? threadsButton ?? null : <PhoneMenu back />} />}
    </View>
  ) : sheet ? (
    <View onLayout={event => setPaneBar(Math.ceil(event.nativeEvent.layout.height))} style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
      {sheet.header(<ChatTitleRow title={title} onWidth={setTitleRowWidth}>{barEnd}</ChatTitleRow>)}
    </View>
  ) : floating ? (
    <View pointerEvents="box-none" onLayout={(event) => setPaneBar(Math.round(event.nativeEvent.layout.height))} style={{
      position: "absolute", top: 0, left: 0, right: 0, zIndex: 2, paddingTop: inset, paddingBottom: space.xs,
      paddingLeft: corners.left + space.sm, paddingRight: corners.right + space.sm,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 50, paddingHorizontal: space.xs }}>
        <Glass style={{ flexDirection: "row", borderRadius: radius.pill }}>
          {paneId ? threadsButton : <IconButton icon={ChevronLeft} size={44} label="Back" onPress={leave} />}
        </Glass>
        <ChatTitleRow title={title} gap={space.sm} onWidth={setTitleRowWidth}><Glass style={{ borderRadius: radius.pill }}>{barEnd}</Glass></ChatTitleRow>
      </View>
    </View>
  ) : paneId ? (
    <View onLayout={(event) => setPaneBar(Math.round(event.nativeEvent.layout.height))} style={{
      position: "absolute", top: 0, left: 0, right: 0, zIndex: 2, paddingTop: inset,
      paddingLeft: corners.left, paddingRight: corners.right,
      paddingBottom: space.xs, backgroundColor: colors.canvas, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line,
    }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: onList ? space.sm : space.lg, paddingRight: space.sm }}>
          {threadsButton}
          <ChatTitleRow title={title} gap={space.sm} onWidth={setTitleRowWidth}>{barEnd}</ChatTitleRow>
        </View>
    </View>
  ) : (
    <Stack.Screen
      options={{
        headerShown: true,
        headerTitle: () => <ChatTitleSlot style={nativeChatTitleStyle}>{title}</ChatTitleSlot>,
        headerRight: () => <ScrollToTopGuard>{barEnd}</ScrollToTopGuard>,
        headerTransparent: false,
        headerStyle: { backgroundColor: colors.canvas },
        headerShadowVisible: false,
      }}
    />
  );

  // Keep the chat mounted across every pose. The facing page changes independently of its draft.
  const project = projects?.find((item) => item.id === chat.projectId);
  const facing = !sheet && (shape.duo || widePanel) && (workLayout.kind === "book" || workLayout.kind === "wide");
  const hasPills = !shape.duo && canChat && !!pullPill;
  const pillRoom = hasPills ? pillHeight + space.xs : 0;
  const folded = canChat && !openRequest && launchers.length > 0;
  const foldRequest = (id: string) => {
    returnToRequest.current = id;
    if (!input.current?.isFocused()) Keyboard.dismiss();
    setOpenRequest(undefined);
  };
  const slotCounts = { requests: folded ? launchers.length : 0, side: !!side, queued: !workEnabled && canChat ? (queued?.length ?? 0) : 0, workers: 0 };
  const hasSlot = slotCounts.requests > 0 || slotCounts.side || slotCounts.queued > 0;
  const listDock = restingDockHeight({ composerDock, slotDock, hasSlot, pad: space.xs });
  const canvasHeight = tabletopCanvas(table, !!workSurface, screenHeight, bottomInset, keyboardUp ? keyboardHeight : 0, dock + pillRoom);
  const room = { top: topBar + banners, dock: canvasHeight === null ? listDock + pillRoom : 0, bottom: canvasHeight === null ? dock + pillRoom : 0 };
  const appRoom = Math.min(visibleChatHeight, Math.max(160, (canvasHeight ?? screenHeight) - room.top - room.bottom));
  // Anchor the workers modal just above the composer when the keyboard is down; when the keyboard
  // is up, keep the sheet clear of the keyboard without adding composerDock on top of it (and the
  // trigger also dismisses the keyboard on open). When the composer is hidden (voice call, host
  // dispatch, or read-only), skip rendering a floating dock; active workers remain reachable from Threads.
  const workerDockBottom = bottomInset + composerDock + space.sm;
  const workerDockKeyboard = keyboardUp ? keyboardHeight : 0;
  // The live action stays above Ripple. Work shortcuts belong to one header or native bar.
  const workerDock = shape.duo ? null : (
    <WorkerLedger
      chatId={chatId}
      bots={allBots}
      // The turn the rail is about: the one under way, else the chat's latest (its agents stay in
      // the rail until the next message, since the rail is the way to what they did).
      activeRunId={turnRun?.id ?? view?.messages.at(-1)?.runId}
      maxHeight={ledgerMaxHeight}
      bottomOffset={workerDockBottom}
      keyboardHeight={workerDockKeyboard}
      openAgentsRef={openAgentsRef}
      onHasAgentsChange={setHasAgentsRail}
    />
  );
  const chatColumn = (
    <MessageLink.Provider value={showPulls ? openMessageLink : openLink}>
    <PlanReaderHost chatId={chatId} serverId={planHost} scope={JSON.stringify([planHost, chatId, chat.activeFork])} owner={!member && canChat} online={online}
      available={Math.min(visibleChatHeight, Math.max(160, screenHeight - room.top - room.bottom))} reveal={revealPlan}>
    <VeiledChat.Provider value={!!veil}>
    <View
      {...outsideTap.chat}
      onAccessibilityEscape={() => {
        triggerAccessibilityEscape();
        return true;
      }}
      style={{ flex: 1, minWidth: 0, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}
    >
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {/* Work display: the veil, under the chat only: no shape, the backdrop's colours still read. */}
      {!!veil && <View pointerEvents="none" testID="chat-veil" style={[StyleSheet.absoluteFill, { backgroundColor: veil }]} />}
      {!paneId && !sheet && (inlineHeader ? <Stack.Screen options={{ headerShown: false }} /> : header)}
      {showingGoal && <ChatGoalSheet key={chat.id} id={chat.id} goal={chat.chatGoal} agent={nextAgent} online={online && picker.live} close={() => setGoalChat(undefined)} />}
      {!inlineHeader && <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />}
      {/* The chat fills this; banners and the message box sit cleanly over it. */}
      <View style={{ flex: 1 }}>
        <BlurTargetView ref={requestSource} style={{ flex: 1 }} accessibilityElementsHidden={!!openRequest} importantForAccessibility={openRequest ? "no-hide-descendants" : "auto"}>
        <View style={canvasHeight === null ? { flex: 1 } : { position: "absolute", top: 0, left: 0, right: 0, height: canvasHeight, overflow: "hidden" }}>
        {!view && !pending.length ? (
          <View style={{ flex: 1, justifyContent: "center" }}>
            <Loading />
          </View>
        ) : (
          <ChatDecisionDepth.Provider value={setDepth}>
          <LiveCardIds.Provider value={managed}>
          <ChatPeopleLook chat={chat} bots={bots}>
          <McpAppViewport available={appRoom} visible={chatVisible} online={online} serverId={planHost}>
            <ChatTimelineList
              chatId={chatId} view={view ?? EMPTY_CHAT} pending={pending} runPart={runPart} streaming={streaming} group={group} bot={bot} bots={bots} chatBotId={chat.botId} projectChat={projectChat}
              at={at} pin={destinationPin} finishJump={finishJump} feed={feed} position={position} setPosition={setPosition} resumeLatest={resumeLatest} followLatest={followLatest} sendText={sendText} draftText={draftText} messageActions={messageActions} openPanel={pane.show} openChat={openChat}
              room={room} viewport={viewport} dismissRail={dismissRail}
              ripple={showingTurn ? (chatVisible ? "active" : "still") : undefined}
              background={!workEnabled}
              emptyView={empty && (
                <View style={{ flex: 1, paddingTop: room.top, paddingBottom: room.dock }}>
                  <Hello chat={chat} bot={bot} bots={bots} projects={projects} settings={picker.settings}
                    onPick={canChat && !chat.hostDispatch && !docked && !hasText ? pick : undefined}
                    canChooseProject={canChat && !member && !chat.hostDispatch && !chat.main && !chat.topicChannel && !projectChat && online} />
                </View>
              )}
            />
          </McpAppViewport>
          </ChatPeopleLook>
          </LiveCardIds.Provider>
          </ChatDecisionDepth.Provider>
        )}
        </View>
        {viewsOpen && <Tap accessibilityLabel="Dismiss chat views" hitSlop={0} feel="none" sink={1}
          style={StyleSheet.absoluteFill} onPress={() => setViewsOpen(false)} />}
        {(individual || sheet || floating) && <Frost edge="top" veilOnly whole={Math.max(0, topBar - 20)} end={topBar} />}
        {inlineHeader && header}
        <Animated.View onLayout={(event) => setBanners(Math.round(event.nativeEvent.layout.height))} style={[{ position: "absolute", top: topBar, left: 0, right: 0 }, individual && followHeader]}>
          {viewsOpen && (
            <ChatViews
              onClose={() => setViewsOpen(false)}
              onPlan={project
                ? () => router.push({ pathname: "/projects/[id]", params: { id: project.id } })
                : undefined}
              onFiles={chatFiles.actions.length ? () => chatFiles.run("files") : undefined}
              onActivity={newest ? () => router.push({ pathname: "/chat/activity", params: { chatId, runId: newest.id } }) : undefined}
            />
          )}
          <RoutineBanner chat={chat} />
          <ChatFindBar chatId={chatId} />
          <View style={{ paddingHorizontal: space.lg }}>
            <LinkBanner />
          </View>
        </Animated.View>
        {/* Dynamic progressive glass frost scoped to the floating bottom chrome (composer + optional status line). */}
        {!viewsOpen && workSurface && (facing || (table && !keyboardUp)) && (
          <Tap accessibilityLabel="Dismiss chat work" hitSlop={0} feel="none" sink={1} style={[StyleSheet.absoluteFill, { top: room.top, bottom: dock }]} onPress={closeWork} />
        )}
        {table && workSurface && !keyboardUp && <View style={{ position: "absolute", left: 0, right: 0, top: table.y + table.height, bottom: dock, overflow: "hidden" }}>{workSurface}</View>}
        <Frost edge="bottom" {...frostUnder(!canChat || !chat.hostDispatch || working ? frostDock : 0)} duration={180} />
        {hasPills && (
          <View pointerEvents="box-none" onLayout={event => setPillHeight(Math.ceil(event.nativeEvent.layout.height))}
            style={{ position: "absolute", left: space.md, right: space.md, bottom: dock + space.xs, minHeight: 44,
              flexDirection: "row", flexWrap: "wrap", alignItems: "center", alignContent: "center", justifyContent: pullPill ? "flex-start" : "center", gap: space.sm }}>
            {pullPill}
          </View>
        )}
        {/* A touch on the message box or anything beside it ends a text selection in the chat. */}
        <View onLayout={(event) => setDock(Math.round(event.nativeEvent.layout.height))} style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingTop: space.xs, gap: space.xs }} onTouchStart={() => { dismissRail.current?.(); endSelecting(); }}>
          {chat.waitingForOwner && <PendingResponse title="Waiting for the owner to approve" />}
          {/* One calm card over the message box: the request first, else the side answer or the queue; the rest as a line each (ComposerSlot). */}
          {hasSlot && (
            <View onLayout={(event) => setSlotDock(Math.round(event.nativeEvent.layout.height))}>
              <ComposerSlot
                counts={slotCounts}
                parts={{
                  request: folded ? (
                    <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: ledgerMaxHeight }} contentContainerStyle={{ paddingHorizontal: space.md, gap: space.sm }}>
                      {launchers.length > 1 && <T variant="footnote" color="warning">{launchers.length} requests</T>}
                      {launchers.map(request => {
                        const name = (bots.get(request.botId) ?? bot)?.name;
                        const title = [name, request.title || "Response needed"].filter(Boolean).join(" · ");
                        return <PendingResponse key={request.id} title={title} disabled={!online} onPress={() => setOpenRequest(request.id)}
                          onLayout={event => {
                            if (returnToRequest.current !== request.id) return;
                            returnToRequest.current = undefined;
                            const node = findNodeHandle(event.currentTarget);
                            if (node) AccessibilityInfo.setAccessibilityFocus(node);
                          }} />;
                      })}
                    </ScrollView>
                  ) : undefined,
                  side: side ? (
                    <View style={{ paddingHorizontal: space.md }}>
                      <SideAnswer side={side} onDismiss={() => setSide(null)} />
                    </View>
                  ) : undefined,
                  queue: !workEnabled && canControl && queued?.length ? <Queued chatId={chatId} items={queued} bots={bots} calledBotId={chat?.botId} steerable={steerable} working={working} /> : undefined,
                }}
              />
            </View>
          )}
          <View onLayout={(event) => setFrostDock(Math.round(event.nativeEvent.layout.height))} style={{ gap: space.xs }}>
            <View onLayout={(event) => setComposerDock(Math.round(event.nativeEvent.layout.height))} style={{ paddingBottom: dockGap(!!paneId, space.sm) }}>
              {canChat && !!chat.externalTaskRequestId && (
                <View style={{ paddingHorizontal: space.md }}><StopExternalTask chatId={chatId} /></View>
              )}
              {canChat && chat.hostDispatch ? (
                working && <View style={{ paddingHorizontal: space.md }}><Button title="Stop request" variant="secondary" onPress={() => void attempt(api.stop(chatId))} /></View>
              ) : canChat ? (
                <View onTouchStartCapture={outsideTap.cancel} hitSlop={{ bottom: 12 }} style={{ paddingHorizontal: space.md, gap: space.sm }}>
                  <TalkBar chatId={chatId} botId={chat?.botId} />
                  {!docked && planHost && screenAction?.sharing && <ScreenHelp host={planHost} chatId={chatId} botId={chat.botId}/>}
                  <VoiceDock chatId={chatId} hero={!!bar} active={focused} visible={chatVisible} screenAction={screenAction} />
                  {!docked && <CompactionPill chatId={chatId} />}
                  {!docked && !!typingLabel && <TypingRow label={typingLabel} />}
                  {!docked && <ComposerWithDraft
                    key={chatId}
                    coveredByDecision={!!openRequest}
                    dictationHost={focused && shown && (sheet?.live ?? true) && chatUncovered && online && canChat && picker.live && picker.voice && !talking && !calling ? planHost : undefined}
                    chatId={chatId}
                    botId={chat.botId}
                    group={group || projectChat}
                    topicChannel={!!chat.topicChannel}
                    members={chat.botIds}
                    bots={bots}
                    pinned={pinned}
                    onUnpin={unpin}
                    quote={quote}
                    onUnquote={() => setQuote("")}
                    draft={draftStore}
                    onSend={(text, options, mentions) => send(text, options, true, mentions)}
                    onStop={stopComposer}
                    onGoal={openGoal}
                    working={working}
                    pendingStop={pendingStop}
                    placeholder={projectChat ? "Message the project…" : "Message " + (group ? chat.title || "the group" : (bot?.name ?? "your bot"))}
                    model={model}
                    agent={projectChat ? <AgentChip agents={agents} value={agentBot} coordinatorId={coordinator?.botId} pick={(botId) => pickAgent(chatId, { botId, model: undefined })} /> : undefined}
                    dock={workerDock}
                    onModel={projectChat && agentBot && picker.live && picker.access.chat ? () => {
                      holdMessageModel(nextAgent?.model ?? null, (picked) => pickAgent(chatId, { botId: agentBot.id, model: picked ?? undefined }), coordinatorChoice);
                      router.push({ pathname: "/chat/model", params: { scope: "message", id: agentBot.id } });
                    } : undefined}
                    allowFiles={projectChat}
                    inputRef={input}
                    keyboardProgress={keyboard.progress}
                  />}
                </View>
              ) : (
                <T variant="footnote" color="muted" center style={{ paddingVertical: space.md }}>
                  This thread is read-only.
                </T>
              )}
            </View>
          </View>
        </View>
        </BlurTargetView>
        {!member && chat.acceptedPlan && !openRequest && (
          <Animated.View pointerEvents="box-none" style={[{ position: "absolute", top: room.top + space.sm, left: 0, right: 0, height: 44, zIndex: 2 }, individual && followHeader]}>
            <PlanButton plan={chat.acceptedPlan} top={0} />
          </Animated.View>
        )}
        {canChat && requests.map(request => (
          <RequestOverlay key={request.id} request={request} bot={bots.get(request.botId) ?? bot} count={requests.length}
            source={requestSource} folded={openRequest !== request.id} onFold={() => foldRequest(request.id)} onReveal={() => setOpenRequest(request.id)}
            fallbackHeight={visibleChatHeight} topInset={insets.top} />
        ))}
        {canChat && cards.map(({ surface, id }) => <A2uiSurface key={`${chatId}:${id}`} inChat rich chatId={chatId} surface={surface}
          liveReview={{ open: openRequest === id, close: () => foldRequest(id) }} />)}
        {canChat && connect && <ConnectCard key={connect.id} chatId={chatId} card={connect} close={() => foldRequest(`connect:${connect.id}`)} />}
      </View>
      <Animated.View style={spacer} />
    </View>
    </VeiledChat.Provider>
    </PlanReaderHost>
    </MessageLink.Provider>
  );
  const column = bar && bot ? <VoiceAvatarTransition key={bot.id} bot={bot} chatId={chatId}>{chatColumn}</VoiceAvatarTransition> : chatColumn;
  return (
    <View style={{ flex: 1, flexDirection: "row" }} onLayout={!shape.duo && (tabletWork || progress) ? e => setWorkWidth(Math.floor(e.nativeEvent.layout.width)) : undefined}>
      <View style={facing ? { width: workLayout.width, minWidth: 0 } : { flex: 1, minWidth: 0 }}>{column}</View>
      {placement.bar && <DuoBar key={barLayout} actions={buttons} selected={selected} pick={pickWork} since={working && placement.native && chatVisible ? turnRun?.time : undefined} onReady={reportBar} />}
      {panelAgents && <AgentCount chatId={chatId} run={turnRun?.id ?? view?.messages.at(-1)?.runId} update={setAgentSummary} />}
      {facing && <View style={{ flex: 1, minWidth: 0, marginLeft: workLayout.gap, paddingTop: insets.top, paddingBottom: bottomInset, backgroundColor: colors.canvas }}>
        {workSurface ?? (project?.folder ? <ChangesView id={project.id} chatId={chat.id} inline />
          : <View style={{ flex: 1, justifyContent: "center", padding: space.xl }}><T center color="muted">Side panes and activity appear here as you work.</T></View>)}
      </View>}
      {!facing && !table && workSurface}
    </View>
  );
}

type AgentSummary = { chatId: string; count: string; spoken?: string; waiting: boolean };
function AgentCount({ chatId, run, update }: { chatId: string; run?: string; update: (value?: AgentSummary) => void }) {
  const words = agentsRailSegment(useChatWorkers(chatId), run);
  const count = words ? words.text ?? "1" : undefined;
  const spoken = words?.spoken;
  const waiting = words?.tone === "attention";
  useLayoutEffect(() => { update(count ? { chatId, count, spoken, waiting } : undefined); }, [chatId, count, spoken, waiting, update]);
  return null;
}

const ThreadsToggleButton = memo(function ThreadsToggleButton({ onList, listShown, compact }: { onList: () => void; listShown?: boolean; compact?: boolean }) {
  const shown = useChatSplit(state => listShown ?? state.listShown);
  return <>
    {!shown && <PhoneMenu swipe={false} />}
    <IconButton icon={compact ? ChevronLeft : PanelLeft} size={44} label={compact ? "Back to Threads" : shown ? "Hide threads" : "Show threads"} onPress={onList} />
  </>;
});

type ChatScreenProps = {
  sheet?: { height: number; header: SheetHeader; live: boolean; chat: boolean };
  pane?: string;
  panePin?: string;
  onLeave?: () => void;
  onList?: () => void;
  listShown?: boolean;
  /** The Threads list stands beside this pane, so work never opens a column of its own. */
  beside?: boolean;
  /** On the open inner display, Threads yields its list slot for the duration of a work view. */
  onWork?: (id: string | null) => void;
  /** The compact list covers this instance without destroying its composer or work state. */
  compact?: boolean;
  covered?: boolean;
  /** The first tab owns selection and ordering. Other routes retain their own navigation. */
  bar?: HomeBar;
  /** Where another chat opens from a pane; without it, in the pane's place beside the Chats list. */
  onOpen?: (id: string) => void;
};

/** In a chat only the header face, the working capsule's face and the live voice dock move; message and reply rows hold still. */
export default function ChatScreen(props: ChatScreenProps) {
  return (
    <AvatarMotion on={false}>
      <ChatScreenScreen {...props} />
    </AvatarMotion>
  );
}

/** A chat beside the Chats list, when there is room for two panes (see split.ts). */
export const ChatPane = memo(function ChatPane({ id, ...props }: { id: string; onLeave: () => void } & Omit<ChatScreenProps, "sheet" | "pane">) {
  return <ChatScreen key={id} pane={id} {...props} />;
});
