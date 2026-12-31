import { renderedAnswer } from "./answerTiming";
import { routedLabel } from "./shared/projectCoordinator";
import { trackCommand, trackedLabel } from "./shared/following";
import { call as followingCall, outbox as followingOutbox } from "./followingOutbox";
import { reactionWrite } from "./shared/reactionWrites";
import { dropRecipe } from "./recipeStudio";
import { handoffSlot, routerDetail, routerLabel } from "./shared/modelRouter";
import { ChatDivider, HandoffDivider, TurnTag, handoffDividers } from "./TurnRoute";
import { isModelSwitch, modelSwitchLine, modelSwitchNote, modelSwitchSpoken } from "./shared/modelSwitch";
import { callDividers, dividerSlot, sharedChat } from "./shared/agentCalls";
import { ImageGenItem } from "./ImageGenItem"; // Image generation mount
import { IncomingAgentMessage } from "./IncomingAgentMessage";
import { supersededTaskCards, taskChatCard } from "./shared/taskChatCard";
import { TaskMessageCard } from "./TaskMessageCard";
import AlertActions from "./AlertActions";
import { alertText } from "./shared/proactiveCard";
import { helloLine, starterPrompts } from "./shared/starterPrompts";
import { cacheNeedsTick, cacheTone, formatCacheStatus } from "./shared/cacheWindow";
import WorkflowActionCard from "./WorkflowActionCard";
import A2uiSurface, { pendingDecision } from "./A2uiSurface";
import { PlanButton, PlanReaderHost } from "./PlanReview";
import { CardPerson } from "./CardDismiss";
import { groupReceipt } from "./shared/interactionGroup";
import { CompactionPill } from "./CompactionPill";
import { dismissCompaction, triggerCompaction, useCompactionPill } from "./compactionStore";
import {
  Fragment,
  memo,
  startTransition,
  useCallback,
  useContext,
  useId,
  useSyncExternalStore,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Eraser,
  Info,
  MessagesSquare,
  Minimize2,
  Search,
  ListChecks,
  Clock,
  Copy,
  Ellipsis,
  FileDiff,
  FileDown,
  Folder,
  FolderGit2,
  Gauge,
  Layers,
  GitFork,
  PanelRight,
  Pin,
  PinOff,
  Target,
  Monitor,
  Smile,
  Reply,
  RotateCcw,
  SlidersHorizontal,
  X,
  Volume2,
  Square,
} from "lucide-react";
import { Button, Glass } from "glisse";
import { CHAT_EXPORT_FORMATS, canExportChat, exportChat } from "./chatExport";
import { chatArchiveOption, confirmChatAction, runChatArchive, runChatRestore } from "./chatOptions";
import { type CompletionScroll, finalReplyIndex } from "./completionScroll";
import { isSilentMessage } from "../desktop/link/silent-reply.mjs";
import { collectReplyMediaAndSurfaces, interimCanvasPayload } from "./interimMedia";
import { pullRequestUrl } from "../desktop/link/pr-url.mjs";
import { ChatPullRequests } from "./ChatPullRequests"; // PR card mount
import { RichText, UserText } from "./RichText";
import { Ripple, rippleShows } from "./Ripple";
import { ScrollTimeline } from "./ScrollTimeline";
import type { TimelineAnchor } from "./scrollTimelineModel";
import { AnswerText, LandedAnswer, StreamingText } from "./StreamingText";
import { replyArrivals } from "./shared/replyPace";
import { inkOn } from "./themes";
import { useStableFunctions } from "./stable";
import type { WindowState } from "./hotState";
import type { ChatFiles, FilePreview, MediaGalleryOpen } from "./ChatFileLink";
import { ChatAttachments } from "./ChatMedia";
import { isMarkdownFile, isPdfFile } from "./shared/htmlFile";
import { openMarkdown } from "./markdownSession";
import { MediaLightbox } from "./MediaGalleryModal";
import {
  InterimUpdate,
  MessageFooter,
  ReasoningUpdate,
  RunApp,
  RunCards,
} from "./ChatActivity";
import { stuckSteps, updateWords } from "./shared/workStory";
import { lineSteps, runEnding, WorkStory, type StoryNote } from "./WorkStory";
import { backgroundWork, WorkNotices, type WorkJob } from "./WorkJobs";
import { LiveSegment, Reconnecting } from "./LiveSegment";
import { KeepPlace } from "./KeepPlace";
import { ContextRail } from "./ContextRail";
import { runActivityMenuSummary } from "./island";
import { activeThoughtHeadline, storySteps } from "./activityStory";
import { ComposerDockContext, GoalContext, QuoteContext } from "./Composer";
import { GoalButton, GoalSheet } from "./GoalSheet";
import { MentionChips } from "./MentionMenu";
import { ProjectResultCard } from "./ProjectResultCard";
import { answerReceiptLabel, isAgentMessage, isAnswerReceipt } from "./agentRailModel";
import RequestPanel from "./RequestPanel";
import { FrostSheet, useLiveResponses } from "./FrostSheet";
import { McpAppCard, type AppMode } from "./McpAppCard";
import { StopExternalTask } from "./StopExternalTask";
import { useReadAloud } from "./Extras";
import { liveTurnDisplay, updateInChat } from "./liveDisplay";
import { type IslandUpdate } from "./island";
import { useTinyTalk } from "./TinyTalk";
import { clearReadingError, readAloud, useReading } from "./voice";
import MessageDrawer from "./MessageDrawer";
import type { MessageMenuTarget } from "./messageMenu";
import { buildMessageReminderInput, formatReminderConfirmation, reminderExcerpt } from "./messageReminder";
import {
  formatAsPlainText,
  formatForIMessage,
  formatMessageHtmlForPdf,
  pdfFileSlug,
  shareableMarkdown,
  transcriptMarkdown,
  type CopyFormat,
} from "./shared/messageExport";
import { ChatFind } from "./ChatFind";
import { pageBefore, transcript, useHistory, useRunDetails, useTranscriptIndex } from "./windowHistory";
import { keptUnread } from "./unread";
import ContextDetails from "./ContextDetails";
import { chatLine, runningApi, type CostRun } from "./shared/costMeter";
import { chatIdentity } from "./shared/chatIdentity";
import { BotAvatar, activityLabel, botActivity, chatActivity, useOutcome } from "./Avatar";
import type { ChatDetails } from "./ChatSide";
import { StudioReview } from "./desk/StudioReview";
import { WorkDivider } from "./desk/WorkDivider";
import { useDetailHost, type HostedDetail } from "./desk/WorkDetail";
import { useWorkLayout } from "./desk/useWorkPane";
import { closeTop, dropDetail, enterDetail, frontPanel, NO_WORK, openDetail, openItem, workShown, type WorkDetailId, type WorkState } from "./desk/workPane";
import { openPdf, pdfHost, pdfStore } from "./pdfSession";
import { filesOffered } from "./FilesPanel";
import WorkPane, { paneAction, usePaneAsk, type Inspect, type InspectWorker } from "./SidePane";
import { BackgroundPanel, BackgroundPill } from "./BackgroundWork";
import { UpdateList, UpdatesPanel } from "./ChatUpdates";
import { CHAT_UPDATES_CAP, chatUpdates, deliveryName, panelUpdates, tucksUpdates, updatesLabel } from "./shared/chatUpdates";
import { NOTHING_WAITS, type WaitingCount } from "./shared/faceAttention";
import { AGENTS_LIST, OpenWorkerChat, showsWorkers } from "./ChildWork";
import { backgroundLabel, backgroundOf, chatRequests, foregroundRequests, requestWorker, workersOf, workOf, type ChildWorkRow } from "./shared/childWork";
import { foregroundStep, teammateThreads } from "./shared/contextRail";
import ComputerScreen from "./ComputerScreen";
import { chatDefault, ModelBadge, modelLabel, useDefaultProvider } from "./ModelPicker";
import { listHost, useModelCatalog } from "./providers";
import ProjectChanges, { ProjectPicker, modeLabels } from "./ProjectChanges";
import { blockedBots } from "./access";
import { CircleAlert, FolderKanban, History, ShieldAlert, UserPlus, Users } from "lucide-react";
import { PeopleDialog } from "./ChatPeople";
import { authorName, chatPeopleView, chatPersons, formatTypingLabel, viewerOf } from "./peopleView";
import { authorOf, messageSide, personColor, startsPersonRun } from "./messageSides";
import { PersonBadge, useMentionDirectory, type ChatPerson } from "./PersonBadge";
import type { Bot, Chat, ChatMode, Mention, Message, MessageAgent, Run, State } from "./types";
import { closed, sessionTodos, showTodoPill, TRANSFER_TODOS } from "../desktop/link/session-todos";
import { TodoControl, TodoPanel } from "./ChatTodos";
import { keptLine } from "./keep";
import { answerStart, replayedPart } from "./shared/answerParts";
import { appCardSlot, chatDisplayEntries, isVoiceTranscriptInterim, messageTimelineOwner, orderedRunEvents, type RunTimelineEvent } from "./chatTimeline";
import { teamCan } from "./teamAccess";
import { regenerateTitleItem, useAsk, useMenu } from "./Pages";
import { canvasPage, clearedLabel } from "./shared/chatCanvas";
import {
  afterPaint,
  captureRowAnchor,
  computeTranscriptWindow,
  createScrollChaser,
  holdRowAnchor,
  isAtScrollEnd,
  opensDisclosure,
  slideTranscriptWindow,
  activePin,
  type ReleasedPin,
  SWITCH_HOLD_MS,
  TRANSCRIPT_WINDOW_MAX,
  TRANSCRIPT_WINDOW_MIN,
  TRANSCRIPT_WINDOW_SELECTION_MAX,
  transitionFollow,
  type RowAnchor,
  type TranscriptFollow,
} from "./transcriptViewport";
import "./canvas.css";
import "./projects.css";
import "./groups.css";
// Last, so the simplified chat (header, column, message box, Details) wins over the older rules.
import "./chat.css";
import "./transcript.css";

/**
 * One row of the transcript (a message, or a turn with its work and replies). It draws again only
 * when one of `deps` changed, each compared as it is, so an update elsewhere in the app costs the
 * rows nothing; `render` is read only then. The deps name everything the row shows.
 */
const Row = memo(
  function Row({ render }: { deps: readonly unknown[]; render: () => ReactNode }) {
    return <>{render()}</>;
  },
  (before, after) => before.deps.length === after.deps.length && before.deps.every((dep, at) => Object.is(dep, after.deps[at])),
);

/** The list from the last render while its items are the same objects, so what depends on it holds still. */
function useSameList<T>(list: readonly T[]): readonly T[] {
  const kept = useRef(list);
  if (kept.current !== list && (kept.current.length !== list.length || list.some((item, at) => item !== kept.current[at]))) kept.current = list;
  return kept.current;
}

type Owned = { message: Message; index: number };
/**
 * The newest rows are drawn in full: a reply that streams or lands there gets its real size at
 * once. Older ones are settled (data-settled) and skipped by the browser while off screen.
 */
const SETTLED_AFTER = 8;
/** The room for the floating header at the top of the messages, and what is left under its pills when they reach lower. */
const HEAD_ROOM = 96;
const PILLS_GAP = 14;
const NONE: readonly Owned[] = [];

/** A bot's face in a mention tag (src/PersonBadge.tsx): one function, so the chat's mention directory stays the same object. */
const mentionBotFace = (bot: Bot) => <BotAvatar bot={bot} size={14} badge={false} />;

export type SideAnswer = { question: string; answer?: string; error?: string };

const failed = ["Needs you", "Interrupted", "Stopped"];

/** Starter prompts that fit a bot's preset or role (shared with the phone). */
function starters(bot: Bot) {
  return starterPrompts(bot);
}

const busy0 = (state: State, chatId: string) => state.streams[chatId] !== undefined;

function Attachments({ list, files }: { list: Message["attachments"]; files?: ChatFiles }) {
  return <ChatAttachments list={list} files={files} />;
}

function ReactionList({ message, state }: { message: Message; state: State }) {
  if (!message.reactions?.length) return null;
  const me = state.team && "me" in state.team ? "member:" + state.team.me.memberId : "owner";
  return <div className="message-reactions">{message.reactions.map(({ actor, emoji }) => {
    const name = actor === me ? "You" : actor.startsWith("bot:")
      ? state.bots.find(bot => bot.id === actor.slice(4))?.name ?? "Bot"
      : authorName(state, { memberId: actor.replace(/^member:/, ""), name: actor === "owner" ? "Owner" : "Member" });
    return <span key={actor} title={name} aria-label={name + " reacted " + emoji}>{emoji}</span>;
  })}</div>;
}

type OptionRow = { label: string; icon: ReactNode; run?: () => void; hint?: string; disabled?: boolean; danger?: boolean };
type OptionGroup = { label: string; rows: OptionRow[] };

type ChatOptionsProps = {
  state: State;
  chat: Chat;
  fail: (error: unknown) => void;
  find?: () => void;
  activity?: () => void;
  agents?: () => void;
  background?: () => (() => void) | undefined;
  goal?: () => void;
  openTodos?: () => void;
  threads?: () => void;
  details?: () => void;
  /** The bot's files, and what this chat made: each opens in the work pane. */
  files?: () => void;
  artifacts?: () => void;
  controls?: ChatDetails;
  /** How full the context window is, and the popup with what fills it. */
  context?: { percent: number; open: () => void };
  /** Pins or unpins this chat in the lists. */
  pin?: () => void;
  invite?: () => void;
  botSettings?: () => void;
  exportMarkdown?: () => void;
  /** Says where an export was saved. */
  saved?: (path: string) => void;
  /** Archives this chat from the in-chat menu. */
  onArchive?: () => void;
  /** Restores this archived chat from the in-chat menu. */
  onRestore?: () => void;
};

/** The ⋯ menu's rows: what people reach for first, then the page behind More. Empty groups are left out. */
export function chatOptionGroups(
  { state, chat, fail, find, activity, agents, goal, openTodos, threads, details, files, artifacts, controls, context, pin, invite, botSettings, exportMarkdown, saved, onArchive, onRestore }: ChatOptionsProps,
  background?: () => void,
): { first: OptionGroup[]; more: OptionGroup[] } {
  const listed = (rows: (OptionRow | false | undefined)[]) => rows.filter((row): row is OptionRow => !!row && !!row.run);
  const title = regenerateTitleItem(state, chat, fail);
  const archive = chatArchiveOption(state, chat);
  const contextWindow = context && { label: "Context window", icon: <Gauge />, run: context.open, hint: context.percent + "% used" };
  const first = [
    { label: "Chat", rows: listed([
      { label: "Find in chat", icon: <Search />, run: find },
      { label: chat.topicChannel || chat.projectChat ? "Channel details" : "Threads", icon: <MessagesSquare />, run: threads },
      { label: "Todos", icon: <ListChecks />, run: openTodos },
      { label: chat.chatGoal ? "Manage goal" : "Start goal", icon: <Target />, run: goal },
    ]) },
    { label: "Work", rows: listed([
      { label: "Files", icon: <Folder />, run: files },
      { label: "Artifacts", icon: <Layers />, run: artifacts },
      { label: "Activity", icon: <History />, run: activity },
      { label: "Background work", icon: <History />, run: background },
      { label: "Agents", icon: <Users />, run: agents },
    ]) },
    { label: "This chat", rows: listed([
      { label: "Details and model", icon: <Info />, run: details, hint: context && context.percent + "% of context used" },
      // A group chat has no details, so its context window stays in sight here.
      !details && contextWindow,
      { label: chat.pinned ? "Unpin" : "Pin", icon: chat.pinned ? <PinOff /> : <Pin />, run: pin },
      archive?.kind === "archive" && { label: "Archive", icon: <Archive />, run: onArchive },
      archive?.kind === "restore" && { label: "Restore", icon: <ArchiveRestore />, run: onRestore },
    ]) },
  ];
  const more = [
    { label: "More", rows: listed([
      title && title !== "separator" && { label: title.label, icon: title.icon ? <title.icon /> : undefined, run: title.run, disabled: title.disabled },
      { label: invite && teamCan(state, "chats", "invite") && chatPeopleView(state, chat)?.mayInvite ? "Invite…" : "People in this chat", icon: <UserPlus />, run: invite },
      { label: "Bot settings", icon: <SlidersHorizontal />, run: botSettings },
      // The transcript in three formats where the chat's computer lays them out ("chat-export-v1"); else the window's own Markdown.
      ...(canExportChat(state, chat)
        ? CHAT_EXPORT_FORMATS.map(({ format, label }) => ({
            label: "Export as " + label + "…",
            icon: <FileDown />,
            run: () => void exportChat(state, chat, format).then((path) => path && saved?.(path)).catch(fail),
          }))
        : [{ label: "Export as Markdown…", icon: <FileDown />, run: exportMarkdown }]),
    ]) },
    { label: "Context", rows: listed([
      !!details && contextWindow,
      { label: "Compact context", icon: <Minimize2 />, run: controls?.compact, disabled: controls?.busy || controls?.compacting },
      { label: "Clear chat", icon: <Eraser />, run: chat.main ? controls?.clearCanvas : undefined, hint: "Hide messages. Keep context." },
    ]) },
    { label: "Reset context", rows: listed([
      { label: "Reset context", icon: <RotateCcw />, run: chat.main ? controls?.reset : undefined, hint: "Start fresh. Keep messages visible.", disabled: controls?.busy, danger: true },
    ]) },
  ];
  const filled = (groups: OptionGroup[]) => groups.filter((group) => group.rows.length);
  return { first: filled(first), more: filled(more) };
}

/** The chat's ⋯ menu. More opens as a second page of the same menu, as on the phone. */
export function ChatOptions(props: ChatOptionsProps) {
  const { chat } = props;
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<"first" | "more">("first");
  const { first, more } = chatOptionGroups(props, expanded ? props.background?.() : undefined);
  const rows = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
  // A page starts at its first row; Back returns to the More row that opened it.
  const turned = useRef(false);
  useLayoutEffect(() => {
    if (turned.current) rows().at(page === "more" ? 0 : -1)?.focus();
    turned.current = false;
  }, [page]);
  if (!first.length && !more.length) return null;
  const turn = (to: "first" | "more") => {
    turned.current = true;
    setPage(to);
  };
  function position() {
    const card = menu.current!, rect = trigger.current!.getBoundingClientRect();
    card.style.right = Math.max(8, innerWidth - rect.right) + 'px';
    card.style.setProperty('--options-top', Math.min(rect.bottom + 6, Math.max(8, innerHeight - 460)) + 'px');
    card.style.top = 'var(--options-top)';
  }
  const shown = page === "more" ? more : first;
  return (
    <span className="chathead-menu">
      {chat.acceptedPlan && <PlanButton plan={chat.acceptedPlan} />}
      <Button ref={trigger} aria-label="Chat options" aria-haspopup="menu" aria-expanded={expanded} icon={<Ellipsis size={17} />}
        popoverTarget={menuId} onClick={position}
        onKeyDown={e => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          position();
          menu.current?.showPopover();
          rows().at(e.key === 'ArrowUp' ? -1 : 0)?.focus();
        }} />
      <Glass id={menuId} ref={menu} popover="auto" className="chat-options" role="menu" aria-label="Chat options"
        onToggle={e => {
          const open = e.currentTarget.matches(':popover-open');
          setExpanded(open);
          if (open && !e.currentTarget.contains(document.activeElement)) rows()[0]?.focus();
          if (!open) setPage("first");
        }}
        onKeyDown={e => {
          if (e.key === 'ArrowRight' && (e.target as HTMLElement).closest('[aria-haspopup]')) { e.preventDefault(); return turn("more"); }
          // On the second page these go back, as in every other menu.
          if (page === "more" && (e.key === 'Escape' || e.key === 'ArrowLeft')) { e.preventDefault(); e.stopPropagation(); return turn("first"); }
          if (e.key === 'Escape' || e.key === 'Tab') {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); }
            menu.current?.hidePopover();
            trigger.current?.focus();
            return;
          }
          const list = rows(), i = list.indexOf(e.target as HTMLButtonElement);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? -1 : e.key === 'ArrowDown' ? (i + 1) % list.length : e.key === 'ArrowUp' ? i - 1 : undefined;
          if (next !== undefined) { e.preventDefault(); list.at(next)?.focus(); }
        }}>
        {page === "more" && <button type="button" role="menuitem" aria-label="Back" tabIndex={-1} onClick={() => turn("first")}><ChevronLeft /><span>Back</span></button>}
        {shown.map((group, at) => (
          <Fragment key={group.label}>
            {(at > 0 || page === "more") && <hr role="separator" />}
            <div role="group" aria-label={group.label}>
              {group.rows.map(({ label, icon, run, hint, disabled, danger }) => (
                <button type="button" key={label} role="menuitem" tabIndex={-1} disabled={disabled} aria-label={label} aria-description={hint}
                  className={danger ? "danger" : undefined} onClick={() => {
                    menu.current?.hidePopover();
                    trigger.current?.focus();
                    run?.();
                  }}>
                  {icon}<span>{label}{hint && <small>{hint}</small>}</span>
                </button>
              ))}
              {page === "first" && at === shown.length - 1 && more.length > 0 && (
                <button type="button" role="menuitem" aria-label="More" aria-haspopup="menu" tabIndex={-1} onClick={() => turn("more")}><Ellipsis /><span>More</span><ChevronRight className="options-more" /></button>
              )}
            </div>
          </Fragment>
        ))}
      </Glass>
    </span>
  );
}

/** The header's context use: a small ring filled to the percent used, warning past 80%. */
function ContextRing({ percent }: { percent: number }) {
  const r = 7;
  const around = 2 * Math.PI * r;
  return (
    <svg className={"context-ring-mark" + (percent >= 80 ? " high" : "")} width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r={r} className="ring-track" />
      <circle cx="9" cy="9" r={r} className="ring-fill" strokeDasharray={(around * Math.max(percent, 2)) / 100 + " " + around} transform="rotate(-90 9 9)" />
    </svg>
  );
}

/**
 * Only this leaf follows a reply's text after the chat has switched to its writing state. Each
 * revealed frame asks the view to follow; while a chase runs that reads nothing (transcriptViewport.ts).
 */
function LiveReply({ updates, workspace, files, follow, previews, animate }: { previews?: boolean; animate: boolean; updates: WindowState; workspace: string; files: ChatFiles; follow?: () => void }) {
  const subscribe = useCallback((fn: () => void) => updates.subscribeText(files.chatId, fn), [updates, files.chatId]);
  const text = useSyncExternalStore(subscribe, () => updates.text(workspace, files.chatId));
  const done = !updates.streaming(workspace, files.chatId);
  return <StreamingText chatId={files.chatId} animate={animate} previews={previews} text={text} files={files} done={done} onReveal={follow} />;
}

/** One conversation: header, transcript, pending requests and the composer slot. */
function ChatViewBody({
  updates,
  workspace,
  completions,
  pending,
  onScreen,
  state,
  chat: tail,
  goalAgent,
  bot,
  back,
  botSettings,
  prefill,
  pickModel,
  side,
  dismissSide,
  composer,
  openChat,
  openFreshChat,
  discussAlert,
  quotes,
  setQuotes,
  messageTarget: requestedTarget,
  openProject,
  openTask,
  openWiki,
  openToday,
  openSpace,
  openRoutines,
  openBot,
  newThread,
  threads,
  backTo,
  faceHead,
}: {
  /**
   * Face (src/face): a bot's Main chat opened from Face Home. The header floats over the wash with
   * the menu at the leading edge, the live face centered (it opens the bot's profile) and the
   * model's family mark trailing, before the chat's own tools.
   */
  faceHead?: { menu: ReactNode; mark: ReactNode; profile: (from: HTMLElement) => void; /** What waits outside this Main, for the pill under the face and its panel (src/face/FaceAttention.tsx). `asked` changes when a notification asks for an item. */ waiting?: { count: WaitingCount; list: (close: () => void) => ReactNode; asked?: number } };
  updates: WindowState;
  /** Key of the window's stream store, not the computer used to resolve a file. */
  workspace: string;
  completions: CompletionScroll;
  pending: (Message & { clientMessageId: string })[];
  onScreen: boolean;
  state: State;
  chat: Chat;
  goalAgent?: MessageAgent;
  bot: Bot;
  back: () => void;
  botSettings: () => void;
  prefill: (text: string, append?: boolean) => void;
  pickModel: () => void;
  side?: SideAnswer;
  dismissSide: () => void;
  composer: ReactNode;
  openChat?: (id: string, messageIndex?: number) => void;
  /** Opens a freshly created chat (such as a replacement Main chat) once its snapshot is loaded. */
  openFreshChat?: (id: string) => Promise<void> | void;
  discussAlert: (botId: string, text: string) => Promise<void>;
  quotes: Record<string, string>;
  setQuotes: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  messageTarget?: { chatId: string; index: number };
  openProject?: (id: string) => void;
  openTask?: (id: string) => void;
  /** Opens a wiki page in the Wiki section. */
  openWiki?: (path: string) => void;
  /** Opens Today, for a message that carries one of its items. */
  openToday?: () => void;
  /** Opens a space by id and optionally scrolls to + highlights a panel by key. */
  openSpace?: (spaceId: string, panelKey?: string) => void;
  /** Opens Routines on one routine (by its chat) or on a bot's routines. */
  openRoutines?: (target: { id?: string; botId?: string }) => void;
  /** Opens this bot's page. */
  openBot?: () => void;
  /** Starts a new thread with this chat's bot: the card's Thread button. */
  newThread?: () => void;
  threads?: () => void;
  /** The place Back goes to, by name. A chat with nothing behind it, such as a Main chat, has none. */
  backTo?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const history = useHistory(tail, workspace, onScreen);
  const { chat } = history;
  // Two-state follow FSM: content growth never releases follow; only explicit user scroll/wheel/touch/key intent does.
  const followState = useRef<TranscriptFollow>({ mode: "following" });
  const userIntentUntil = useRef(0);
  const readingBeginning = useRef(false);
  /** Where the glide to the beginning of a reply ends, for as long as it may still be on its way. */
  const beginningAt = useRef(0);
  // When the person last opened or closed a row in the chat (the follow code below holds still just after).
  const opened = useRef(0);
  const [away, setAway] = useState(false);
  // Staged first-frame paint (newest 20 rows on thread open) + selection-safe windowing (120..240, up to 480 with selection).
  const [stagedChatId, setStagedChatId] = useState(chat.id);
  const [stagedFirstFrame, setStagedFirstFrame] = useState(true);
  // How many rows the window holds, and where it starts once it slid toward older rows (null: it ends at the newest).
  const [windowRequest, setWindowRequest] = useState<{ size: number; start: number | null }>({ size: TRANSCRIPT_WINDOW_MIN, start: null });
  const [selectionActive, setSelectionActive] = useState(false);
  const [selectionRange, setSelectionRange] = useState<{ start: number; end: number } | null>(null);
  const [pinnedEntryIndex, setPinnedEntryIndex] = useState<number | null>(null);
  // The jump the reader has since moved away from: it no longer holds the window (transcriptViewport.ts).
  const [releasedPin, setReleasedPin] = useState<ReleasedPin<typeof messageTarget>>(null);
  const pendingAnchor = useRef<RowAnchor | null>(null);
  const windowSentinelRef = useRef<HTMLDivElement>(null);
  const newerSentinelRef = useRef<HTMLDivElement>(null);
  const [todoTarget, setTodoTarget] = useState<string>();
  const todoId = useId();
  const screenMenu = useMenu();
  // The message whose drawer is open (MessageDrawer.tsx).
  const [menu, setMenu] = useState<{
    index: number;
    message: Message;
    cardCapture?: { el: HTMLElement; rect: { x: number; y: number; width: number; height: number }; title?: string };
  }>();
  const [notice, setNotice] = useState("");
  const [showChanges, setShowChanges] = useState(false);
  const [choosingProject, setChoosingProject] = useState(false);
  const hasText = !!state.streams[chat.id];
  // Channels keep a session per member, even with a single agent (desktop/groups.mjs).
  const members = (chat.botIds ?? [])
    .map((id) => state.bots.find((b) => b.id === id))
    .filter((b): b is Bot => !!b);
  // A project's own chat is a group underneath: one agent per message, picked in the composer ("project-chat-v1").
  const group = !!chat.projectChat || !!chat.topicChannel || (chat.botIds?.length ?? 0) >= 2;
  // Own Main replies already have a single identity at the top. Keep attribution for
  // handoffs and deliveries even if they happen to come from the chat's own bot.
  const handoffs = useMemo(() => {
    const ids = new Set<string>();
    if (chat.main) for (const m of chat.messages) if (m.from?.kind === "agent" && m.runId) ids.add(m.runId);
    return ids;
  }, [chat.main, chat.messages]);
  const showSpeaker = (m: Message) => !chat.main || group || !!deliveryName(m) || !!(m.botId && m.botId !== bot.id) || !!(m.runId && handoffs.has(m.runId));
  // A one-bot thread with a name of its own ("New chat" is the name of one that has none yet).
  const threadName = !group && !chat.main && !!chat.title && chat.title !== "New chat";
  const mine = !state.team || !("me" in state.team) || chat.createdBy === state.team.me.memberId;
  const manageChat = mine && teamCan(state, "chats", "manage");
  const ownMain = manageChat && chat.main && chat.createdBy === (state.team && "me" in state.team ? state.team.me.memberId : undefined);
  // The model this chat runs on: its own choice, else (a routine's chat) the routines default, else its bot's, else the global default.
  // The chat's own computer's models: its providers run the turn (the unified view shows several computers).
  const chatHost = listHost(state, chat.hostId);
  const { models } = useModelCatalog(chatHost);
  const defaultProvider = useDefaultProvider(chatHost);
  const model = chat.model ?? chatDefault(state.settings, chat, bot);
  const speaker = group ? state.bots.find((b) => b.id === state.speakers?.[chat.id]) : bot;
  const nameOf = (m: Message) =>
    m.botId ? (state.bots.find((b) => b.id === m.botId)?.name ?? "Removed bot") : bot.name;
  // Sides: only the viewer's own messages are on the right. Another person's are on the left, in a
  // person's tinted bubble, with their name and round picture on the first of a run (src/messageSides.ts).
  const viewer = viewerOf(state);
  const { people: chatPeopleList, directory: mentions } = useMentionDirectory(chatPersons(state, chat), group ? members : [bot], mentionBotFace);
  const personOfMessage = (m: Message): ChatPerson => {
    const id = authorOf(m);
    if (m.from?.kind === "guest") return { id, name: m.from.name + " (guest)" };
    return chatPeopleList.find((person) => person.id === id) ?? { id, name: m.author ? authorName(state, m.author) : "Owner" };
  };
  const messageClass = (message: Message, list: readonly Message[], index: number) =>
    messageSide(message, viewer) !== "person"
      ? message.role
      : "user from-person person-color-" + personColor(authorOf(message)) + (startsPersonRun(list, index, viewer) ? " starts-run" : "");
  /** What stands above a person's message: nothing for the viewer's own (a hidden "You"), and another person's name tag and badge on the first of their run. */
  const personLabel = (m: Message, list: readonly Message[], index: number) => {
    if (messageSide(m, viewer) !== "person") return <b className="visually-hidden">You</b>;
    const person = personOfMessage(m);
    if (!startsPersonRun(list, index, viewer)) return <b className="visually-hidden">{person.name}</b>;
    return (
      <>
        <PersonBadge person={person} size={24} className="person-side-badge" />
        <b className="person-speaker">{person.name}</b>
      </>
    );
  };
  const project = chat.projectId ? state.projects?.find((p) => p.id === chat.projectId) : undefined;
  /** In a project chat, who a person's message went to, and on which model. */
  const agentCaption = (m: Message) => {
    if (!chat.projectChat || !m.agent) return null;
    // Routed by a decision model ("decision-routing-v1"): "Routed to Glory · microsoft-decision-1.1 · 94%".
    if (m.routed) return <small className="message-agent message-routed" title={m.routed.latencyMs !== undefined ? "Decided in " + m.routed.latencyMs + " ms" : undefined}>{routedLabel(m.routed, (id) => state.bots.find((b) => b.id === id)?.name)}</small>;
    const to = state.bots.find((b) => b.id === m.agent!.botId)?.name ?? "Removed bot";
    return <small className="message-agent">{"To " + to + (m.agent.model ? " · " + modelLabel(m.agent.model, models, defaultProvider) : "")}</small>;
  };
  const canSend = teamCan(state, "agents", "chat");
  const canVoice = teamCan(state, "chats", "voice");
  const canControl = teamCan(state, "chats", "control");
  const canManageAgents = teamCan(state, "agents", "manage");
  // "Invite" in the header, when the computer in use keeps chat people and the team has someone to invite.
  const peopleView = chatPeopleView(state, chat);
  const [showPeople, setShowPeople] = useState(false);
  // A bot that lost access to the chat's project can't take new turns here (desktop/access.mjs).
  const blocked = blockedBots(state, chat);
  const mode: ChatMode = chat.mode ?? "default";
  const started = chat.messages.length > 0 || pending.length > 0 || busy0(state, chat.id);
  const busy = busy0(state, chat.id);
  const thinking = state.thinking?.[chat.id];
  const queued = state.queued?.[chat.id] ?? [];
  // Newer preference records use the same three choices as the phone. Keep the older booleans
  // working for profiles and remote hosts created before the setting was split up. The window
  // settles them (chatDisplay.ts), so `thinking` already carries an older `showThinking: false`.
  const thinkingMode = state.settings.thinking ?? (state.settings.showThinking === false ? "hidden" : state.settings.foldThinking === false ? "open" : "folded");
  const stepsMode = state.settings.steps ?? (state.settings.foldTools ? "folded" : "open");
  // Work in chat controls the live presentation. Updates, Thinking, and Tool calls
  // independently control whether each kind shows in the chat at all.
  const work = state.settings.work ?? "lines";
  const showTools = state.settings.tools !== false;
  const { showThinking, showUpdates, liveThinking, liveStream, liveIntent } = liveTurnDisplay({
    settings: { showThinking: state.settings.showThinking !== false, showUpdates: state.settings.showUpdates },
    stream: state.streams[chat.id],
    thinking,
    intent: state.intents[chat.id],
  });
  const foldFinishedSteps = state.settings.foldFinishedSteps ?? state.settings.foldTools !== false;
  const islandMode = false;
  // This chat's turns, the same list (and map) while none of them changed: a turn elsewhere leaves them be.
  const summaries = useSameList(useMemo(() => state.runs.filter((r) => r.chatId === chat.id), [state.runs, chat.id]));
  const [openedRuns, setOpenedRuns] = useState<ReadonlySet<string>>(() => new Set());
  const chatRuns = useRunDetails(summaries, openedRuns, chat.id, chat.activeFork);
  const runs = useMemo(() => new Map(chatRuns.map((r) => [r.id, r])), [chatRuns]);
  // Settings › Chat › Show usage under replies (synced chatDisplay): a faint line under the last finished reply of each turn.
  const usageLine = state.settings.chatDisplay?.usageLine === true ? (state.settings.chatDisplay.usageLineShows ?? "cost") : null;
  const chatApiByRun = useMemo(() => (usageLine === "cost" ? runningApi(chatRuns as unknown as CostRun[]) : null), [usageLine, chatRuns]);
  const lastReplyOfRun = useMemo(() => {
    const last = new Map<string, number>();
    if (!usageLine) return last;
    chat.messages.forEach((message, index) => {
      if (message.role === "assistant" && !message.interim && !isSilentMessage(message) && message.runId) last.set(message.runId, index);
    });
    return last;
  }, [usageLine, chat.messages]);
  // The last finished reply of each turn: where its tag goes.
  const turnReplyOf = useMemo(() => {
    const last = new Map<string, number>();
    chat.messages.forEach((message, index) => {
      if (message.role === "assistant" && !message.interim && !isSilentMessage(message) && message.runId) last.set(message.runId, index);
    });
    return last;
  }, [chat.messages]);
  const routeName = (id: string) => modelLabel({ model: id }, models, defaultProvider);
  // The tag under a turn's last reply: its model, mode and route. A click opens the Route tab on that turn.
  const turnTagUnder = (m: Message, index: number) => {
    if (m.role !== "assistant" || !m.runId || turnReplyOf.get(m.runId) !== index) return null;
    const run = runs.get(m.runId);
    if (!run || run.status === "Working") return null;
    // In a group chat each member's reply ran on its own model, and a reply doesn't record which: the run's last
    // model may be another member's, so the tag leaves the model out rather than name the wrong one.
    return <TurnTag run={group ? { ...run, model: undefined } : run} name={routeName} open={() => inspectNow.current("route", run.id)} />;
  };
  const usageUnder = (m: Message, index: number) => {
    if (!usageLine || m.role !== "assistant" || !m.runId || lastReplyOfRun.get(m.runId) !== index) return null;
    const run = runs.get(m.runId);
    const line = run ? chatLine(run as CostRun, usageLine, chatApiByRun?.get(run.id)) : null;
    // Shown only: never part of the message, so it is not copied, exported, read aloud or sent to a model.
    return line ? <small className="usage-line" aria-label={"Usage: " + line}>{line}</small> : null;
  };
  const latest = chat.main ? chatRuns.find(run => run.forkId === chat.activeFork) : chatRuns[0];
  // A question whose turn went on without an answer waits behind the ones a turn is waiting on, and is not "waiting" for the turn.
  const requests = chatRequests(state.requests, chat.id).sort((a, b) => Number(!!a.detached) - Number(!!b.detached));
  const todos = sessionTodos(latest?.todos, chat.todos ?? chatRuns.find((run) => run.todos)?.todos) ?? [];
  const hasTodos = showTodoPill(todos, latest?.status);
  // Each turn's messages, by turn: the same list for a turn while its messages are the same, so its row holds still.
  const ownedKept = useRef(new Map<string, readonly Owned[]>());
  const ownedByRun = useMemo(() => {
    const lists = new Map<string, Owned[]>();
    const repeated = replayedPart();
    chat.messages.forEach((message, index) => {
      const owner = messageTimelineOwner(message);
      if (!owner || repeated(message)) return;
      const list = lists.get(owner);
      if (list) list.push({ message, index });
      else lists.set(owner, [{ message, index }]);
    });
    const kept = new Map<string, readonly Owned[]>();
    for (const [id, list] of lists) {
      const old = ownedKept.current.get(id);
      kept.set(id, old && old.length === list.length && old.every((item, at) => item.message === list[at].message && item.index === list[at].index) ? old : list);
    }
    ownedKept.current = kept;
    return kept;
  }, [chat.messages]);
  const lastUserRun = useMemo(() => {
    for (let at = chat.messages.length - 1; at >= 0; at--) {
      const m = chat.messages[at];
      if (m.role === "user" && m.runId) return m.runId;
    }
    return undefined;
  }, [chat.messages]);
  // What the chat's bot is doing now; when a reply ends, the avatar plays how it went once.
  const activity = chatActivity(state, chat.id);
  const face = useOutcome(activity, !!latest && failed.includes(latest.status), {
    idleSince: chat.messages.length ? chat.time : undefined,
  });
  const doing = activityLabel(activity);
  // What the work pane beside the chat holds (desk/workPane.ts, SidePane.tsx). A chat starts without
  // one, and only the person's own press opens it.
  const conversation = useRef<HTMLDivElement>(null);
  const layout = useWorkLayout(conversation);
  const [paneOf, setPaneOf] = useState<{ chatId: string; work: WorkState }>();
  const beside = paneOf?.chatId === chat.id ? paneOf.work : NO_WORK;
  const changeWork = useCallback((next: (work: WorkState) => WorkState) =>
    setPaneOf((now) => ({ chatId: chat.id, work: next(now?.chatId === chat.id ? now.work : NO_WORK) })), [chat.id]);
  const [pull, setPull] = useState<{ url: string; chatId: string }>();
  const [appRequest, setAppRequest] = useState<{ target: string; runId: string; cardId: string; mode: AppMode }>();
  const [preview, setPreview] = useState<(FilePreview & { chatId: string })>();
  const [gallery, setGallery] = useState<(MediaGalleryOpen & { chatId: string })>();
  // A click on a turn's work: the side pane's Activity or Crew tab on that turn (ActivityInspector.tsx).
  const [inspect, setInspect] = useState<Inspect & { chatId: string }>();
  // A worker in the transcript and the Agents menu use the same inspector.
  const [inspectWorker, setInspectWorker] = useState<InspectWorker & { chatId: string }>();
  const inspectSeq = useRef(0);
  const chatWorkers = useMemo(() => (showsWorkers(state) ? workersOf(state.childWork, chat.id, chat) : []), [state.childWork, state.remote?.using, chat.id, chat.main, chat.activeFork]);
  const workersByRun = useMemo(() => {
    const byRun = new Map<string, typeof chatWorkers>();
    for (const worker of showsWorkers(state) ? workOf(state.childWork, chat.id, chat) : []) {
      const rows = byRun.get(worker.runId);
      if (rows) rows.push(worker);
      else byRun.set(worker.runId, [worker]);
    }
    return byRun;
  }, [state.childWork, state.remote?.using, chat.id, chat.main, chat.activeFork]);
  const background = useMemo(() => (showsWorkers(state) ? backgroundOf(state.childWork, chat.id, chat) : []), [state.childWork, state.remote?.using, chat.id, chat.main, chat.activeFork]);
  const backgroundPill = backgroundLabel(background);
  const [backgroundOpen, setBackgroundOpen] = useState<string>();
  const backgroundPanel = backgroundOpen === chat.id && background.length > 0;
  const routedRequests = foregroundRequests(requests, chatWorkers);
  const turnWaits = routedRequests.some(request => !request.detached);
  const latestJobs = useMemo(() => latest ? backgroundWork(latest, workersByRun.get(latest.id) ?? []) : [], [latest, workersByRun]);
  // With tool rows hidden, keep Crew reachable even when its command outlives
  // the reply and a newer turn takes over Activity. Agents has its own menu item.
  const backgroundMenu = () => {
    let recent: string | undefined;
    for (const run of chatRuns) {
      if (chat.main && run.forkId !== chat.activeFork) continue;
      const crew = backgroundWork(run, workersByRun.get(run.id) ?? []).filter(job => !job.worker);
      if (crew.some(job => job.status === "running")) return () => inspectNow.current("crew", run.id);
      if (crew.length) recent ??= run.id;
    }
    const targetRun = recent;
    return targetRun ? () => inspectNow.current("crew", targetRun) : undefined;
  };
  const teammate = teammateThreads(chatWorkers);
  const openWorkerChat = useContext(OpenWorkerChat);
  const openWorker = useCallback((workerId: string) => {
    const thread = chatWorkers.find((row) => row.delegated && row.id === workerId);
    if (thread && openWorkerChat) return openWorkerChat(thread);
    setInspectWorker({ chatId: chat.id, workerId, seq: ++inspectSeq.current });
    showDetail("agents");
  }, [chat.id, chatWorkers, openWorkerChat]);
  const panels = chat.pane?.panels ?? [];
  const paneShown = workShown(beside);
  const workButton = useRef<HTMLButtonElement>(null);
  // With no room for both, the work lies over the chat, which stays mounted with its draft and voice.
  const paneCovers = paneShown && layout !== "split";
  const paneBeside = paneShown && !paneCovers;
  // Another chat starts without a pane. Resizing the same one keeps what it shows.
  useEffect(() => { setPaneOf(undefined); setPreview(undefined); setPull(undefined); }, [chat.id]);
  // The person opens the pane: the app hears of it, so what is in front counts as seen.
  const shownNow = useRef(paneShown);
  shownNow.current = paneShown;
  const opening = () => { if (!shownNow.current) paneAction(chat.id, "opened"); };
  /** An item, over whatever was there: a panel's id, or one of the app's own views. */
  const showItem = (item: string) => {
    opening();
    if (panels.some((p) => p.id === item) && chat.pane?.active !== item) paneAction(chat.id, "select", item);
    changeWork((now) => openItem(now, item));
  };
  const showItemNow = useRef(showItem);
  showItemNow.current = showItem;
  /** A detail lies over the item that is open, and closing it gives that item back. */
  const showDetail = useCallback((detail: WorkDetailId) => changeWork((now) => openDetail(now, detail)), [changeWork]);
  const [hosted, setHosted] = useState<HostedDetail>();
  useDetailHost((detail) => {
    setHosted(detail);
    changeWork((now) => enterDetail(now, "hosted"));
  }, () => {
    setHosted(undefined);
    changeWork((now) => dropDetail(now, "hosted"));
  });
  // Something else took its place: its owner hears that it is closed.
  const hostedShown = beside.details.includes("hosted");
  useEffect(() => { if (hosted && !hostedShown) hosted.close(); }, [hosted, hostedShown]);
  const inspectNow = useRef((tab: Inspect["tab"], runId: string, select?: string) => {});
  inspectNow.current = (tab, runId, select) => {
    setInspect({ chatId: chat.id, tab, runId, select, seq: ++inspectSeq.current });
    showDetail(tab);
  };
  const openerFor = (runId: string) => (key?: string) => inspectNow.current("activity", runId, key);
  const jobOpenerFor = (runId: string) => (job: WorkJob) => job.worker ? openWorker(job.id) : inspectNow.current("crew", runId, job.id);
  // Its page beside the chat: a helper's history, or the command's output while its turn is loaded here.
  const backgroundOpener = (row: ChildWorkRow) => {
    if (row.kind === "command" && !runs.has(row.runId)) return undefined;
    return () => {
      setBackgroundOpen(undefined);
      if (row.kind === "command") inspectNow.current("crew", row.runId, row.id);
      else openWorker(row.id);
    };
  };
  const hostId = state.remote?.using?.id;
  const computer = state.remote?.using;
  const [watching, setWatching] = useState<{ hostId: string; chatId: string } | null>(null);
  const closeComputer = useCallback(() => setWatching(null), []);
  const openComputer = () => {
    if (computer && !computer.member && computer.state === "online") setWatching({ hostId: computer.id, chatId: chat.id });
  };
  useEffect(() => {
    if (!onScreen || computer?.state !== "online" || watching?.hostId !== hostId || watching?.chatId !== chat.id) setWatching(null);
  }, [onScreen, computer?.state, hostId, chat.id, watching]);
  // A chat of another computer, shown alone or among this one's (unified IDs start "rh~").
  const remoteHost = !!state.remote?.using || chat.id.startsWith("rh~");
  // The index's revision: a reply's attachments are recorded just after it is written, so its paths are checked again then.
  const artifactRevision = state.artifacts?.revision ?? 0;
  const stateNow = useRef(state);
  stateNow.current = state;
  const files = useMemo<ChatFiles>(() => ({
    chatId: chat.id,
    botId: bot.id,
    hostId,
    remote: remoteHost,
    revision: artifactRevision,
    preview: (file: FilePreview) => {
      if (isMarkdownFile(file.item)) return openMarkdown(file.item, file.local);
      if (isPdfFile(file.item)) {
        openPdf({ item: file.item, local: file.local, host: pdfHost(stateNow.current), chatId: chat.id });
        return showItemNow.current("pdf");
      }
      setPreview({ ...file, chatId: chat.id });
      showItemNow.current("file");
    },
    openGallery: (open: MediaGalleryOpen) => {
      setGallery({ ...open, chatId: chat.id });
    },
  }), [chat.id, bot.id, hostId, remoteHost, artifactRevision]);
  // The last item, for the header's button: closing the pane keeps the way back to the same thing.
  const lastItem = useRef<{ chatId: string; item: string } | undefined>(undefined);
  useEffect(() => { if (beside.item) lastItem.current = { chatId: chat.id, item: beside.item }; }, [chat.id, beside.item]);
  const reopens = (): string | undefined => {
    const last = lastItem.current?.chatId === chat.id ? lastItem.current.item : undefined;
    const kept = last === "file" ? preview?.chatId === chat.id : last === "pull" ? pull?.chatId === chat.id
      : last === "pdf" ? pdfStore.get().current?.chatId === chat.id : last === "files" || last === "artifacts" || last === "computer" || panels.some((p) => p.id === last);
    return last && kept ? last : frontPanel(panels, chat.pane?.active)?.id;
  };
  const hideWork = () => {
    // An app shown beside the chat goes with the pane; its card in the chat stays.
    setAppRequest(current => current?.mode === "pip" ? undefined : current);
    changeWork(() => NO_WORK);
  };
  // The person closes what is in front: a detail gives back the item under it, an item closes the pane.
  const closeWork = () => {
    const next = closeTop(beside);
    if (workShown(next)) return changeWork(() => next);
    hideWork();
    if (beside.item) paneAction(chat.id, "closed");
  };
  // Focus comes back to where the person was in the chat, or to the button that opens the work.
  const chatFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const seen = (e: FocusEvent) => { if (e.target instanceof HTMLElement && main.current?.contains(e.target)) chatFocus.current = e.target; };
    document.addEventListener("focusin", seen);
    return () => document.removeEventListener("focusin", seen);
  }, []);
  const [paneBefore, coverBefore] = [useRef(paneShown), useRef(paneCovers)];
  useLayoutEffect(() => {
    const gone = paneBefore.current && !paneShown, uncovered = coverBefore.current && !paneCovers;
    paneBefore.current = paneShown;
    coverBefore.current = paneCovers;
    const at = document.activeElement;
    if (!(gone || uncovered) || (at && at !== document.body && !(uncovered && at.classList.contains("work-name")))) return;
    const back = chatFocus.current;
    (back?.isConnected && main.current?.contains(back) ? back : workButton.current)?.focus({ preventScroll: true });
  }, [paneShown, paneCovers]);
  usePaneAsk(state, chat, (close, panelId) => {
    if (close) return hideWork();
    if (panelId === null) return showDetail("chat");
    const id = panelId ?? frontPanel(panels, chat.pane?.active)?.id;
    if (id) showItem(id);
  }, true);
  useEffect(() => {
    if (!paneShown || !onScreen) return;
    return window.botkins.onPrefill(({ chatId }) => {
      if (chatId !== chat.id) return;
      // The draft needs to be visible after a frame supplies a response.
      if (paneCovers) hideWork();
      requestAnimationFrame(() => main.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus());
    });
  }, [paneShown, onScreen, chat.id, paneCovers]);
  const unseen = !paneShown && panels.some((p) => p.unseen);
  // Paging older rows is not a send. Follow the absolute position of the latest user message.
  const userCount = useMemo(() => {
    for (let i = tail.messages.length - 1; i >= 0; --i) if (tail.messages[i].role === "user") return (tail.loaded?.from ?? 0) + i + 1;
    return 0;
  }, [tail.messages, tail.loaded?.from]);
  const sentCount = userCount + queued.length + pending.length;
  // Media and cards the chat's replies already show, so a folded update does not show them twice.
  const seenStandalone = useMemo(() => collectReplyMediaAndSurfaces(chat.messages), [chat.messages]);
  const loadedFrom = chat.loaded?.from ?? 0;
  useLayoutEffect(() => {
    if (import.meta.env?.VITE_BOTKINS_TIMING === "1" && onScreen && !paneCovers) return renderedAnswer(chat.id, loadedFrom, chat.messages, runs);
  }, [onScreen, paneCovers, chat.id, loadedFrom, chat.messages, runs]);
  const marker = chat.main ? chat.canvasClear : undefined;
  const [searching, setSearching] = useState(false);
  const [railVisible, setRailVisible] = useState(false);
  const outline = useTranscriptIndex(chat, onScreen && searching ? "find" : onScreen && railVisible ? "rail" : undefined);
  const [localJump, setLocalJump] = useState<{
    target: { chatId: string; index: number }; fork?: string; requested: typeof requestedTarget;
  }>();
  const messageTarget = localJump && localJump.requested === requestedTarget && localJump.fork === chat.activeFork && localJump.target.chatId === chat.id
    ? localJump.target : requestedTarget;
  const locate = useCallback((index: number) => {
    setLocalJump({ target: { chatId: chat.id, index }, fork: chat.activeFork, requested: requestedTarget });
  }, [chat.id, chat.activeFork, requestedTarget]);
  const openFind = useRef<(() => void) | null>(null);
  // A jump can stay selected after landing. A later clear supersedes that jump.
  const [jump, setJump] = useState({ target: messageTarget, at: marker?.at });
  if (jump.target !== messageTarget) setJump({ target: messageTarget, at: marker?.at });
  const inspecting = marker && (searching || (jump.at === marker.at && messageTarget?.chatId === chat.id && messageTarget.index < marker.before));
  const before = inspecting ? 0 : marker?.before;
  const timelineBusy = latest?.status === "Working";
  const answering = timelineBusy && !!liveStream && !foregroundStep(latest.steps);
  // Folding a turn would drop text the person has selected in it, so it waits for the selection.
  const [openTurn, setOpenTurn] = useState<string>();
  if (timelineBusy ? openTurn !== latest.id : openTurn && (openTurn !== latest?.id || !selectionActive)) setOpenTurn(timelineBusy ? latest.id : undefined);
  const heldTurn = !timelineBusy && selectionActive && openTurn === latest?.id ? openTurn : undefined;
  const oldTaskCards = useMemo(() => supersededTaskCards(chat.messages), [chat.messages]);
  // Updates kept out of the conversation (shared/chatUpdates.ts): a pill under the face counts the
  // unseen ones and opens them. An older computer can't keep what was seen, so there they stay.
  const updatesHost = state.remote?.using ?? state.remote?.unifiedHosts?.find((host) => host.id === chat.hostId);
  const tucks = !!faceHead && !searching && (!updatesHost || !!updatesHost.capabilities?.includes(CHAT_UPDATES_CAP)) && tucksUpdates(chat, chat.messages, loadedFrom);
  const [seenHere, setSeenHere] = useState<{ id: string; at: number }>();
  const here = seenHere?.id === chat.id ? seenHere.at : undefined;
  const seenAt = chat.updatesSeenAt === undefined && here === undefined ? undefined : Math.max(chat.updatesSeenAt ?? 0, here ?? 0);
  const routineNews = state.settings.notifications?.routines !== false;
  const found = useMemo(
    () => (tucks ? chatUpdates(chat.messages, loadedFrom, seenAt, { nameOf: (id) => state.bots.find((b) => b.id === (id ?? chat.botId))?.name, turnHere: (id) => runs.has(id), routines: routineNews }) : undefined),
    [tucks, chat.messages, loadedFrom, seenAt, state.bots, chat.botId, runs, routineNews],
  );
  // The one a search or a link goes to stays in the chat.
  const [landed, setLanded] = useState(messageTarget);
  if (messageTarget && messageTarget !== landed) setLanded(messageTarget);
  const tuckedKey = found?.all
    .filter((one) => !(landed?.chatId === chat.id && landed.index === one.index))
    .map((one) => one.index - loadedFrom).join() ?? "";
  const tucked = useMemo(() => new Set(tuckedKey ? tuckedKey.split(",").map(Number) : []), [tuckedKey]);
  const [updatesOpen, setUpdatesOpen] = useState<{ chatId: string; since: number }>();
  const outside = faceHead?.waiting;
  const updatesPanel = updatesOpen?.chatId === chat.id && (found || outside) ? updatesOpen : undefined;
  const closeUpdates = () => setUpdatesOpen(undefined);
  // Its panel is closed on the way back to a chat. A notification for something that waits opens it, once.
  const [panelKept, setPanelKept] = useState<string>();
  if (updatesPanel && panelKept !== chat.id) setPanelKept(chat.id);
  useEffect(() => {
    setUpdatesOpen(undefined);
    setBackgroundOpen(undefined);
  }, [chat.id]);
  useEffect(() => {
    if (!outside?.asked || outside.asked <= askedShown) return;
    askedShown = outside.asked;
    setBackgroundOpen(undefined);
    setUpdatesOpen({ chatId: chat.id, since: found?.since ?? 0 });
  }, [chat.id, outside?.asked]);
  // Also one that arrives while the panel is open.
  useEffect(() => {
    if (!updatesPanel || !found || found.latest <= (seenAt ?? 0)) return;
    setSeenHere({ id: chat.id, at: found.latest });
    void window.botkins.setChatFlags(chat.id, { updatesSeenAt: found.latest }).catch(() => {});
  }, [updatesPanel, found, seenAt, chat.id]);
  const { fresh: freshUpdates, earlier: earlierUpdates } = panelUpdates(found?.all ?? [], updatesPanel?.since ?? found?.since ?? 0);
  const { needs, news } = outside?.count ?? NOTHING_WAITS;
  const updatesPill = freshUpdates.length || needs || news ? updatesLabel(freshUpdates, needs, news) : undefined;
  const displayEntries = useMemo(
    () => {
      const page = canvasPage(chat.messages, loadedFrom, before);
      const entries = chatDisplayEntries(page.messages, runs, timelineBusy ? latest : undefined);
      // Row actions and timeline events use indices into the full loaded page.
      if (page.skip) for (const entry of entries) if (entry.kind === "message") entry.index += page.skip;
      return oldTaskCards.size || tucked.size ? entries.filter(entry => entry.kind !== "message" || (!oldTaskCards.has(entry.index) && !tucked.has(entry.index))) : entries;
    },
    [chat.messages, runs, timelineBusy, latest, loadedFrom, before, oldTaskCards, tucked],
  );
  // Staged first-frame paint (newest 20 rows on thread open) + selection-safe windowing (120..240, up to 480 with selection).
  const isStagedFirstFrame = stagedChatId !== chat.id || stagedFirstFrame;
  const targetPinnedEntry = useMemo(() => {
    if (!messageTarget || messageTarget.index < loadedFrom) return pinnedEntryIndex;
    const idx = displayEntries.findIndex(
      (entry) =>
        (entry.kind === "message" && loadedFrom + entry.index === messageTarget.index) ||
        (entry.kind === "timeline" &&
          chat.messages.some(
            (m, i) => loadedFrom + i === messageTarget.index && messageTimelineOwner(m) === entry.run.id,
          )),
    );
    return idx >= 0 ? idx : pinnedEntryIndex;
  }, [messageTarget, loadedFrom, displayEntries, chat.messages, pinnedEntryIndex]);
  const windowPin = activePin(targetPinnedEntry, messageTarget, releasedPin);
  const heldPin = useRef<ReleasedPin<typeof messageTarget>>(null);
  heldPin.current = windowPin == null ? null : { pin: windowPin, target: messageTarget };
  // The reader moves the window: the jump's row no longer holds it.
  const releasePin = useCallback(() => {
    if (heldPin.current) setReleasedPin(heldPin.current);
  }, []);
  // The same object while the window's rows are the same, so a step that changes nothing (a
  // selection holds the window in place) does not start the markers' watch again.
  const keptWindow = useRef<ReturnType<typeof computeTranscriptWindow> | null>(null);
  const computedWindow = useMemo(
    () =>
      computeTranscriptWindow({
        totalRows: displayEntries.length,
        stagedFirstFrame: isStagedFirstFrame,
        requestedWindowSize: windowRequest.size,
        requestedStart: windowRequest.start,
        selectionActive,
        pinnedEntryIndex: windowPin,
        selectionRange,
      }),
    [displayEntries.length, isStagedFirstFrame, windowRequest, selectionActive, windowPin, selectionRange],
  );
  const held = keptWindow.current;
  const transcriptWindow =
    held && held.start === computedWindow.start && held.end === computedWindow.end && held.cap === computedWindow.cap && held.hasOlder === computedWindow.hasOlder && held.hasNewer === computedWindow.hasNewer
      ? held
      : computedWindow;
  keptWindow.current = transcriptWindow;
  // Run placement needs only the summary. Pull steps for mounted rows and let go
  // of them when they leave the transcript window, even after a long scroll.
  useEffect(() => {
    const next = new Set<string>();
    if (onScreen && chat.loaded?.open) {
      for (let i = transcriptWindow.start; i < transcriptWindow.end; i++) {
        const entry = displayEntries[i];
        const id = entry.kind === "timeline" ? entry.run.id : messageTimelineOwner(entry.message);
        if (id) next.add(id);
      }
    }
    if (next.size !== openedRuns.size || [...next].some(id => !openedRuns.has(id))) setOpenedRuns(next);
  }, [displayEntries, transcriptWindow, onScreen, chat.loaded?.open, openedRuns]);
  // While the window slid toward older rows, the end of the scroller is not the end of the chat.
  const hasNewer = useRef(false);
  hasNewer.current = transcriptWindow.hasNewer;

  // Two-state follow FSM + interruptible rAF exponential chase (src/transcriptViewport.ts).
  const isAtEnd = () => {
    const el = scroller.current;
    return !el || (!hasNewer.current && isAtScrollEnd(el.scrollHeight, el.scrollTop, el.clientHeight));
  };
  const chaser = useMemo(
    () =>
      createScrollChaser({
        onInterrupt: () => {
          const el = scroller.current;
          const end = el ? !hasNewer.current && isAtScrollEnd(el.scrollHeight, el.scrollTop, el.clientHeight) : false;
          followState.current = transitionFollow(followState.current, { type: "user-scroll", atEnd: end });
          setAway(followState.current.mode !== "following");
        },
      }),
    [],
  );
  useEffect(() => () => chaser.cancel(), [chaser]);
  const setFollowState = useCallback((next: TranscriptFollow) => {
    followState.current = next;
    setAway(next.mode !== "following");
  }, []);
  const toBottom = useCallback(() => {
    readingBeginning.current = false;
    const el = scroller.current;
    // A window that slid toward older rows goes back to the newest; the snap follows once they are drawn.
    if (hasNewer.current) {
      releasePin();
      setWindowRequest({ size: TRANSCRIPT_WINDOW_MIN, start: null });
    }
    setFollowState(transitionFollow(followState.current, { type: "reset-to-bottom" }));
    if (el) chaser.snap(el);
  }, [chaser, setFollowState, releasePin]);
  // Scroll to latest message: chases down smoothly and re-locks follow. User scroll cancels on frame 1.
  const glideToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    readingBeginning.current = false;
    if (hasNewer.current) {
      // The newest rows are not drawn: draw them, then land at the end at once.
      releasePin();
      setWindowRequest({ size: TRANSCRIPT_WINDOW_MIN, start: null });
      setFollowState(transitionFollow(followState.current, { type: "jump-to-latest" }));
      return;
    }
    setFollowState(transitionFollow(followState.current, { type: "jump-to-latest" }));
    chaser.chase(el);
  };
  const noteUserScrollIntent = useCallback(() => {
    userIntentUntil.current = Date.now() + 250;
    chaser.cancel();
    readingBeginning.current = false;
  }, [chaser]);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const highlightedRow = useRef<HTMLElement | null>(null);
  useEffect(() => () => {
    clearTimeout(highlightTimer.current);
    highlightedRow.current?.classList.remove("timeline-jump-highlight");
    highlightedRow.current = null;
  }, [chat.id]);
  const jumpToTimelineAnchor = useCallback(
    (anchor: TimelineAnchor, options: { highlight: boolean; instant?: boolean }) => {
      const el = scroller.current;
      if (!el) return;
      const scrollToRow = (row: HTMLElement) => {
        chaser.cancel();
        readingBeginning.current = false;
        const targetTop = Math.max(
          0,
          el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - Math.min(el.clientHeight * 0.24, 140),
        );
        const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollTo({ top: targetTop, behavior: options.instant || reduced ? "instant" : "smooth" });
        // The end of a window that slid toward older rows is not the end of the chat: nothing to follow there.
        const end = !hasNewer.current && isAtScrollEnd(el.scrollHeight, targetTop, el.clientHeight);
        setFollowState(end ? { mode: "following" } : { mode: "released", atEnd: false });
        if (options.highlight) {
          clearTimeout(highlightTimer.current);
          highlightedRow.current?.classList.remove("timeline-jump-highlight");
          void row.offsetWidth;
          row.classList.add("timeline-jump-highlight");
          highlightedRow.current = row;
          highlightTimer.current = setTimeout(() => {
            row.classList.remove("timeline-jump-highlight");
            if (highlightedRow.current === row) highlightedRow.current = null;
          }, 1650);
        }
      };
      const row = document.getElementById(`message-${chat.id}-${anchor.messageIndex}`);
      if (row && el.contains(row)) {
        scrollToRow(row);
        return;
      }
      if (anchor.messageIndex < loadedFrom) {
        locate(anchor.messageIndex);
        return;
      }
      // Target sits above the current DOM window: pin its entry index and scroll once mounted.
      const entryIdx = displayEntries.findIndex(
        (entry) =>
          (entry.kind === "message" && loadedFrom + entry.index === anchor.messageIndex) ||
          (entry.kind === "timeline" &&
            chat.messages.some(
              (m, idx) => loadedFrom + idx === anchor.messageIndex && messageTimelineOwner(m) === entry.run.id,
            )),
      );
      if (entryIdx >= 0) {
        setReleasedPin(null);
        setPinnedEntryIndex(entryIdx);
        requestAnimationFrame(() => {
          const mounted = document.getElementById(`message-${chat.id}-${anchor.messageIndex}`);
          if (mounted && el.contains(mounted)) scrollToRow(mounted);
        });
      }
    },
    [chat.id, chat.messages, chaser, displayEntries, loadedFrom, setFollowState, locate],
  );
  // The composer floats over the bottom of the messages. Its height, kept in --compose-room on the
  // middle column, is the room the messages leave at their end, so the newest rests just above it.
  const main = useRef<HTMLDivElement>(null);
  const composeArea = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const column = main.current;
    const area = composeArea.current;
    if (!column || !area) return;
    const measure = () => column.style.setProperty("--compose-room", area.offsetHeight + "px");
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(area);
    return () => sizes.disconnect();
  }, []);
  // The header floats over the top of the messages. With pills under the face it reaches lower, more so
  // when they wrap, and --head-room on the middle column is the room the messages leave for it. Only a
  // chat that is at its top moves with it: the newest stays at the end, and a reader's row where it is.
  const pillsShown = !!faceHead && !!(updatesPill || updatesPanel || backgroundPill || backgroundPanel);
  useLayoutEffect(() => {
    const column = main.current;
    const el = scroller.current;
    const pills = column?.querySelector<HTMLElement>(".face-pills");
    if (!column || !el) return;
    let room = parseFloat(column.style.getPropertyValue("--head-room")) || HEAD_ROOM;
    const measure = () => {
      // A chat that isn't shown has no size to measure.
      if (!el.clientHeight) return;
      const next = pills ? Math.max(HEAD_ROOM, Math.ceil(pills.getBoundingClientRect().bottom - el.getBoundingClientRect().top) + PILLS_GAP) : HEAD_ROOM;
      if (next === room) return;
      const grew = next - room;
      room = next;
      const following = followState.current.mode === "following";
      const gliding = readingBeginning.current && Math.abs(el.scrollTop - beginningAt.current) > 1;
      const anchor = following || gliding || el.scrollTop < 1 ? null : captureRowAnchor(el);
      column.style.setProperty("--head-room", next + "px");
      if (following) chaser.snap(el);
      else if (gliding) el.scrollTo({ top: (beginningAt.current += grew), behavior: "smooth" });
      else if (holdRowAnchor(el, anchor)) beginningAt.current += grew;
    };
    measure();
    if (!pills || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(pills);
    sizes.observe(el);
    return () => sizes.disconnect();
  }, [pillsShown, chaser]);
  // Staged first-frame paint: render newest 20 rows synchronously on thread open, then backfill
  // via afterPaint + startTransition while anchoring visible [data-mid] rows.
  useEffect(() => {
    setStagedChatId(chat.id);
    setStagedFirstFrame(true);
    setWindowRequest({ size: TRANSCRIPT_WINDOW_MIN, start: null });
    setPinnedEntryIndex(null);
    setReleasedPin(null);
    pendingAnchor.current = null;
    const cancel = afterPaint(() => {
      const el = scroller.current;
      if (el && followState.current.mode !== "following") {
        pendingAnchor.current = captureRowAnchor(el);
      }
      startTransition(() => {
        setStagedFirstFrame(false);
      });
    });
    return cancel;
  }, [chat.id]);
  // Preserve viewport position across staged backfill or top-of-window expansion using [data-mid] anchors.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (pendingAnchor.current) {
      const anchor = pendingAnchor.current;
      pendingAnchor.current = null;
      holdRowAnchor(el, anchor);
    } else if (followState.current.mode === "following") {
      chaser.snap(el);
    }
  }, [transcriptWindow.start, transcriptWindow.end, loadedFrom, isStagedFirstFrame, chaser]);
  // Load older rows as the reader nears the top marker (1.5x viewport lookahead): the window grows
  // to its cap (240, or 480 with a selection), then slides, letting go of its newest rows; nearing
  // the bottom marker of a slid window brings them back. The first visible row stays where it is.
  useEffect(() => {
    const el = scroller.current;
    if (!el || isStagedFirstFrame || typeof IntersectionObserver === "undefined") return;
    const cap = selectionActive ? TRANSCRIPT_WINDOW_SELECTION_MAX : TRANSCRIPT_WINDOW_MAX;
    const margin = Math.max(240, Math.round(el.clientHeight * 1.5));
    const observers: IntersectionObserver[] = [];
    let current = true;
    const watch = (marker: HTMLElement | null, direction: "older" | "newer") => {
      if (!marker) return;
      const io = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          io.disconnect();
          if (direction === "older" && !transcriptWindow.hasOlder && history.earlier) {
            void pageBefore(chat, loadedFrom).then(page => {
              if (!current) return;
              pendingAnchor.current = captureRowAnchor(el);
              releasePin();
              history.prepend(page);
              setWindowRequest({ size: cap, start: Math.max(0, page.messages.length - TRANSCRIPT_WINDOW_MIN / 2) });
            }).catch(error => { if (current) setNotice(String(error)); });
            return;
          }
          pendingAnchor.current = captureRowAnchor(el);
          releasePin();
          setWindowRequest(slideTranscriptWindow(transcriptWindow, direction, { totalRows: displayEntries.length, cap }));
        },
        { root: el, rootMargin: direction === "older" ? `${margin}px 0px 0px 0px` : `0px 0px ${margin}px 0px` },
      );
      io.observe(marker);
      observers.push(io);
    };
    if (transcriptWindow.hasOlder || history.earlier) watch(windowSentinelRef.current, "older");
    if (transcriptWindow.hasNewer) watch(newerSentinelRef.current, "newer");
    return () => { current = false; observers.forEach((io) => io.disconnect()); };
  }, [transcriptWindow, displayEntries.length, isStagedFirstFrame, selectionActive, chat.id, chat.activeFork, chat.loaded?.revision, history.earlier, loadedFrom, releasePin]);
  // Selection-safe windowing: monitor active text selection inside the transcript and widen cap up to 480 rows.
  useEffect(() => {
    const onSelectionChange = () => {
      const el = scroller.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.isCollapsed || !sel.rangeCount) {
        setSelectionActive((prev) => (prev ? false : prev));
        setSelectionRange((prev) => (prev ? null : prev));
        return;
      }
      const range = sel.getRangeAt(0);
      if (!el.contains(range.startContainer) && !el.contains(range.endContainer)) {
        setSelectionActive((prev) => (prev ? false : prev));
        setSelectionRange((prev) => (prev ? null : prev));
        return;
      }
      const entryIndexOf = (node: Node): number | null => {
        const elem = node instanceof Element ? node : node.parentElement;
        const row = elem?.closest<HTMLElement>("[data-entry-index]");
        if (!row) return null;
        const parsed = Number(row.getAttribute("data-entry-index"));
        return Number.isFinite(parsed) ? parsed : null;
      };
      const startIdx = entryIndexOf(range.startContainer);
      const endIdx = entryIndexOf(range.endContainer);
      setSelectionActive(true);
      if (startIdx !== null || endIdx !== null) {
        const lo = Math.min(startIdx ?? endIdx!, endIdx ?? startIdx!);
        const hi = Math.max(startIdx ?? endIdx!, endIdx ?? startIdx!);
        setSelectionRange((prev) => (prev && prev.start === lo && prev.end === hi ? prev : { start: lo, end: hi }));
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [chat.id]);
  // A new chat, or a message the person sent, jumps to the latest.
  useLayoutEffect(toBottom, [completions, chat.id, marker?.at, toBottom]);
  useLayoutEffect(() => {
    if (!pending.length && readingBeginning.current && !busy) return;
    // Sending pins the view to the end: what was opened just before no longer holds it still.
    opened.current = 0;
    toBottom();
  }, [sentCount, toBottom]);
  const workingRunId = latest?.status === "Working" ? latest.id : undefined;
  useLayoutEffect(() => {
    if (workingRunId && readingBeginning.current) toBottom();
  }, [workingRunId, toBottom]);
  // New output chases smoothly via rAF only while follow FSM is in "following" mode.
  // What the person has seen of the reply, so its words are new only once (shared/replyPace.ts).
  const animateReplies = state.settings.animateReplies !== false;
  useLayoutEffect(() => (onScreen ? replyArrivals.watch(chat.id) : undefined), [chat.id, onScreen]);
  const turnId = latest?.status === "Working" ? latest.id : undefined;
  useLayoutEffect(() => replyArrivals.turn(chat.id, turnId), [chat.id, turnId, onScreen]);
  const liveSteps =
    latest?.status === "Working"
      ? (showTools ? (latest.steps?.length ?? 0) : 0) + (showThinking ? (latest.reasoning?.length ?? 0) : 0)
      : 0;
  const liveThoughtText =
    latest?.status === "Working" && work !== "off" && showThinking
      ? activeThoughtHeadline(latest.reasoning, liveThinking)
      : "";
  const follow = useCallback(() => {
    const el = scroller.current;
    followState.current = transitionFollow(followState.current, { type: "content-growth" });
    if (followState.current.mode === "following" && el) chaser.chase(el);
  }, [chaser]);
  useLayoutEffect(() => {
    follow();
    // A turn that ends, and a teammate row that appears, add rows below the last message too.
  }, [follow, chat.messages.length, hasText, liveStream, liveThinking, liveThoughtText, liveSteps, requests.length, side?.answer, latest?.status, latest?.teamwork?.length, latest?.taskHandoffs?.length]);
  // Rows also change size without any of the above changing: a reply streams in, a card loads, a
  // row or the task list is opened. The column's size is watched (read once a frame, after layout).
  // While the view follows the latest, growth is chased smoothly, except just after the person
  // opened something: that stays where it is, and Scroll to latest message shows if the end moved
  // out of view.
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const settle = () => {
      if (followState.current.mode !== "following") return;
      if (isAtEnd()) {
        chaser.observeClamp(el);
        return;
      }
      if (Date.now() - opened.current < 800) {
        chaser.cancel();
        setFollowState({ mode: "released", atEnd: false });
      } else {
        chaser.chase(el);
      }
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(settle);
    sizes?.observe(el);
    if (column.current) sizes?.observe(column.current);
    const mark = (event: Event) => {
      if (opensDisclosure(event.target as Element | null)) opened.current = Date.now();
    };
    // The task list and helper chips sit outside the scroller, so the whole page is watched.
    document.addEventListener("pointerdown", mark, true);
    document.addEventListener("keydown", mark, true);
    return () => {
      sizes?.disconnect();
      document.removeEventListener("pointerdown", mark, true);
      document.removeEventListener("keydown", mark, true);
    };
  }, [chat.id, chaser, setFollowState]);
  const pendingRun = completions.pending(chat.id);
  const replyIndex = pendingRun ? finalReplyIndex(chat, pendingRun) : undefined;
  useLayoutEffect(() => {
    if (!pendingRun || replyIndex === undefined || busy || !onScreen || state.settings.completionPosition !== "beginning") return;
    if (followState.current.mode !== "following") {
      completions.readerMoved(chat.id, pendingRun);
      return;
    }
    const showBeginning = () => {
      const el = scroller.current;
      const row = document.getElementById(`message-${chat.id}-${replyIndex}`);
      if (!el || !row || !el.contains(row)) return;
      if (!completions.take(chat.id, { visible: !document.hidden && document.hasFocus(), rendered: pendingRun })) return;
      const style = getComputedStyle(el);
      // A reply that already fits on screen from where the chat rests doesn't move.
      const column = row.closest(".chat-column")!;
      if (column.getBoundingClientRect().bottom - row.getBoundingClientRect().top <= el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) return;
      chaser.cancel();
      setFollowState({ mode: "released", atEnd: false });
      readingBeginning.current = true;
      // The reply rests below the faded top edge, where the first message rests.
      const top = el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - parseFloat(style.paddingTop);
      beginningAt.current = Math.min(top, el.scrollHeight - el.clientHeight);
      el.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    };
    showBeginning();
    window.addEventListener("focus", showBeginning);
    document.addEventListener("visibilitychange", showBeginning);
    return () => {
      window.removeEventListener("focus", showBeginning);
      document.removeEventListener("visibilitychange", showBeginning);
    };
  }, [completions, chat.id, pendingRun, replyIndex, busy, onScreen, state.settings.completionPosition, chaser, setFollowState]);

  const [earlier, setEarlier] = useState<{ target: typeof messageTarget; fork?: string; from: number; messages: Message[] }>();
  useEffect(() => {
    if (!messageTarget || messageTarget.index >= loadedFrom) return;
    let current = true;
    const options = chat.loaded?.local ? { before: Math.min(chat.loaded.total, messageTarget.index + 11), fork: chat.activeFork ?? "" } : undefined;
    void window.botkins.artifactMessagePage(chat.id, messageTarget.index, options).then((page) => {
      if (page && current) setEarlier({ target: messageTarget, fork: chat.activeFork, ...page });
    }).catch((e) => { if (current) setNotice(String(e)); });
    return () => { current = false; };
  }, [messageTarget, chat.id, chat.activeFork, loadedFrom]);
  const historic = earlier && earlier.target === messageTarget && earlier.fork === chat.activeFork ? earlier : undefined;
  useEffect(() => {
    if (!messageTarget) return;
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(`message-${chat.id}-${messageTarget.index}`);
      if (row) {
        chaser.cancel();
        setFollowState({ mode: "released", atEnd: false });
        row.scrollIntoView({ block: "center" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [chat.id, messageTarget, historic, loadedFrom, chaser, setFollowState]);
  // Opening a row never scrolls; it only decides whether the view still follows.
  const disclosed = () =>
    requestAnimationFrame(() => {
      if (readingBeginning.current) return;
      const end = isAtEnd();
      if (!end) {
        chaser.cancel();
        setFollowState({ mode: "released", atEnd: false });
      }
    });
  // The drawer belongs to the chat it was opened in.
  useEffect(() => setMenu(undefined), [chat.id]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 2200);
    return () => clearTimeout(t);
  }, [notice]);

  const quoteKey = `${workspace}:${chat.id}`;
  const quote = quotes[quoteKey] || "";
  const setQuote = (q: string | ((current: string) => string)) => setQuotes(p => ({ ...p, [quoteKey]: typeof q === "string" ? q : q(p[quoteKey] ?? "") }));
  const focusComposer = () =>
    requestAnimationFrame(() =>
      document.querySelector<HTMLTextAreaElement>(".composewrap textarea[role=combobox]")?.focus(),
    );
  // The whole chat as one Markdown file. A paired computer's chat may have only its latest page
  // here, so the earlier pages are fetched first.
  const exportMarkdown = () =>
    void (async () => {
      const messages = await transcript(chat);
      const botName = (id?: string) => state.bots.find((b) => b.id === id)?.name ?? bot.name;
      const markdown = transcriptMarkdown(
        chat.title,
        messages.map((m) => ({
          speaker: (m.from ?? m.handoffFrom)?.name?.trim() || (m.role === "user" ? m.author?.name ?? "You" : m.role === "command" ? "Command" : botName(m.botId)),
          when: m.time ? new Date(m.time).toLocaleString() : undefined,
          text: m.text ?? "",
        })),
      );
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = pdfFileSlug(chat.title, "chat") + ".md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setNotice("Exported Markdown");
    })().catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
  const forkThread = (index: number) => window.botkins.forkChat(chat.id, index).then(id => openChat?.(id));
  const forkLabel = "Fork from here";
  const act = {
    copy: (m: Message) =>
      void window.botkins
        .copyText(m.text)
        .then(() => setNotice("Copied"))
        .catch((e) => setNotice(e.message)),
    copyFormat: (m: Message, format: CopyFormat) => {
      const text = m.text ?? "";
      if (format === "markdown") {
        void window.botkins
          .copyText(shareableMarkdown(text))
          .then(() => setNotice("Copied Markdown"))
          .catch((e) => setNotice(e.message));
        return;
      }
      if (format === "imessage") {
        void window.botkins
          .copyText(formatForIMessage(text))
          .then(() => setNotice("Copied for iMessage"))
          .catch((e) => setNotice(e.message));
        return;
      }
      if (format === "txt") {
        void window.botkins
          .copyText(formatAsPlainText(text))
          .then(() => setNotice("Copied plain text"))
          .catch((e) => setNotice(e.message));
        return;
      }
      const title = chat.title && chat.title !== "New chat" ? chat.title : nameOf(m);
      const html = formatMessageHtmlForPdf(text, title);
      void window.botkins
        .saveMessagePdf(html, title)
        .then((res) => {
          if (res?.saved) setNotice("Saved PDF");
        })
        .catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
    },
    reply: (m: Message) => {
      setQuote(m.text.trim().slice(0, 1200));
      focusComposer();
    },
    fork: (i: number) => void forkThread(i).catch(e => setNotice(e.message)),
  };
  const saveCard = async (capture: { el: HTMLElement; rect: { x: number; y: number; width: number; height: number }; title?: string }) => {
    // Wait two frames so the drawer scrim unmounts before Electron captures the page region.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const liveRect = capture.el.isConnected ? capture.el.getBoundingClientRect() : null;
    const rect = liveRect && liveRect.width >= 2 && liveRect.height >= 2
      ? { x: liveRect.left, y: liveRect.top, width: liveRect.width, height: liveRect.height }
      : capture.rect;
    try {
      const res = await window.botkins.saveCardImage(rect, capture.title);
      if (res?.saved) setNotice("Saved card image");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  };
  // What a message's drawer offers (MessageDrawer.tsx, messageMenu.ts). A reaction is sent at once.
  const reactionsOn = !state.remote?.using || state.remote.using.capabilities.includes("message-reactions-v1");
  const canRemind = teamCan(state, "routines", "create");
  const selfDestructOn = !state.remote?.using || state.remote.using.capabilities.includes("routine-self-destruct-v1");
  const me = state.team && "me" in state.team ? "member:" + state.team.me.memberId : "owner";
  const reactNow = async (index: number, time: number | null, emoji: string) => {
    const write = reactionWrite(chat.id, index, time, () => crypto.randomUUID());
    try {
      const reactions = await window.botkins.reactToMessage(chat.id, index, time, emoji, write.id);
      if (!write.finish()) return;
      setEarlier(page => {
        if (!page || !page.messages[index - page.from] || (page.messages[index - page.from].time ?? null) !== time) return page;
        const messages = page.messages.slice();
        messages[index - page.from] = { ...messages[index - page.from], reactions };
        return { ...page, messages };
      });
    } catch (error) {
      write.finish();
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };
  const drawerFor = (
    m: Message,
    index: number,
    cardCapture?: { el: HTMLElement; rect: { x: number; y: number; width: number; height: number }; title?: string },
  ): MessageMenuTarget => {
    const ownerId = m.role === "assistant" ? messageTimelineOwner(m) : undefined;
    const ownerRun = ownerId ? runs.get(ownerId) : undefined;
    const hasInterimUpdates = !!ownerRun && chat.messages.some((msg) => msg.interim && messageTimelineOwner(msg) === ownerRun.id && !!msg.text.trim());
    const activitySummary = ownerRun ? runActivityMenuSummary(ownerRun, hasInterimUpdates) : undefined;
    return {
      mine: index >= 0 ? m.reactions?.find((r) => r.actor === me)?.emoji : undefined,
      time: m.time,
      pinned: !!chat.pinned,
      reading: index >= 0 && reading.key === readKey(index),
      actions: {
        react: canSend && index >= 0 && reactionsOn ? (emoji) => void reactNow(index, m.time ?? null, emoji) : undefined,
        edit: canSend && index >= 0 && m.text && !m.answer && messageSide(m, viewer) === "mine" ? () => prefill(m.text, true) : undefined,
        reply: canSend && m.text ? () => act.reply(m) : undefined,
        remind:
          canRemind && index >= 0
            ? {
                preview: reminderExcerpt(m.text, 120),
                autoDelete: selfDestructOn,
                schedule: async (when) => {
                  const input = buildMessageReminderInput({
                    chat,
                    message: m,
                    when,
                    botId: m.botId ?? bot.id,
                    deleteAfterRun: selfDestructOn,
                  });
                  await window.botkins.createRoutine(input);
                  setNotice(formatReminderConfirmation(when.date, when.time));
                },
              }
            : undefined,
        // Track this: only the owner's own chat with one of their bots, on a computer with Following up on.
        // Queued on this device first, so an offline Track this reaches this same host later, once.
        track: index >= 0 && !group && m.text && typeof m.time === "number" && state.improvement && typeof window.botkins.improvementMutate === "function"
          ? () => {
              const part = state.improvement!;
              const cmd = trackCommand(part, { botId: chat.botId, chatId: chat.id, messageTime: m.time!, text: m.text, now: Date.now() });
              void followingOutbox
                .send(part.hostId, followingCall, cmd)
                .then((result) => setNotice(trackedLabel(result, followingOutbox.storage).text))
                .catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
            }
          : undefined,
        fork: index >= 0 && !group && teamCan(state, "chats", "create") ? () => act.fork(index) : undefined,
        forkLabel,
        busy,
        // The chat stays unread while it is open (it would be read again at once); opening another chat ends that.
        markUnread: canSend ? () => {
          keptUnread.add(chat.id);
          void window.botkins.setChatFlags(chat.id, { unread: true }).then(() => setNotice("Marked unread")).catch((e) => setNotice(e.message));
        } : undefined,
        pin: canSend ? togglePin : undefined,
        copy: () => act.copy(m),
        copyFormat: m.text ? (format) => act.copyFormat(m, format) : undefined,
        saveCardImage: cardCapture ? () => void saveCard(cardCapture) : undefined,
        activity: ownerRun && activitySummary
          ? {
              ...activitySummary,
              run: () => openerFor(ownerRun.id)(),
            }
          : undefined,
        read: canVoice && index >= 0 && m.role !== "user" && m.text ? () => void readAloud(readKey(index), m.text, m.botId ?? bot.id) : undefined,
        stop: index >= 0 ? () => void readAloud(readKey(index), m.text, m.botId ?? bot.id) : undefined,
        // The words become the browser's own selection, so they can be copied in part.
        select: index >= 0 && m.text
          ? () => {
              const text = document.getElementById(`message-${chat.id}-${index}`)?.querySelector(".md, .command-output") ?? document.getElementById(`message-${chat.id}-${index}`);
              if (text) window.getSelection()?.selectAllChildren(text);
            }
          : undefined,
      },
    };
  };
  useEffect(() => {
    setShowChanges(false);
    setChoosingProject(false);
  }, [chat.id]);
  // A chat that stays open a moment, or gets the window back, readies its session so the first reply starts sooner.
  useEffect(() => {
    const id = chat.id;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const warm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void window.botkins.warmChat(id)?.catch(() => {}), 400);
    };
    warm();
    window.addEventListener("focus", warm);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", warm);
    };
  }, [chat.id]);
  const context = chat.context;
  const [cacheNow, setCacheNow] = useState(() => Date.now());
  useEffect(() => {
    const cache = context?.cache;
    if (!cacheNeedsTick(cache, Date.now())) return;
    setCacheNow(Date.now());
    const id = window.setInterval(() => {
      const now = Date.now();
      setCacheNow(now);
      if (!cacheNeedsTick(cache, now)) window.clearInterval(id);
    }, 30_000);
    return () => window.clearInterval(id);
  }, [context?.cache]);
  const percent = context ? Math.min(100, Math.round((context.current / context.limit) * 100)) : 0;
  const cacheLabel = context?.cache ? formatCacheStatus(context.cache, cacheNow) : null;
  const cacheToneClass = context?.cache ? cacheTone(context.cache, cacheNow) : "muted";
  const [contextOpen, setContextOpen] = useState(false);
  const contextButton = useRef<HTMLButtonElement>(null);
  const closeContext = useCallback(() => {
    setContextOpen(false);
    // The meter isn't drawn in a Face header: there the popup came from Chat options.
    const meter = contextButton.current;
    (meter?.offsetParent ? meter : document.querySelector<HTMLElement>('.chathead-menu > [aria-haspopup="menu"]'))?.focus({ preventScroll: true });
  }, []);
  // The popup hangs from the chat's header, so a pane over the chat steps aside for it.
  const openContext = () => {
    if (paneCovers) hideWork();
    setContextOpen(true);
  };
  const compactionPill = useCompactionPill(chat.id, state.compactions?.[chat.id]);
  const compacting = compactionPill?.status === "compacting";
  // The context actions the header used to carry; now in the context popover and in Details.
  const compactNow = () => {
    if (busy || compacting) return;
    void triggerCompaction(chat.id, () => window.botkins.compact(chat.id), { busy, priorHost: state.compactions?.[chat.id] });
  };
  const chatDialog = useAsk();
  const target = JSON.stringify([workspace, state.remote?.selection, chatHost, chat.id, chat.activeFork]);
  // Finishing the plan retires the shortcut, not the checklist someone is reading.
  const todosOpen = todoTarget === target && todos.length > 0;
  const toggleTodos = () => setTodoTarget(todosOpen ? undefined : target);
  useEffect(() => {
    if (!todosOpen) setTodoTarget(undefined);
  }, [todosOpen]);
  const responseHost = state.remote?.using ?? state.remote?.unifiedHosts?.find(host => host.id === chat.hostId);
  const [goalTarget, setGoalTarget] = useState<string>();
  const owner = me === "owner" && !responseHost?.member;
  const remoteChat = remoteHost || (!!chatHost && chatHost !== "local");
  const outdated = owner && remoteChat && responseHost && !responseHost.capabilities?.includes("chat-goal-v1") ? responseHost : undefined;
  const canGoal = owner && !!(chat.canGoal || chat.chatGoal) && (!remoteChat || !!responseHost) && !outdated;
  const showGoal = useCallback(() => setGoalTarget(target), [target]);
  const planUpdate = owner && remoteChat && responseHost && !responseHost.capabilities?.includes("chat-plan-v1") ? responseHost : undefined;
  const goalActions = useMemo(() => ({ open: canGoal ? showGoal : undefined, update: outdated ? showGoal : undefined, planUpdate }), [canGoal, outdated, showGoal, planUpdate]);
  const goalOpen = onScreen && goalTarget === target && (canGoal || !!outdated);
  useEffect(() => { if (!goalOpen) setGoalTarget(undefined); }, [goalOpen]);

  // botkins-app://mcpview-* serves this computer's stored pages only. Keep a
  // local selection, not an app payload or a panel synced to other devices.
  const canShowApp = onScreen && !remoteChat;
  const openMcpApp = useCallback((runId: string, cardId: string) => {
    setAppRequest({ target, runId, cardId, mode: "inline" });
  }, [target]);
  const appRun = canShowApp && appRequest?.target === target ? runs.get(appRequest.runId) : undefined;
  const appCard = appRun?.mcpApps?.find(card => card.id === appRequest?.cardId);
  useEffect(() => { if (appRequest && !appCard) setAppRequest(undefined); }, [appRequest, appCard]);
  const inlineAppId = appRequest?.mode === "inline" ? appCard?.id : undefined;
  const appView = appCard && appRequest && (
    <McpAppCard key={appCard.id} chatId={chat.id} card={appCard} mode={appRequest.mode} changeMode={mode => {
      if (mode === "pip") showItem("app");
      else changeWork(() => NO_WORK);
      setAppRequest({ ...appRequest, mode });
    }} />
  );

  useLiveResponses(main, target, canSend && !paneCovers && (!responseHost || responseHost.state === "online"), [
    ...routedRequests.filter(r => !r.restored && !r.detached && (!r.expiresAt || r.expiresAt > Date.now())).map(r => `request:${r.id}`),
    ...chatRuns.flatMap(run => run.status === "Working" && (!chat.main || run.forkId === chat.activeFork)
      ? (run.connects ?? []).filter(c => c.status === "needed").map(c => `connect:${c.id}`) : []),
    ...chatRuns.flatMap(run => run.status === "Working" && (!chat.main || run.forkId === chat.activeFork)
      ? (run.a2uiSurfaces ?? []).filter(pendingDecision).map(s => `surface:${s.surfaceId}`) : []),
  ]);
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const confirm = (action: Parameters<typeof confirmChatAction>[0], run: () => void) =>
    void confirmChatAction(action, !!chat.main, prompt => chatDialog.ask({ ...prompt, className: "chat-confirm" }), () => {
      if (currentTarget.current === target) run();
    });
  const draftInView = () => {
    if (paneCovers) hideWork();
  };
  const suggestEdits = async (panel: (typeof panels)[number], author?: Bot) => {
    const note = await chatDialog.ask({
      title: "Suggest edits", body: author ? "This adds a message to " + author.name + " to your draft. Review it before sending." : "Review your message in chat before sending it.",
      field: { label: "What would you change in “" + panel.title + "”?", value: "", max: 4000 },
      confirm: "Add to draft",
    });
    if (!note || currentTarget.current !== target) return;
    prefill((author ? "@" + author.name + " " : "") + "For “" + panel.title + "”, " + note, true);
    draftInView();
  };
  const addressAuthor = (author: Bot) => {
    prefill("@" + author.name + " ", true);
    draftInView();
  };
  const removeWork = async (panel: (typeof panels)[number]) => {
    const yes = await chatDialog.ask({ title: "Remove “" + panel.title + "”?",
      body: "This removes it from this chat on all your devices.", confirm: "Remove", danger: true });
    if (!yes || currentTarget.current !== target) return;
    try { await window.botkins.sidePane(chat.id, "remove", panel.id); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
  };
  const resetContext = () => confirm("Reset context", () => void window.botkins.changeMainFork(chat.id, "reset", undefined, chat.activeFork).catch((e) => setNotice(e.message)));
  const canvasAction = (action: "clear" | "show") => void window.botkins.changeMainFork(chat.id, action, undefined, chat.activeFork).catch((e) => setNotice(e.message));
  const archiving = useRef(false);
  const archiveNow = () => {
    if (archiving.current) return;
    archiving.current = true;
    void runChatArchive(chat, {
      setChatFlags: (id, flags) => window.botkins.setChatFlags(id, flags),
      mainChat: (botId) => window.botkins.mainChat(botId),
      openFreshMainChat: (id) => (openFreshChat ? openFreshChat(id) : openChat?.(id)),
      leave: back,
      notice: setNotice,
      fail: (error) => setNotice(error instanceof Error ? error.message : String(error)),
    }).finally(() => {
      archiving.current = false;
    });
  };
  const restoreNow = () => {
    if (archiving.current) return;
    archiving.current = true;
    void runChatRestore(chat, {
      setChatFlags: (id, flags) => window.botkins.setChatFlags(id, flags),
      notice: setNotice,
      fail: (error) => setNotice(error instanceof Error ? error.message : String(error)),
    }).finally(() => {
      archiving.current = false;
    });
  };
  const togglePin = () => void window.botkins.setChatFlags(chat.id, { pinned: !chat.pinned }).then(() => setNotice(chat.pinned ? "Unpinned" : "Pinned")).catch((e) => setNotice(e.message));
  // What Details in the side pane offers for this chat (ChatSide.tsx).
  const chatDetails: ChatDetails = {
    model: !group && canManageAgents ? { label: modelLabel(model, models, defaultProvider), badge: <ModelBadge choice={model} models={models} hostId={chatHost} />, change: pickModel } : undefined,
    context: context && context.limit > 0 ? { current: context.current, limit: context.limit, percent, open: openContext } : undefined,
    busy,
    compacting,
    compact: manageChat && ((context && context.limit > 0) || ownMain) ? compactNow : undefined,
    reset: ownMain ? resetContext : undefined,
    clearCanvas: ownMain && chat.messages.length && (!state.remote?.using || chat.canvasClear !== undefined)
      ? () => confirm("Clear chat", () => canvasAction("clear")) : undefined,
    todos,
    people: peopleView
      ? {
          count: chatPeopleList.length,
          open: !chat.main ? () => setShowPeople(true) : undefined,
        }
      : undefined,
    botSettings: canManageAgents ? botSettings : undefined,
  };

  // With "Read replies aloud" on, each new final reply in the open chat is spoken. Interim
  // messages are activity markers, not replies, and must never be read aloud as a finished turn.
  let latestIndex = chat.messages.length - 1;
  while (latestIndex >= 0 && !(chat.messages[latestIndex].role === "assistant" && !chat.messages[latestIndex].interim && chat.messages[latestIndex].text && !isSilentMessage(chat.messages[latestIndex]))) latestIndex--;
  const latestReply = chat.messages[latestIndex];
  const talk = useTinyTalk({
    target, chat: chat.id, bot: bot.id, lines: chat.messages, busy, run: latest?.id, status: latest?.ending ?? latest?.status,
    updates: showUpdates && work !== "off", stream: liveStream ?? "",
    waiting: !!(pending.length || queued.length || requests.some(r => !r.detached)),
    allowed: !!composer && onScreen && !paneCovers && canVoice && canSend && !group && !blocked.length &&
      !chat.hostDispatch && state.settings.aiSharing === "allow" &&
      (!remoteChat || !!(responseHost?.state === "online" && responseHost.capabilities?.includes("client-message-id-v1"))),
  });
  useReadAloud(
    canVoice && !talk.active && !!state.settings.readAloud,
    chat.id,
    latestReply && { key: (loadedFrom + latestIndex) + ":" + latestReply.text.length, text: latestReply.text, index: latestIndex, botId: latestReply.botId ?? bot.id },
    !busy,
    bot.voice?.working,
    { lines: chat.messages, from: loadedFrom, run: busy ? latest?.id : undefined, stream: liveStream ?? "", bot: bot.id, updates: showUpdates && work !== "off" && !group },
  );
  // Read aloud and Stop on a reply (src/voice.ts): one thing is read at a time, a reply by its chat and place.
  const reading = useReading();
  const readKey = (i: number) => chat.id + ":" + i;

  function actions(m: Message, i: number) {
    return (
      <div className="msg-actions" role="toolbar" aria-label="Message actions">
        <button aria-label="Copy message" title="Copy" onClick={() => act.copy(m)}>
          <Copy size={14} />
        </button>
        {canSend && <button aria-label="Reply" title="Reply" onClick={() => act.reply(m)}>
          <Reply size={14} />
        </button>}
        {canVoice && m.role !== "user" && m.text && (
          <button
            aria-label={reading.key === readKey(loadedFrom + i) ? "Stop reading" : "Read aloud"}
            title={reading.key === readKey(loadedFrom + i) ? "Stop" : "Read aloud"}
            aria-pressed={reading.key === readKey(loadedFrom + i)}
            onClick={() => void readAloud(readKey(loadedFrom + i), m.text, m.botId ?? bot.id)}
          >
            {reading.key === readKey(loadedFrom + i) ? <Square size={13} /> : <Volume2 size={14} />}
          </button>
        )}
        {!group && teamCan(state, "chats", "create") && (
          <button
            aria-label={forkLabel}
            title={forkLabel}
            disabled={busy}
            onClick={() => act.fork(loadedFrom + i)}
          >
            <GitFork size={14} />
          </button>
        )}
      </div>
    );
  }

  // A reply with nothing under it keeps the same footer row, so its actions float in at the same right-edge spot.
  // A person's bubble keeps its own actions, under the bubble's right edge.
  function restFooter(m: Message, i: number) {
    return m.role === "user" ? actions(m, i) : <MessageFooter actions={actions(m, i)} />;
  }

  function cardCaptureFromEvent(e: React.MouseEvent) {
    const el = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-card-capture]");
    if (!el) return undefined;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return undefined;
    return {
      el,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      title: el.getAttribute("data-card-title") || undefined,
    };
  }
  function messageMenu(e: React.MouseEvent, message: Message, index: number) {
    if (window.getSelection()?.toString()) return;
    e.preventDefault();
    setMenu({ message, index, cardCapture: cardCaptureFromEvent(e) });
  }
  const accessibleChatIds = useMemo(() => new Set(state.chats.map((c) => c.id)), [state.chats]);
  const speakerOf = (botId?: string) => (botId ? state.bots.find((b) => b.id === botId) : undefined) ?? bot;
  const bubbleProps = (who?: Bot) => {
    const color = who?.bubbleColor;
    if (!color) return {};
    return {
      "data-custom-bubble": "true",
      style: {
        "--bot-bubble-color": color,
        "--bot-bubble-ink": inkOn(color),
      } as CSSProperties,
    };
  };
  const renderAssistantBody = (who: Bot | undefined, body: ReactNode) => (
    <div className="assistant-bubble" {...bubbleProps(who)}>
      {body}
    </div>
  );

  function recordAction(r?: Mention) {
    if (r?.kind === "wiki" && openWiki) return () => openWiki(r.path);
    if (r?.kind === "board" && openToday) return () => openToday();
    if (r?.kind === "task" && openTask && state.tasks?.some(t => t.id === r.id && t.status !== "archived")) return () => openTask(r.id);
    if (r?.kind === "project" && openProject && state.projects?.some(p => p.id === r.id)) return () => openProject(r.id);
  }
  const sentText = (m: Message) => (
    <UserText plain={state.settings.chatDisplay?.markdown === false} text={m.voiceCaption ?? m.text} files={files} mentions={mentions} promptTags={m.promptTags}
      tagAction={m.mentions?.length ? label => recordAction(m.mentions?.find(r => r.kind !== "board" && "#" + r.label === label)) : undefined} />
  );
  const sentRecords = (m: Message) => m.mentions?.length ? (
    <MentionChips sent list={m.mentions.filter(r => r.kind === "board" || !m.promptTags?.includes("#" + r.label))}
      canOpen={r => !!recordAction(r)} open={r => recordAction(r)?.()} />
  ) : null;

  /** A row this far from the newest is settled: its text is drawn only near the screen (transcript.css). */
  const settledAt = (entryIndex?: number) => (entryIndex !== undefined && entryIndex < displayEntries.length - SETTLED_AFTER ? "" : undefined);
  const taskMessage = (m: Message) => {
    const card = taskChatCard(m);
    const recipient = m.agent?.botId ? state.bots.find(b => b.id === m.agent?.botId)?.name : group ? undefined : bot.name;
    return card && <TaskMessageCard key={`${card.taskId}:${m.time}`} card={card} recipient={recipient} time={m.time} files={files} onToggle={disclosed} />;
  };
  const recommendation = (m: Message) => {
    if (!m.alert?.runId) return null;
    const botId = m.botId ?? chat.botId;
    return <AlertActions key={`${botId}:${m.alert.runId}`} state={state} botId={botId} alert={m.alert} {...alertText(m.text)}
      discuss={() => discussAlert(botId, m.text)} />;
  };
  const handoffRow = (m: Message, index: number, entryIndex?: number) => {
    const mid = `${chat.id}-${index}`;
    const id = `message-${mid}`;
    return <div key={mid} data-mid={mid} data-entry-index={entryIndex} data-settled={settledAt(entryIndex)}>
      {m.projectCard ? <ProjectResultCard id={id} card={m.projectCard} bots={state.bots} openChat={openChat} openTask={openTask} files={files} onToggle={disclosed} />
        : <IncomingAgentMessage id={id} message={m} bots={state.bots} calledBotId={m.agent?.botId ?? chat.botId} onToggle={disclosed} files={files} />}
    </div>;
  };
  /** An interim message under way: the same name, type and bubble as the reply it streamed as. */
  const interimReply = (m: Message, index: number) => {
    const who = speakerOf(m.botId) ?? bot;
    return (
      <article className="assistant" data-mid={`${chat.id}-${loadedFrom + index}`}>
        {(group || m.from?.kind === "agent") && (
          <b className="speaker">
            <BotAvatar bot={who} size={22} />
            <span className="speaker-name">{who.name}</span>
          </b>
        )}
        {renderAssistantBody(who, <LandedAnswer chatId={chat.id} id={"m" + (loadedFrom + index)} animate={animateReplies} previews={state.settings.linkPreviews} text={m.text} files={files} mentions={mentions} />)}
      </article>
    );
  };
  const timelineMessage = (m: Message, index: number, footer?: ReactNode, entryIndex?: number) => {
    const card = taskMessage(m);
    if (m.projectCard || (!card && isAgentMessage(m))) return handoffRow(m, loadedFrom + index, entryIndex);
    return isAnswerReceipt(m, chat.messages[index - 1]) ? (
      <div
        key={`timeline-message-${loadedFrom + index}`}
        id={`message-${chat.id}-${loadedFrom + index}`}
        data-mid={`${chat.id}-${loadedFrom + index}`}
        data-entry-index={entryIndex}
        className="answer-receipt"
        role="note"
      >
        {m.answer?.grouped ? <A2uiSurface chatId={chat.id} surface={groupReceipt(m.answer.requestId, m.text)} /> : answerReceiptLabel(m)}
      </div>
    ) : (
    <article
      id={`message-${chat.id}-${loadedFrom + index}`}
      data-mid={`${chat.id}-${loadedFrom + index}`}
      data-entry-index={entryIndex}
      data-settled={settledAt(entryIndex)}
      className={card ? "task-message" : messageClass(m, chat.messages, index)}
      key={`timeline-message-${loadedFrom + index}`}
      onContextMenu={e => messageMenu(e, m, loadedFrom + index)}
    >
      {card ? null : m.role === "assistant" ? (
        showSpeaker(m) &&
        <b className="speaker">
          <BotAvatar bot={state.bots.find((b) => b.id === m.botId) ?? bot} size={22} />
          <span className="speaker-name">{deliveryName(m) ?? (m.botId ? nameOf(m) : bot.name)}</span>
        </b>
      ) : m.role === "user" ? (
        personLabel(m, chat.messages, index)
      ) : <b className="command-label">Command output</b>}
      {m.answer && <small className="answer-label">{m.answer.title}</small>}
      {m.quote && <blockquote className="msg-quote">{m.quote}</blockquote>}
      {card ?? recommendation(m) ?? (m.actionCard ? (
        <WorkflowActionCard
          chatId={chat.id}
          card={m.actionCard}
          readOnly={!!(state.team && "me" in state.team)}
          openChat={openChat}
        />
      ) : m.role === "command" && m.plain ? (
        <pre className="command-output">{m.text}</pre>
      ) : m.textFromCards && (m.a2uiSurfaces?.length || (m.runId && runs.get(m.runId)?.cards?.length)) ? null : m.role === "assistant" ? (
        (m.voiceCaption ?? m.text).trim()
          ? renderAssistantBody(speakerOf(m.botId), <LandedAnswer chatId={chat.id} id={"m" + (loadedFrom + index)} runId={m.runId ?? ""} animate={animateReplies} previews={state.settings.linkPreviews} text={m.voiceCaption ?? m.text} files={files} mentions={mentions} />)
          : null
      ) : (
        sentText(m)
      ))}
      {!!m.a2uiSurfaces?.length &&
        m.a2uiSurfaces.map((surface) => (
          <A2uiSurface
            inChat
            key={surface.surfaceId}
            chatId={chat.id}
            surface={surface}
            author={speakerOf(m.botId)}
            bots={state.bots}
            spaces={state.spaces}
            openChat={openChat}
            openSpace={openSpace}
          />
        ))}
      <Attachments list={m.attachments} files={files} />
      {sentRecords(m)}
      <ReactionList state={state} message={m} />
      {turnTagUnder(m, index)}
      {usageUnder(m, index)}
      {footer ?? restFooter(m, index)}
    </article>
  );
  };

  /** An update's card, drawn as the chat draws the message. */
  const updateCard = (one: { index: number; message: Message }) => timelineMessage(one.message, one.index - loadedFrom);

  const renderTimeline = (run: NonNullable<typeof latest>, entryIndex?: number) => {
    const live = run.status === "Working";
    const owned = ownedByRun.get(run.id) ?? NONE;
    const related = oldTaskCards.size || tucked.size ? owned.filter(({ index }) => !oldTaskCards.has(index) && !tucked.has(index)) : owned;
    const reply = related.filter(({ message }) => message.role === "assistant" && !message.interim && !isSilentMessage(message));
    const allSteps = run.steps ?? [];
    type Event = { kind: RunTimelineEvent["kind"] | "crew" | "interim-canvas" | "handoff" | "call" | "app" | "image" /* Image generation mount */; at: number; order: number; key: string; body: ReactNode; fold: ReactNode; details: ReactNode; reply?: { message: Message; index: number } };
    const events: Event[] = [];
    // The turn's updates for the island's receipt, where they fold with the thinking once it ended.
    const receiptUpdates: IslandUpdate[] = [];
    const streamingAnswer = live && answering && run.id === latest?.id;
    // A turn folds to its line once it closes. Until then what the bot says reads as replies.
    const folded = !live && run.id !== heldTurn;
    const interimUpdateOnCanvas =
      !folded && work !== "off" &&
      updateInChat({ live: true, showUpdates, showThinking, thinkingMode, islandMode });
    const { mediaPaths: seenInterimMedia, surfaceIds: seenInterimSurfaces } = collectReplyMediaAndSurfaces(
      reply.map(({ message }) => message),
    );
    // Older hosts send the currently streaming thought before they publish timed reasoning.
    const orderedRun = live && !run.reasoning?.length && liveThinking?.trim()
      ? { ...run, reasoning: [{ id: "live", text: liveThinking, started: run.time }] } : run;
    const jobs = run === latest ? latestJobs : backgroundWork(run, workersByRun.get(run.id) ?? []);
    // The turn's own messages at their places in the chat, the rest left as holes: the events are
    // the same as from the whole chat, without reading all of it for every turn.
    const placed: Message[] = new Array(chat.messages.length);
    for (const { message, index } of related) placed[index] = message;
    const timelineEvents = orderedRunEvents(orderedRun, placed, {
      includeReplies: group,
      from: loadedFrom,
      includeHelperSteps: false,
      updates: showUpdates,
      thinking: showThinking,
      tools: false, // Only WorkHistory draws tools, never standalone transcript rows.
    });
    const pushInterimCanvas = (message: Message, index: number, at: number, order: number, hasInlineUpdate: boolean) => {
      const payload = interimCanvasPayload(message, seenInterimMedia, seenInterimSurfaces, {
        includeMedia: !hasInlineUpdate,
      });
      if (!payload) return;
      const surfaced: Message = {
        ...message,
        interim: undefined,
        text: payload.mediaText,
        a2uiSurfaces: payload.a2uiSurfaces.length ? payload.a2uiSurfaces : undefined,
        actionCard: payload.actionCard,
        textFromCards: !payload.mediaText && payload.a2uiSurfaces.length > 0 ? true : undefined,
      };
      const body = timelineMessage(surfaced, index, undefined, entryIndex);
      events.push({
        kind: "interim-canvas",
        at,
        order: order + 0.5,
        key: "interim-canvas-" + (loadedFrom + index),
        body,
        fold: null,
        details: null,
      });
    };
    for (const event of timelineEvents) {
      if (event.kind === "interim" || event.kind === "reasoning") {
        const isReasoning = event.kind === "reasoning";
        const hasTextContent = !!event.value.text.trim();
        // One with only attachments is drawn as they are (pushInterimCanvas).
        const inline = interimUpdateOnCanvas && !!updateWords(event.value.text);
        if (isReasoning && !hasTextContent) continue;
        if (!isReasoning && showUpdates && updateWords(event.value.text)) receiptUpdates.push({ key: event.key, at: event.at, text: event.value.text });
        if (hasTextContent) {
          const update = isReasoning
            ? <ReasoningUpdate text={event.value.text} />
            : <InterimUpdate text={event.value.text} files={files} />;
          events.push({
            kind: event.kind, at: event.at, order: event.order, key: event.key,
            // A thought is only in the log. An update is a reply until its turn folds.
            body: !isReasoning && inline ? interimReply(event.value, event.index) : null,
            fold: isReasoning ? (showThinking && thinkingMode !== "hidden" ? update : null) : (showUpdates ? update : null),
            details: update,
          });
        }
        if (!isReasoning) {
          pushInterimCanvas(event.value, event.index, event.at, event.order, inline);
        }
      } else if (event.kind === "reply") {
        const body = timelineMessage(event.value, event.index, undefined, entryIndex);
        events.push({ kind: event.kind, at: event.at, order: event.order, key: event.key, body, fold: null, details: body, reply: { message: event.value, index: event.index } });
      } else if (event.kind === "person" || event.kind === "command") {
        const marker = isAgentMessage(event.value) || event.value.taskUpdate || event.value.taskResult ? null :
          <div className="timeline-person">↳ {event.value.answer?.title ? event.value.answer.title + ": " : ""}{event.value.text}</div>;
        events.push({ kind: event.kind, at: event.at, order: event.order, key: event.key, body: timelineMessage(event.value, event.index, undefined, entryIndex), fold: marker, details: marker });
      }
    }
    // Even with Updates off, surface MEDIA: attachments, A2UI surfaces, and action cards attached to interim messages.
    if (!showUpdates) {
      for (const { message, index } of related) {
        if (message.interim && !isVoiceTranscriptInterim(message) && !isSilentMessage(message)) {
          pushInterimCanvas(message, index, message.time ?? Number.POSITIVE_INFINITY, 2, false);
        }
      }
      events.sort((a, b) => a.at - b.at || a.order - b.order);
    }
    // Each handoff between models is a divider where it started, live and after the turn.
    for (const step of handoffDividers(run)) {
      const divider = <HandoffDivider key={"handoff-" + step.id} step={step} name={routeName} />;
      events.splice(handoffSlot(events, step.started), 0, { kind: "handoff", at: step.started, order: 0, key: "handoff-" + run.id + "-" + step.id, body: divider, fold: null, details: null });
    }
    // A group, a channel or a thread shows who answered by each reply's face: only a bot that failed or
    // stopped without one, and without a failure said under the turn, gets a line.
    const shown = sharedChat(chat) ? new Set([...reply.map(({ message }) => message.botId ?? chat.botId), ...(run.failures ?? []).map((failure) => failure.botId)]) : undefined;
    for (const call of callDividers(run, state.bots, "You", shown)) {
      // A failed background job already has an actionable notice beside its reply.
      if (call.edge === "ended" && jobs.some(job => job.id === call.callId && job.status === "failed")) continue;
      const divider = <ChatDivider key={"call-" + call.id} text={call.text} live={call.live} />;
      events.splice(dividerSlot(events, call.at), 0, { kind: "call", at: call.at, order: 0, key: "call-" + run.id + "-" + call.id, body: divider, fold: null, details: null });
    }
    // Image generation mount: each picture the bot made sits where it was made, live and after, in one box keyed by its id (src/ImageGenItem.tsx).
    for (const job of run.images ?? []) events.splice(dividerSlot(events, job.at), 0, { kind: "image", at: job.at, order: 0, key: "image-" + job.id, body: <ImageGenItem key={"image-" + job.id} job={job} run={run} files={files} />, fold: null, details: null });
    // An app shown before the person steered or answered stays above what they said. The rest go with the turn's cards.
    const placedApps = new Set<string>();
    for (const card of run.mcpApps ?? []) {
      const slot = appCardSlot(events, card.at);
      if (slot < 0) continue;
      placedApps.add(card.id);
      events.splice(slot, 0, { kind: "app", at: card.at, order: 0, key: "app-" + card.id, fold: null, details: null,
        body: <RunApp run={run} card={card} openMcpApp={canShowApp ? openMcpApp : undefined} inlineAppId={inlineAppId} showTools={showTools} /> });
    }
    // Older records can have a summary and distinct tool names without individual call records.
    const olderWork = !allSteps.length && (run.summary || run.usedTools?.length)
      ? <div className="timeline-legacy-work">{run.summary && <p>{run.summary}</p>}{!!run.usedTools?.length && <ul>{run.usedTools.map((name) => <li key={name}>{name}</li>)}</ul>}</div>
      : null;
    // Person messages and surfaced interim media/A2UI remain in the transcript even when the bot's
    // work is folded. They are part of the conversation, not activity hidden behind the work summary.
    const personBody = events
      .filter((event) => event.kind === "person" || event.kind === "command" || event.kind === "interim-canvas" || event.kind === "handoff" || event.kind === "call" || event.kind === "app" || event.kind === "image" /* Image generation mount */)
      .map((event) => <Fragment key={event.key}>{event.body}</Fragment>);
    // The bot speaking now leads a turn under way; a finished turn keeps the face of its own last speaker.
    const currentBot = group ? (live ? speaker : undefined) ?? state.bots.find((b) => b.id === run.speakers?.at(-1)) : bot;
    const groupFailure = group && run.failures?.length
      ? run.failures.map((failure) => `${state.bots.find((b) => b.id === failure.botId)?.name ?? "A bot"}: ${failure.detail}`).join(" · ")
      : "";
    // Keep the work line above the whole last answer, including an addendum.
    let head = reply.length - 1;
    const start = head > 0 ? answerStart(chat.messages, reply[head].index) : -1;
    while (head > 0 && reply[head - 1].index >= start) head--;
    const foldBefore = reply[head]?.index;
    const persons: StoryNote[] = [];
    for (const event of timelineEvents) {
      if (event.kind !== "person" || isAgentMessage(event.value) || event.value.taskUpdate || event.value.taskResult) continue;
      persons.push({ key: event.key, at: event.at, text: (event.value.answer?.title ? event.value.answer.title + ": " : "") + event.value.text });
    }
    const visibleSteps = folded && showTools ? lineSteps(run).length : 0;
    const visibleOlderWork = showTools ? olderWork : null;
    const visibleThoughts = showThinking && !!run.reasoning?.some((thought) => /\S/.test(thought.text));
    const visibleUpdates = showUpdates && receiptUpdates.length > 0;
    const showLine = folded && (
      visibleSteps > 0 ||
      stuckSteps(storySteps(allSteps, run), runEnding(run)).length > 0 ||
      visibleThoughts ||
      visibleUpdates ||
      !!visibleOlderWork ||
      (showTools && jobs.length > 0)
    );
    const fold = showLine ? (
      <WorkStory
        chatId={chat.id}
        run={orderedRun}
        updates={receiptUpdates}
        persons={persons}
        open={openerFor(run.id)}
        showThinking={showThinking}
        showTools={showTools}
        jobs={jobs}
        openJob={jobOpenerFor(run.id)}
        onToggle={disclosed}
        more={visibleOlderWork}
      />
    ) : null;
    const groupTranscript = group
      ? events.map((event) => {
          const visible = event.kind === "reply" || !folded || event.kind === "person" || event.kind === "command" || event.kind === "interim-canvas" || event.kind === "handoff" || event.kind === "call" || event.kind === "app" || event.kind === "image" /* Image generation mount */;
          if (!visible) return <Fragment key={event.key}>{null}</Fragment>;
          if (event.kind === "reply" && event.reply) {
            return <Fragment key={event.key}>{event.reply.index === foldBefore && fold}{event.body}</Fragment>;
          }
          return <Fragment key={event.key}>{event.body}</Fragment>;
        })
      : null;
    return (
      <Fragment key={`timeline-${run.id}`}>
        {!folded && stepsMode === "open" && visibleOlderWork}
        {group ? groupTranscript : !folded ? events.map((event) => <Fragment key={event.key}>{event.body}</Fragment>) : personBody}
        {/* Botkins gave the bot more turns in this run by itself: said just before the reply it kept going for. */}
        {!group && keptLine(run) && <div className="timeline-kept">{keptLine(run)}</div>}
        {!group && reply.map(({ message, index }) => <Fragment key={loadedFrom + index}>{index === foldBefore && fold}{timelineMessage(message, index, undefined, entryIndex)}</Fragment>)}
        {foldBefore === undefined && fold}
        {live && hasText && showUpdates && (work !== "off" || streamingAnswer) && (
          <article className="assistant live">
            {currentBot && (group || related[0]?.message.from?.kind === "agent") && (
              <b className="speaker">
                <BotAvatar bot={currentBot} state={botActivity(state, currentBot.id)} size={22} animated={false} />
                <span className="speaker-name">{currentBot.name}</span>
              </b>
            )}
            {renderAssistantBody(currentBot ?? bot, <LiveReply animate={animateReplies} previews={state.settings.linkPreviews} updates={updates} workspace={workspace} files={files} follow={follow} />)}
          </article>
        )}
        {jobs.length > 0 && <WorkNotices jobs={jobs} open={jobOpenerFor(run.id)} requests={canSend ? requests : []} />}
        <RunCards
          run={run}
          placedApps={placedApps}
          openMcpApp={canShowApp ? openMcpApp : undefined}
          inlineAppId={inlineAppId}
          showTools={showTools}
          member={!owner}
          prefill={prefill}
          pickModel={canManageAgents ? pickModel : undefined}
          spaces={state.spaces}
          openSpace={openSpace}
          onContextMenu={(e) => {
            if (window.getSelection()?.toString()) return;
            const cardCapture = cardCaptureFromEvent(e);
            if (!cardCapture) return;
            e.preventDefault();
            const lastReply = reply.at(-1);
            const fallbackMessage: Message = {
              role: "assistant",
              text: cardCapture.title || "",
              time: run.time,
              runId: run.id,
            };
            setMenu({
              message: lastReply?.message ?? fallbackMessage,
              index: lastReply ? loadedFrom + lastReply.index : -1,
              cardCapture,
            });
          }}
        />
        {!live && (failed.includes(run.status) || !!groupFailure) && (
          <div className="error run-error"><span>{groupFailure || (run.ending === "timed-out" ? "Timed out" : run.status) + " · " + (run.detail || "Reply stopped.")}</span>{canControl && !groupFailure && run.id === lastUserRun && !busy && <button className="secondary" onClick={() => void window.botkins.retry(run.id).catch((e) => setNotice(e.message))}><RotateCcw size={13} />Try again</button>}</div>
        )}
      </Fragment>
    );
  };

  // What every row of the transcript shows from outside its own messages and turn. A row draws
  // again when one of these changes (src/ChatView.tsx, Row); what is its own is in its deps.
  const rowShared = useMemo(
    () => ({}),
    [state.bots, state.team, state.tasks, state.projects, state.spaces, state.settings, state.remote?.using, responseHost, state.inboxMembers, files, mentions, chatPeopleList, viewer, models, defaultProvider, group, bot, chat.id, chat.botId, chat.projectChat, loadedFrom, work, thinkingMode, stepsMode, showThinking, showUpdates, showTools, foldFinishedSteps, islandMode, usageLine, chatApiByRun, reading.key, busy, heldTurn, canManageAgents, canSend, openChat, openTask, openWiki, openToday, openProject, openSpace, prefill, pickModel, canShowApp, openMcpApp, inlineAppId, tucked],
  );
  // One message that is not part of a turn's row (a turn's first message, a voice line, a command).
  const renderMessage = (rawM: Message, i: number, entryIndex: number) => {
    // A model switch: "<previous> → <selected>" as a divider, where it happened.
    if (isModelSwitch(rawM))
      return <ChatDivider id={`message-${chat.id}-${loadedFrom + i}`} text={modelSwitchLine(rawM)} note={modelSwitchNote(rawM)} spoken={modelSwitchSpoken(rawM)} />;
    const rawInterim = !!rawM.interim && !isVoiceTranscriptInterim(rawM);
    let m = rawM;
    let interim = rawInterim;
    if (rawInterim && (!showUpdates || thinkingMode !== "open")) {
      const payload = interimCanvasPayload(rawM, seenStandalone.mediaPaths, seenStandalone.surfaceIds, { includeMedia: true });
      if (!payload) return null;
      interim = false;
      m = {
        ...rawM,
        interim: undefined,
        text: payload.mediaText,
        a2uiSurfaces: payload.a2uiSurfaces.length ? payload.a2uiSurfaces : undefined,
        actionCard: payload.actionCard,
        textFromCards: !payload.mediaText && payload.a2uiSurfaces.length > 0 ? true : undefined,
      };
    }
    const prev = i > 0 ? chat.messages[i - 1] : undefined;
    const delivery = deliveryName(m);
    const samePrevAssistant =
      prev?.role === "assistant" &&
      !delivery && !deliveryName(prev) &&
      !!prev.text &&
      prev.botId === m.botId &&
      (!prev.interim || isVoiceTranscriptInterim(prev)) &&
      !messageTimelineOwner(prev);
    const card = taskMessage(m);
    return (
      <>
        {(card || m.projectCard || m.text || m.actionCard || !!m.a2uiSurfaces?.length || m.role !== "assistant") && (
          m.projectCard || (!card && isAgentMessage(m)) ? (
            handoffRow(m, loadedFrom + i, entryIndex)
          ) : isAnswerReceipt(m, chat.messages[i - 1]) ? (
            <div
              id={`message-${chat.id}-${loadedFrom + i}`}
              data-mid={`${chat.id}-${loadedFrom + i}`}
              data-entry-index={entryIndex}
              className="answer-receipt"
              role="note"
            >
              {m.answer?.grouped ? <A2uiSurface chatId={chat.id} surface={groupReceipt(m.answer.requestId, m.text)} /> : answerReceiptLabel(m)}
            </div>
          ) : (
          <article
            id={`message-${chat.id}-${loadedFrom + i}`}
            data-mid={`${chat.id}-${loadedFrom + i}`}
            data-entry-index={entryIndex}
            data-settled={settledAt(entryIndex)}
            className={card ? "task-message" : messageClass(m, chat.messages, i)}
            onContextMenu={e => messageMenu(e, m, loadedFrom + i)}
          >
            {card ? null : interim ? (
              <>
                {m.text.trim() && <InterimUpdate text={m.text} files={files} onToggle={disclosed} />}
                {m.actionCard && (
                  <WorkflowActionCard
                    chatId={chat.id}
                    card={m.actionCard}
                    readOnly={!!(state.team && "me" in state.team)}
                    openChat={openChat}
                  />
                )}
                {!!m.a2uiSurfaces?.length &&
                  m.a2uiSurfaces.map((surface) => (
                    <A2uiSurface
                      inChat
                      key={surface.surfaceId}
                      chatId={chat.id}
                      surface={surface}
                      author={speakerOf(m.botId)}
                      bots={state.bots}
                      spaces={state.spaces}
                      openChat={openChat}
                      openSpace={openSpace}
                    />
                  ))}
              </>
            ) : m.role === "assistant" ? (
              // Consecutive replies from one bot share its label: only the first of a run shows it.
              !samePrevAssistant && showSpeaker(m) && (
                <b className="speaker">
                  {(() => {
                    const who = group ? state.bots.find((b) => b.id === m.botId) : bot;
                    return who && <BotAvatar bot={who} size={22} />;
                  })()}
                  <span className="speaker-name">{delivery ?? (group ? nameOf(m) : bot.name)}</span>
                </b>
              )
            ) : m.role === "user" ? (
              <>
                {personLabel(m, chat.messages, i)}
                {agentCaption(m)}
              </>
            ) : (
              <b className="command-label">Command output</b>
            )}
            {!interim && <>
              {m.quote && <blockquote className="msg-quote">{m.quote}</blockquote>}
              {card ?? recommendation(m) ?? (m.actionCard ? (
                <WorkflowActionCard
                  chatId={chat.id}
                  card={m.actionCard}
                  readOnly={!!(state.team && "me" in state.team)}
                  openChat={openChat}
                />
              ) : m.role === "command" && m.plain ? (
                <pre className="command-output">{m.text}</pre>
              ) : m.textFromCards && (m.a2uiSurfaces?.length || (m.runId && runs.get(m.runId)?.cards?.length)) ? null : m.role === "assistant" ? (
                (m.voiceCaption ?? m.text).trim()
                  ? renderAssistantBody(speakerOf(m.botId), <LandedAnswer chatId={chat.id} id={"m" + (loadedFrom + i)} runId={m.runId ?? ""} animate={animateReplies} previews={state.settings.linkPreviews} text={m.voiceCaption ?? m.text} files={files} mentions={mentions} />)
                  : null
              ) : (
                sentText(m)
              ))}
              {!!m.a2uiSurfaces?.length &&
                m.a2uiSurfaces.map((surface) => (
                  <A2uiSurface
                    inChat
                    key={surface.surfaceId}
                    chatId={chat.id}
                    surface={surface}
                    author={speakerOf(m.botId)}
                    bots={state.bots}
                    spaces={state.spaces}
                    openChat={openChat}
                    openSpace={openSpace}
                  />
                ))}
              <Attachments list={m.attachments} files={files} />
              {sentRecords(m)}
              <ReactionList state={state} message={m} />
              {/* The turn's tag; a reply from before it keeps the router's quiet line. */}
              {turnTagUnder(m, i) ?? (m.role === "assistant" && m.router && (
                <small className="message-router" title={routerDetail(m.router) || undefined}>
                  {routerLabel(m.router, routeName)}
                </small>
              ))}
              {usageUnder(m, i)}
              {restFooter(m, i)}
            </>}
          </article>
          )
        )}
      </>
    );
  };

  return (
    <div ref={conversation} className={"conversation" + (paneShown ? " with-side" : "")} data-work={paneShown ? layout : undefined}>
      <div className="chat-main" ref={main} inert={paneCovers || undefined}
        onDragOver={e => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
        onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); dropRecipe(e.dataTransfer); } }}
        onClickCapture={(event) => {
        const host = state.remote?.using;
        if (host && (host.member || !host.capabilities.includes("pr-panel-v1"))) return;
        const link = event.target instanceof Element && event.target.closest(".md a[href], button.link-preview, a.pr-reference");
        const target = link && pullRequestUrl(link.getAttribute("href") ?? link.getAttribute("title"));
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        setPull({ url: target.url, chatId: chat.id });
        showItem("pull");
      }}>
        {showPeople && peopleView && (
          <PeopleDialog
            state={state}
            chat={chat}
            close={() => setShowPeople(false)}
            left={() => {
              setShowPeople(false);
              back();
            }}
          />
        )}
      {/* The header keeps what a person reaches for in every chat: the chat list (or back), who
          this is with one line of status, the project, a context ring, the side pane and the ⋯
          menu. Details keeps its own model and context controls. */}
      <div className={"chathead" + (faceHead ? " face-head" : "")}>
        {faceHead?.menu}
        {backTo && (
          <button type="button" className="chathead-back" aria-label={"Back to " + backTo} title={"Back to " + backTo} onClick={back}>
            <ArrowLeft size={18} />
          </button>
        )}
        {group && !faceHead ? (
          <span className="group-avatars" aria-hidden="true">
            {members.map((m) => (
              <BotAvatar key={m.id} bot={m} state={botActivity(state, m.id)} size={28} animated />
            ))}
          </span>
        ) : (() => {
          // A single live face and a fixed resting inset. Releasing follow moves only the
          // header layers, so a resize or a stream cannot move the line the person is reading.
          const identity = chat.main && state.settings.showNameAndRole !== false ? chatIdentity(bot) : "";
          const head = <BotAvatar bot={bot} state={face} size={faceHead && chat.main ? 44 : 40} animated />;
          const headLabel = chat.topicChannel || chat.projectChat ? chat.title + " channel" : bot.name + "’s profile";
          return faceHead ? (
            <button type="button" className={"face-head-avatar" + (chat.main ? " main-identity" : " named")}
              data-face-anchor data-compact={chat.main && away || undefined} data-caption={!!identity || undefined}
              aria-label={headLabel} title={identity || headLabel}
              onClick={(event) => faceHead.profile(event.currentTarget)}>
              {chat.main ? <span className="identity-avatar">{head}</span> : head}
              {identity && <span className="identity-caption" aria-hidden="true">{identity}</span>}
              {!chat.main && <span className="face-head-name" aria-hidden="true">{group || threadName ? chat.title : bot.name}</span>}
            </button>
          ) : head;
        })()}
        {faceHead && (updatesPill || updatesPanel || backgroundPill || backgroundPanel) && (
          <div className="face-pills">
            {(updatesPill || updatesPanel) && (
              <button type="button" className="face-updates" data-needs={needs > 0 || undefined} aria-haspopup="dialog" aria-expanded={!!updatesPanel} aria-label={updatesPill?.spoken ?? "Updates"}
                onClick={() => {
                  setBackgroundOpen(undefined);
                  setUpdatesOpen(updatesPanel ? undefined : { chatId: chat.id, since: found?.since ?? 0 });
                }}>
                {updatesPill?.text ?? "Updates"}
              </button>
            )}
            {(backgroundPill || backgroundPanel) && (
              <BackgroundPill label={backgroundPill ?? "In the background"} open={backgroundPanel} toggle={() => {
                setUpdatesOpen(undefined);
                setBackgroundOpen(backgroundPanel ? undefined : chat.id);
              }} />
            )}
          </div>
        )}
        <div className="chathead-title">
          {/* A thread that has a name is headed by it, with its bot under it; a main chat is the bot's own. */}
          <h2>{group || threadName ? chat.title : bot.name}</h2>
          <small>
            {chat.projectChat
              ? "Channel" + (members.length ? " · " + members.map((m) => m.name).join(", ") : "")
              : chat.topicChannel
              ? ["Channel", bot.name + " (Lead)", chat.topicChannel.purpose].filter(Boolean).join(" · ")
              : group
              ? chat.title === members.map((m) => m.name).join(", ")
                ? "Group chat · " + members.length + " bots"
                : members.map((m) => m.name).join(", ")
              : [threadName ? bot.name : chat.main && "Main chat", modelLabel(model, models, defaultProvider)].filter(Boolean).join(" · ") || bot.role}
          </small>
        </div>
        <div className="chathead-tools">
          <StudioReview key={target} state={state} chatId={chat.id} />
          {faceHead?.mark}
          {project && (
            <div className="project-tag">
              <span className="project-label" title={chat.folder ?? project.folder ?? project.name}>
                {project.folder ? <FolderGit2 size={13} /> : <FolderKanban size={13} />}
                <span>{project.name}</span>
                {project.folders && project.folder && <small>{chat.folder ?? project.folder}</small>}
                {project.folder && <em>{modeLabels[mode].label}</em>}
              </span>
              {project.folder && (
                <button
                  className="chathead-icon"
                  aria-label="Changes"
                  title="Changes"
                  aria-pressed={showChanges}
                  onClick={() => setShowChanges((v) => !v)}
                >
                  <FileDiff size={17} />
                </button>
              )}
            </div>
          )}
          {context && context.limit > 0 && (
            <div className="context-meter">
              <button
                ref={contextButton}
                className="context-open context-ring"
                aria-haspopup="dialog"
                aria-expanded={contextOpen}
                aria-label={"Context window: " + percent + "% used" + (cacheLabel ? ", " + cacheLabel : "") + ". Show details"}
                title={cacheLabel ? "Context window · " + cacheLabel : "Context window"}
                onClick={() => setContextOpen(!contextOpen)}
              >
                <ContextRing percent={percent} />
                <small>{percent}%</small>
                {cacheLabel && <small className={"context-cache-tag tone-" + cacheToneClass}>· {cacheLabel}</small>}
              </button>
            </div>
          )}
          {hasTodos && <TodoControl id={todoId} todos={todos} open={todosOpen} toggle={toggleTodos} />}
          <div className={canGoal && chat.chatGoal ? "goal-capsule" : "goal-passthrough"}>
          {canGoal && chat.chatGoal && <GoalButton goal={chat.chatGoal} open={showGoal} />}
          {(panels.length > 0 || beside.item || reopens()) && <button
            ref={workButton}
            type="button"
            className="chathead-icon chathead-work"
            aria-label={beside.item ? "Close work" : "Open work"}
            title={beside.item ? "Close work" : "Open " + (panels.find((p) => p.id === reopens())?.title ?? "work")}
            aria-expanded={!!beside.item}
            aria-description={unseen ? "Something new" : undefined}
            onClick={() => {
              if (beside.item) {
                hideWork();
                return paneAction(chat.id, "closed");
              }
              const id = reopens();
              if (id) showItem(id);
            }}
          >
            <PanelRight size={18} aria-hidden="true" />
            {unseen && <i className="pane-dot" aria-hidden="true" />}
          </button>}
          <ChatOptions
            key={chat.id}
            state={state}
            chat={chat}
            fail={(error) => setNotice(error instanceof Error ? error.message : String(error))}
            find={chat.messages.length ? () => openFind.current?.() : undefined}
            threads={threads}
            openTodos={todos.length && !hasTodos && !todosOpen ? toggleTodos : undefined}
            goal={goalActions.open}
            activity={latest ? () => openerFor(latest.id)() : undefined}
            pin={canSend ? togglePin : undefined}
            background={!showTools || work === "off" ? backgroundMenu : undefined}
            agents={chatWorkers.length ? () => openWorker(AGENTS_LIST) : undefined}
            details={group ? undefined : () => showDetail("chat")}
            files={filesOffered(state) ? () => showItem("files") : undefined}
            artifacts={() => showItem("artifacts")}
            controls={chatDetails}
            context={context && context.limit > 0 ? { percent, open: openContext } : undefined}
            invite={!chat.main && peopleView ? () => setShowPeople(true) : undefined}
            botSettings={canManageAgents ? botSettings : undefined}
            exportMarkdown={teamCan(state, "chats", "export") && chat.messages.length ? exportMarkdown : undefined}
            saved={() => setNotice("Exported")}
            onArchive={() => confirm("Archive", archiveNow)}
            onRestore={restoreNow}
          />
          </div>
        </div>
      </div>
      <div className="messages-wrap">
        {(updatesPanel || (outside && panelKept === chat.id)) && (
          <UpdatesPanel key={chat.id} open={!!updatesPanel} list={outside?.list(closeUpdates)} items={freshUpdates} earlier={earlierUpdates} bots={state.bots} card={updateCard} close={closeUpdates} />
        )}
        {faceHead && backgroundOpen === chat.id && (
          <BackgroundPanel key={"background:" + chat.id} rows={background} botName={bot.name} canStop={teamCan(state, "chats", "control")} opener={backgroundOpener} close={() => setBackgroundOpen(undefined)} />
        )}
        {contextOpen && context && context.limit > 0 && (
          <ContextDetails
            chat={chat}
            hostId={chatHost}
            runs={state.runs.filter((r) => r.chatId === chat.id)}
            fallbackModel={model}
            busy={busy}
            compacting={compacting}
            close={closeContext}
            compact={manageChat ? () => {
              closeContext();
              compactNow();
            } : undefined}
            reset={ownMain ? () => {
              closeContext();
              resetContext();
            } : undefined}
          />
        )}
        <ChatFind
          openFind={openFind}
          key={marker?.at}
          onSearching={setSearching}
          indexed={searching ? outline : undefined}
          locate={locate}
          root={scroller}
          chatId={chat.id}
          onScreen={onScreen}
          reveal={() => {
            chaser.cancel();
            readingBeginning.current = false;
            setFollowState({ mode: "released", atEnd: false });
          }}
        />
        <div
          className="messages"
          ref={scroller}
          // While pinned, the chaser owns scrollTop. Native anchoring during reflow can
          // otherwise look like a user scroll. Restore it when reading earlier messages.
          style={{ overflowAnchor: away ? "auto" : "none" }}
          onScroll={() => {
            const el = scroller.current;
            if (!el || readingBeginning.current || chaser.isProgrammaticScroll(el.scrollTop)) return;
            const end = isAtEnd();
            const userDriven = Date.now() <= userIntentUntil.current || !chaser.isActive();
            if (!userDriven) return;
            const prev = followState.current;
            const next = transitionFollow(prev, { type: "user-scroll", atEnd: end });
            if (next !== prev) setFollowState(next);
            if (!end && busy && latest && onScreen) completions.readerMoved(chat.id, latest.id);
          }}
          onWheel={noteUserScrollIntent}
          onPointerDown={noteUserScrollIntent}
          onTouchStart={noteUserScrollIntent}
          onKeyDown={noteUserScrollIntent}
        >
          <div className="chat-column" ref={column}>
          {chat.messages.length === 0 && !timelineBusy && !pending.length && chat.projectChat && (
            <div className="emptychat group-empty">
              <h2>{"Talk about " + (project?.name ?? "this project")}</h2>
              <p>Pick the bot and model below. Everyone shares this conversation.</p>
            </div>
          )}
          {chat.messages.length === 0 && !timelineBusy && !pending.length && group && !chat.projectChat && (
            <div className="emptychat group-empty">
              <span className="group-avatars large" aria-hidden="true">
                {members.map((m) => (
                  <BotAvatar key={m.id} bot={m} size={80} animated={false} />
                ))}
              </span>
              <h2>{chat.topicChannel ? chat.title : "Start the group chat"}</h2>
              {chat.topicChannel ? (
                <p>
                  {chat.topicChannel.purpose && <>{chat.topicChannel.purpose}<br /></>}
                  {members.length > 1
                    ? bot.name + " answers unless you @ someone. Use @everyone to ask them all."
                    : bot.name + " replies here."}
                </p>
              ) : (
                <p>{members.map((m) => m.name).join(", ")} answer in turn. Use @ to ask one, or @everyone.</p>
              )}
            </div>
          )}
          {chat.messages.length === 0 && !timelineBusy && !pending.length && !group && (
            <div className="emptychat">
              {!chat.main && <BotAvatar bot={bot} state={face} size={136} />}
              <h2>{bot.name}</h2>
              <p>{helloLine(bot)}</p>
              <div className="starters">
                {starters(bot).map((s) => (
                  <button key={s} onClick={() => prefill(s)}>
                    {s}
                  </button>
                ))}
              </div>
              {!started &&
                (project || choosingProject ? (
                  <div className="empty-project">
                    <ProjectPicker
                      state={state}
                      botIds={chat.botIds?.length ? chat.botIds : [chat.botId]}
                      projectId={chat.projectId}
                      mode={mode}
                      folder={chat.folder}
                      change={(projectId, next, path) =>
                        void window.botkins
                          .setChatProject(chat.id, projectId ?? null, next, path)
                          .catch((e) => setNotice(e.message))
                      }
                      fail={(e) => setNotice(e instanceof Error ? e.message : String(e))}
                    />
                  </div>
                ) : (
                  <button className="textbutton empty-project-open" onClick={() => setChoosingProject(true)}>
                    <FolderKanban size={15} /> Work in a project…
                  </button>
                ))}
            </div>
          )}
          {chat.forkedFrom && chat.messages.length > 0 && (
            <p className="fork-note">
              <GitFork size={13} /> Forked from an earlier chat
            </p>
          )}
          {marker && !inspecting && !transcriptWindow.hasOlder && loadedFrom <= marker.before && (
            <div style={{ textAlign: "center" }}>
              <ChatDivider text={clearedLabel(marker.at)} />
              <button type="button" className="btn small quiet" onClick={() => canvasAction("show")}>Show earlier messages</button>
            </div>
          )}
          {historic && (() => {
            const prior = supersededTaskCards([...historic.messages, ...chat.messages]);
            const liveSurfaceIds = collectReplyMediaAndSurfaces(chat.messages).surfaceIds;
            const seenHistoric = collectReplyMediaAndSurfaces(historic.messages);
            const externalRuns = new Set<string>();
            for (const id of liveSurfaceIds) seenHistoric.surfaceIds.add(id);
            return historic.messages.map((rawHistoric, i) => {
              if (prior.has(i)) return null;
              if (historic.from + i < (before ?? 0) || historic.from + i >= loadedFrom || isSilentMessage(rawHistoric)) return null;
              if (rawHistoric.from?.kind === "agent" && rawHistoric.runId) externalRuns.add(rawHistoric.runId);
              let rawMessage = rawHistoric;
              if (liveSurfaceIds.size && rawMessage.a2uiSurfaces?.some((s) => s?.surfaceId && liveSurfaceIds.has(s.surfaceId))) {
                const remaining = rawMessage.a2uiSurfaces.filter((s) => !s?.surfaceId || !liveSurfaceIds.has(s.surfaceId));
                if (rawMessage.textFromCards && !remaining.length && !rawMessage.actionCard && !rawMessage.attachments?.length && !rawMessage.mentions?.length) {
                  return null;
                }
                rawMessage = { ...rawMessage, a2uiSurfaces: remaining.length ? remaining : undefined };
              }
              const showRawInterim =
                !rawMessage.interim ||
                (thinkingMode === "open" &&
                  (!foldFinishedSteps || !rawMessage.runId || !runs.has(rawMessage.runId) || runs.get(rawMessage.runId)?.status === "Working"));
              let message = rawMessage;
              if (!showRawInterim) {
                const payload = interimCanvasPayload(rawMessage, seenHistoric.mediaPaths, seenHistoric.surfaceIds, { includeMedia: true });
                if (!payload) return null;
                message = {
                  ...rawMessage,
                  interim: undefined,
                  text: payload.mediaText,
                  a2uiSurfaces: payload.a2uiSurfaces.length ? payload.a2uiSurfaces : undefined,
                  actionCard: payload.actionCard,
                  textFromCards: !payload.mediaText && payload.a2uiSurfaces.length > 0 ? true : undefined,
                };
              }
              const card = taskMessage(message);
              const delivery = deliveryName(message);
              return message.projectCard || (!card && isAgentMessage(message)) ? (
                handoffRow(message, historic.from + i)
              ) : isAnswerReceipt(message, historic.messages[i - 1]) ? (
                <div
                  key={historic.from + i}
                  id={`message-${chat.id}-${historic.from + i}`}
                  className="answer-receipt"
                  role="note"
                >
                  {message.answer?.grouped ? <A2uiSurface chatId={chat.id} surface={groupReceipt(message.answer.requestId, message.text)} /> : answerReceiptLabel(message)}
                </div>
              ) : (
                <article key={historic.from + i} id={`message-${chat.id}-${historic.from + i}`} className={card ? "task-message" : messageClass(message, historic.messages, i)} onContextMenu={e => messageMenu(e, message, historic.from + i)}>
                  {!card && message.role === "user" && personLabel(message, historic.messages, i)}
                  {message.role === "assistant" && !rawHistoric.interim && (delivery || (message.runId && externalRuns.has(message.runId))) && (
                    <b className="speaker">
                      <BotAvatar bot={speakerOf(message.botId)} size={22} animated={false} />
                      <span className="speaker-name">{delivery ?? speakerOf(message.botId).name}</span>
                    </b>
                  )}
                  {card ?? recommendation(message) ?? (message.actionCard ? (
                    <WorkflowActionCard
                      chatId={chat.id}
                      card={message.actionCard}
                      readOnly={!!(state.team && "me" in state.team)}
                      openChat={openChat}
                    />
                  ) : message.textFromCards && (message.a2uiSurfaces?.length || (message.runId && runs.get(message.runId)?.cards?.length)) ? null : message.role === "assistant" ? (
                    message.text.trim()
                      ? renderAssistantBody(speakerOf(message.botId), <AnswerText previews={state.settings.linkPreviews} text={message.text} files={files} mentions={mentions} />)
                      : null
                  ) : (
                    sentText(message)
                  ))}
                  {!!message.a2uiSurfaces?.length &&
                    message.a2uiSurfaces.map((surface) => (
                      <A2uiSurface
                        inChat
                        key={surface.surfaceId}
                        chatId={chat.id}
                        surface={surface}
                        author={speakerOf(message.botId)}
                        bots={state.bots}
                        spaces={state.spaces}
                        openChat={openChat}
                        openSpace={openSpace}
                      />
                    ))}
                  <Attachments list={message.attachments} files={files} />
                  <ReactionList state={state} message={message} />
                </article>
              );
            });
          })()}
          {(transcriptWindow.hasOlder || history.earlier) && (
            <div ref={windowSentinelRef} className="transcript-window-sentinel" aria-hidden="true" />
          )}
          {/* Keyed by the chat: opening another chat mounts its rows afresh instead of reshaping this chat's. */}
          <Fragment key={chat.id}>
            {displayEntries.slice(transcriptWindow.start, transcriptWindow.end).map((entry, offset) => {
              const entryIndex = transcriptWindow.start + offset;
              if (entry.kind === "timeline") {
                const run = entry.run;
                // The turn under way, and the newest turn (its to-do chip and its buttons), draw on every render.
                if (run.status === "Working" || run === latest) return <Row key={"t:" + run.id} deps={[{}]} render={() => renderTimeline(run, entryIndex)} />;
                const owned = ownedByRun.get(run.id) ?? NONE;
                const deps: unknown[] = [rowShared, run, owned, entryIndex, settledAt(entryIndex), run.id === lastUserRun];
                for (const worker of workersByRun.get(run.id) ?? []) {
                  deps.push(worker);
                  if (worker.requests?.length) deps.push(requests.some(r => worker.requests?.includes(r.id)));
                }
                // A message's look depends on the one before it (a person's run of messages, an answer's receipt).
                for (const { message, index } of owned) deps.push(chat.messages[index - 1], message.role === "user" && startsPersonRun(chat.messages, index, viewer));
                return <Row key={"t:" + run.id} deps={deps} render={() => renderTimeline(run, entryIndex)} />;
              }
              const { message, index } = entry;
              if (isSilentMessage(message)) return null;
              const owner = message.runId ? runs.get(message.runId) : undefined;
              const deps = [
                rowShared,
                message,
                entryIndex,
                settledAt(entryIndex),
                chat.messages[index - 1],
                startsPersonRun(chat.messages, index, viewer),
                owner,
                !!message.runId && turnReplyOf.get(message.runId) === index,
                !!message.runId && lastReplyOfRun.get(message.runId) === index,
                message.interim ? seenStandalone : null,
              ];
              return <Row key={"m:" + (message.clientMessageId ?? loadedFrom + index + ":" + (message.time ?? ""))} deps={deps} render={() => renderMessage(message, index, entryIndex)} />;
            })}
          </Fragment>
          {transcriptWindow.hasNewer && (
            <div ref={newerSentinelRef} className="transcript-window-sentinel" aria-hidden="true" />
          )}
          {busy && !timelineBusy && group && hasText && showUpdates && !transcriptWindow.hasNewer && (
            <article className="assistant live">
              {speaker && (
                <b className="speaker">
                  <BotAvatar bot={speaker} state={botActivity(state, speaker.id)} size={22} animated={false} />
                  <span className="speaker-name">{speaker.name}</span>
                </b>
              )}
              {renderAssistantBody(speaker ?? bot, <LiveReply animate={animateReplies} previews={state.settings.linkPreviews} updates={updates} workspace={workspace} files={files} follow={follow} />)}
            </article>
          )}
          {busy && !timelineBusy && !group && hasText && showUpdates && !transcriptWindow.hasNewer && (
            <article className="assistant live">
              {!chat.main && !(chat.messages.at(-1)?.role === "assistant" && chat.messages.at(-1)?.text) && (
                <b className="speaker">
                  <BotAvatar bot={bot} state={activity} size={22} animated={false} />
                  <span className="speaker-name">{bot.name}</span>
                </b>
              )}
              {renderAssistantBody(bot, <LiveReply animate={animateReplies} previews={state.settings.linkPreviews} updates={updates} workspace={workspace} files={files} follow={follow} />)}
            </article>
          )}
          {/* Keep one stable bubble after both reply paths, never inside a transient update or tool row. */}
          {!transcriptWindow.hasNewer && rippleShows(latest, busy, turnWaits || !!chat.waitingForOwner) && (responseHost && responseHost.state !== "online" ? <Reconnecting /> : (
            <LiveSegment key={target} lineKey={chat.id + ":" + (timelineBusy ? latest.id : "")} run={timelineBusy ? latest : undefined} bots={state.bots} jobs={timelineBusy ? latestJobs : []}
              work={work} thinking={liveThinking} intent={liveIntent}
              open={openerFor(latest?.id ?? "")} openJob={jobOpenerFor(latest?.id ?? "")}
              showThinking={showThinking} showTools={showTools}>
              <Ripple animate={onScreen && !paneCovers && state.settings.appearance.avatarAnimations !== false} />
            </LiveSegment>
          ))}
          <KeepPlace turn={workingRunId ?? heldTurn} scroller={scroller} released={() => followState.current.mode !== "following"} />
          {panels.filter(panel => panel.kind === "screen").map(panel => (
            <button key={panel.id} className="screen-card" onClick={() => {
              openComputer();
              showItem(panel.id);
            }} onContextMenu={event => screenMenu.show(event, "Screen", [{ label: "Close screen", icon: X, run: () => void removeWork(panel) }])}>
              <Monitor size={20} /> {panel.title}
            </button>
          ))}
          {pending.map(m => (
            <article className="user" key={m.clientMessageId} aria-label="Sending message">
              {m.quote && <blockquote className="msg-quote">{m.quote}</blockquote>}
              {sentText(m)}
              <Attachments list={m.attachments} files={files} />
              {sentRecords(m)}
            </article>
          ))}
          {canControl && queued.length > 0 && (
            <section className="queued" aria-label="Queued messages">
              {queued.map((q) => (
                <div className={(q.from && q.from.kind !== "guest") || q.handoffFrom ? "queued-row queued-handoff" : "queued-row"} key={q.id}>
                  <Clock size={14} />
                  {(q.from && q.from.kind !== "guest") || q.handoffFrom ? <>
                    <small>Queued</small>
                    <IncomingAgentMessage id={`queued-${q.id}`} message={{ ...q, role: "user" }} bots={state.bots} calledBotId={chat.botId} files={files} onToggle={disclosed} />
                  </> : <span className="queued-text">
                    <small>{q.from?.kind === "guest" ? "Queued from " + q.from.name + " (guest)" : "Queued"}</small>
                    {isAnswerReceipt({ role: "user", text: q.text }) ? answerReceiptLabel(q) : q.text}
                    {!!q.attachments?.length && (
                      <small>
                        {" "}
                        · {q.attachments.length} {q.attachments.length === 1 ? "attachment" : "attachments"}
                      </small>
                    )}
                  </span>}
                  <button
                    className="secondary"
                    onClick={() => void window.botkins.sendNow(chat.id, q.id).catch((e) => setNotice(e.message))}
                  >
                    {!busy ? "Send now" : state.steerable?.[chat.id] && !q.text.startsWith("/") && !q.steerFailed ? "Steer now" : "Interrupt & send"}
                  </button>
                  {busy && state.steerable?.[chat.id] && !q.text.startsWith("/") && !q.steerFailed && (
                    <button
                      className="secondary"
                      onClick={() => void window.botkins.sendNow(chat.id, q.id, { mode: "interrupt" }).catch((e) => setNotice(e.message))}
                    >
                      Interrupt &amp; send
                    </button>
                  )}
                  <button
                    aria-label="Remove queued message"
                    onClick={() => void window.botkins.unqueue(chat.id, q.id).catch((e) => setNotice(e.message))}
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </section>
          )}
          </div>
        </div>
        {/* Always there, so it can fade in and out; hidden, it is out of the tab order and out of reach. */}
        <Button
          variant="glass"
          icon={<ArrowDown size={18} strokeWidth={2.25} aria-hidden="true" />}
          className={"to-latest" + (away ? " shown" : "")}
          aria-label="Scroll to latest message"
          title="Scroll to latest message"
          aria-hidden={!away}
          tabIndex={away ? 0 : -1}
          onClick={(e) => {
            glideToBottom();
            // From the keyboard, focus moves on to the composer, since the button hides.
            if (e.detail === 0) document.querySelector<HTMLElement>(".composewrap textarea")?.focus();
          }}
        />
        <ScrollTimeline
          chatId={chat.id}
          messages={outline ?? chat.messages}
          loadedFrom={outline ? 0 : loadedFrom}
          onVisible={setRailVisible}
          scrollerRef={scroller}
          onJump={jumpToTimelineAnchor}
        />
        {notice && (
          <Glass className="canvas-notice" role="status">
            {notice}
          </Glass>
        )}
      </div>
      {screenMenu.node}
      <div className="composewrap" ref={composeArea}>
        {reading.error && (
          <div className="voice-strip note error" role="alert">
            <span>Couldn't read that aloud. {reading.error}</span>
            <span className="voice-actions">
              <button type="button" className="set-button" onClick={clearReadingError}>
                Close
              </button>
            </span>
          </div>
        )}
        <div className="canvas-chips">
          <ChatPullRequests
            key={chat.id + ":" + (chat.activeFork ?? "")}
            messages={chat.messages}
            host={state.remote?.using}
            showPill={!!composer && !chat.hostDispatch}
            open={(url) => {
              setPull({ url, chatId: chat.id });
              showItem("pull");
            }}
          />
        </div>
        {blocked.length > 0 && project && (
          <div className="access-blocked" role="alert">
            <ShieldAlert size={16} />
            <span>
              {blocked.map((b) => b.name).join(", ")} {blocked.length === 1 ? "doesn’t" : "don’t"} have access to the project “{project.name}”, so this chat is paused. Nothing was deleted.
              {!teamCan(state, "settings", "manage") && " Access is given in Settings › Bot access."}
            </span>
            {teamCan(state, "settings", "manage") && (
              <button type="button" className="btn soft small" onClick={() => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "Access" }))}>Bot access</button>
            )}
          </div>
        )}
        {project?.folder && showChanges && (
          <ProjectChanges chatId={chat.id} key={chat.id} state={state} projectId={project.id} close={() => setShowChanges(false)} />
        )}
        {chat.waitingForOwner && <div className="response-line" role="status"><CircleAlert size={17} aria-hidden="true" />Waiting for the owner to approve</div>}
        {!canSend && <div className="chat-typing-bar" role="status">Read-only chat</div>}
        {canSend && chat.externalTaskRequestId && (
          <StopExternalTask key={chat.id} chat={chat} state={state} fail={e => setNotice(e instanceof Error ? e.message : String(e))} />
        )}
        {canSend && requests.map(request => (
          <RequestPanel
            key={request.id}
            req={request}
            worker={requestWorker(request, chatWorkers)}
            count={requests.length}
            bot={state.bots.find((b) => b.id === request.botId)?.name ?? bot.name}
            botInfo={state.bots.find((b) => b.id === request.botId) ?? bot}
          />
        ))}
        {side && (
          <section className="side-answer" aria-label="Side answer">
            <div>
              <strong>Side question</strong>
              <button aria-label="Dismiss side answer" onClick={dismissSide}>
                <X size={15} />
              </button>
            </div>
            <small>{side.question}</small>
            <RichText text={side.answer || side.error || "Asking the model…"} />
          </section>
        )}
        {(() => {
          const typingLabel = formatTypingLabel(state.typing?.[chat.id], peopleView?.me ?? "owner");
          if (!typingLabel) return null;
          return (
            <div className="chat-typing-bar" role="status" aria-live="polite">
              <span className="chat-typing-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span>{typingLabel}…</span>
            </div>
          );
        })()}
        {compactionPill && (
          <div className="compaction-pill-wrap">
            <CompactionPill pill={compactionPill} onDismiss={(key) => dismissCompaction(chat.id, key)} />
          </div>
        )}
        {/* The rail over the message box: always there, and it draws nothing while no segment shows
            (a side pane can be attached to a chat that has no agents). */}
        {talk.strip}
        <ComposerDockContext.Provider value={(
          <ContextRail key={chat.id + ":" + (chat.activeFork ?? "")} chatId={chat.id} own={teammate ? [{ ...teammate.words, onPress: () => openWorker(teammate.id ?? AGENTS_LIST) }] : []} />
        )}>
          <GoalContext.Provider value={goalActions}>
            <QuoteContext.Provider value={{ quote, setQuote }}>{composer}</QuoteContext.Provider>
          </GoalContext.Provider>
        </ComposerDockContext.Provider>
      </div>
      {menu && <MessageDrawer key={`${menu.index}-${menu.cardCapture?.title ?? ""}`} target={drawerFor(menu.message, menu.index, menu.cardCapture)} close={() => setMenu(undefined)} />}
      </div>
      {todosOpen && <TodoPanel key={String(paneShown)} id={todoId} todos={todos} close={() => setTodoTarget(undefined)}
        transfer={canSend && !busy && todos.some(todo => !closed(todo))
          ? () => void window.botkins.send(chat.id, TRANSFER_TODOS).catch(e => setNotice(e.message)) : undefined} />}
      {chatDialog.node}
      {appCard && inlineAppId && <FrostSheet title={appCard.title || appCard.tool} close={() => setAppRequest(undefined)}>{appView}</FrostSheet>}
      {goalOpen && <GoalSheet key={target} chat={chat} agent={goalAgent} outdated={outdated} close={() => setGoalTarget(undefined)} />}
      {paneBeside && <WorkDivider label="chat and work" />}
      {paneCovers && layout === "sheet" && <div className="work-scrim" aria-hidden="true" onClick={closeWork} />}
      {paneShown && (
        <WorkPane key={chat.id} layout={layout} work={beside} change={changeWork} close={closeWork} remove={removeWork} hosted={hosted}
          chatUpdates={found?.all.length ? <UpdateList items={found.all} bots={state.bots} card={updateCard} /> : undefined}
          suggest={composer && !chat.hostDispatch ? suggestEdits : undefined} address={composer && !chat.hostDispatch ? addressAuthor : undefined}
          inspect={inspect?.chatId === chat.id ? inspect : undefined} inspectWorker={inspectWorker?.chatId === chat.id ? inspectWorker : undefined} latestRunId={latest?.id}
          pull={pull?.chatId === chat.id ? pull : undefined} preview={preview?.chatId === chat.id ? preview : undefined}
          app={appCard && appRequest?.mode === "pip" ? { title: appCard.title || appCard.tool, cardId: appCard.id, view: appView } : undefined}
          state={state} chat={chat} bot={bot} face={face} group={group} openComputer={openComputer} openRoutines={openRoutines} openBot={openBot} openChat={openChat} details={chatDetails} files={files} newThread={newThread} canTalk={!!composer && !group} watching={!!watching} />
      )}
      {computer && !computer.member && computer.state === "online" && onScreen && watching?.hostId === computer.id && watching.chatId === chat.id &&
        <ComputerScreen key={computer.id + "/" + chat.id} host={computer} close={closeComputer} />}
      {gallery?.chatId === chat.id && (
        <MediaLightbox
          key={gallery.items.map((g) => g.item.id).join(",") + ":" + gallery.index}
          items={gallery.items}
          initialIndex={gallery.index}
          chatId={chat.id}
          revision={artifactRevision}
          host={hostId ?? ""}
          remote={remoteHost}
          onClose={() => setGallery(undefined)}
        />
      )}
    </div>
  );
}

// The last notification whose item opened the panel, so coming back to the chat doesn't open it again.
let askedShown = 0;

/** The window's functions from the page above are made anew on every render; the rows below keep what they were given. */
export default function ChatView(props: Parameters<typeof ChatViewBody>[0]) {
  const { state, chat, workspace } = props;
  const host = state.remote?.using ?? state.remote?.unifiedHosts?.find(item => item.id === chat.hostId);
  const hostId = state.remote?.using?.id ?? listHost(state, chat.hostId) ?? "local";
  const guard = useMemo(() => ({ hostId, unified: !!state.remote?.unified, selection: state.remote?.selection ?? 0 }),
    [hostId, state.remote?.unified, state.remote?.selection]);
  const scope = JSON.stringify([workspace, hostId, chat.id, chat.activeFork]);
  const member = !!(state.team && "me" in state.team) || !!host?.member;
  const closes = hostId === "local" || !!host?.capabilities?.includes("card-dismiss-v1");
  const person = useMemo(() => closes ? { member } : null, [closes, member]);
  return <PlanReaderHost chatId={chat.id} scope={scope} guard={guard} owner={!member}>
    <CardPerson.Provider value={person}>
      <ChatViewBody {...useStableFunctions(props)} />
    </CardPerson.Provider>
  </PlanReaderHost>;
}
