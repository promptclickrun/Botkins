import { OpenWorkerChat, showsWorkers } from "./ChildWork";
import { WorkerChat } from "./WorkerChat";
import { useFollowingSync } from "./followingOutbox";
import type { ChildWorkRow } from "./shared/childWork";
import { getFaces, setFaces } from "./downloadedFaces";
import { avatarSource, loadGeneratedAvatar } from "./GenerateAvatar";
import { loadAvatarBatch } from "./shared/generatedAvatar";
import { resolveAccessibleSpace } from "../desktop/link/a2ui.mjs";
import { missingDownloadedFaceIds } from "../desktop/link/settings-sync.mjs";
import { PendingSends } from "../desktop/link/pending-sends";
import { triggerCompaction } from "./compactionStore";
import { CompletionScroll } from "./completionScroll";
import { resolveSwitchHold, SWITCH_HOLD_MS } from "./transcriptViewport";
import { chatDisplayEvent, readChatDisplay, settleChatDisplay } from "./chatDisplay";
import { syncedSwitches, syncedWork } from "./shared/workStory";
import { detectClientTimeZone } from "./shared/timezones";
import { Activity, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  Inbox as InboxIcon,
  ChevronLeft, UserPlus,
  BrainCircuit,
  SlidersHorizontal,
  ChevronRight,
  MailOpen,
  PanelLeftOpen,
  Search,
  SquarePen,
  Store,
  X,
  ShieldCheck,
  Menu,
  Sparkles,
} from "lucide-react";
import { useAssignment, AssignmentControls } from "./desk/Assignment";
import { ViewSwitch, Wordmark, type Destination } from "./desk/Navigation";
import { WorkspaceCanvas } from "./desk/WorkspaceCanvas";
import { frontItem, studioThreads } from "./desk/workspaceModel";
import CommandPalette from "./CommandPalette";
import Inbox from "./InboxPage";
import { inboxNeeds, visibleInboxNeeds } from "./inboxQueue";
import { useInboxDay } from "./useInboxDay";
import { useInboxDismissals } from "./useInboxDismissals";
import { readStartScreen, START_SCREEN_EVENT } from "./startScreen";
import ChannelsPage from "./face/ChannelsPage";
import FaceHome, { type FaceEntry } from "./face/FaceHome";
import FaceMenu, { type FacePlace } from "./face/FaceMenu";
import FacePage, { FaceAction, FaceFrame } from "./face/FacePage";
import FaceProfile from "./face/FaceProfile";
import { faceColors, modelFamily, type FaceActivity } from "./shared/face";
import { flyHome, flyIntoChat, flyToProfile } from "./face/faceMotion";
import { lookOf, colorOf, type AvatarState } from "./botkins";
import { FaceEscape, faceVars } from "./face/FaceChat";
import "./face/face.css";
import InboxSheet from "./InboxSheet";
import { inboxBots, inboxMain, inboxSession, inboxThreadSession } from "./inboxView";
import type { PaletteItem, PaletteSource } from "./shared/commandPalette";
import { MOD, menuPlaces, placeLabel, placeOrder, type Arranged, type Place } from "./places";
import { PlaceIcon } from "./PlaceIcon";
import DraftComposer from "./DraftComposer";
import { DraftStore } from "./draftStore";
import PdfStudioHost from "./PdfStudio";
import { MarkdownFileHost } from "./PlanReview";
import { useStableFunctions } from "./stable";
import Today from "./Today";
import BoardPanel from "./Board";
import Settings, { openBotViewNext } from "./Settings";
import { botViewFor, SECTION_TEXT } from "./settingsLayout";
import MarketPage from "./MarketPage";
import RecipeStudio from "./StudioReview";
import { warmMarketCache } from "./marketCache";
import ModelPicker, { chatDefault, isRoutineChat, modelLabel } from "./ModelPicker";
import { ModelPickerState, pickerHost } from "./ModelPickerHost";
import ProviderIcon from "./ProviderIcon";
import { canRedeemBankedResets, isConnected, listHost, useModelCatalog, useProviders } from "./providers";
import { phoneFinishedSetup } from "./shared/guidedSetup";
import { AvatarAnimations, botActivity } from "./Avatar";
import { ThinkingAppearance } from "./ThinkingSlider";
import ChatView, { type SideAnswer } from "./ChatView";
import { WindowState, type HotMessage } from "./hotState";
import { BotsSection, ChatListColumn, ChatsPage, HomePage, type PageActions, type WorkerLinks } from "./Pages";
import { BotRow, rowBots } from "./BotRow";
import { FoldSide, SideColumn, WorkColumn, type SideColumnResize, type WorkPlace } from "./SideColumn";
import { autoCompactSide, clampSideColumnWidth, maxSideColumnWidth } from "./sideColumnWidth";
import { storageKey } from "./storage";
import LoadingGrid from "./LoadingGrid";
import { ActivityPage } from "./Work";
import { WORK_TABS, WorkBack, type WorkNav, type WorkTab } from "./WorkBar";
import RoutinesPage from "./Routines";
import TasksPage, { type TasksTarget } from "./Tasks";
import Usage from "./Usage";
import { HostBanner, HostSwitcher, HostUnreachable } from "./RemoteHosts";
import BotForm from "./BotForm";
import BotProfile from "./BotProfile";
import type { BotPageTarget } from "./access";
import type { BotDetail } from "./botPageModel";
import NewChat from "./NewChat";
import ProjectsPage, { type ProjectsTarget } from "./Projects";
import { TeamWork, TeamWiki } from "./TeamWork";
import WikiPage, { type WikiTarget } from "./Wiki";
import { AllSpaces, SidebarSpaces, SpacePage } from "./SpacePage";
import { AppShortcuts } from "./SpaceApps";
import AllPage from "./AllPage";
import { MenuPlaces } from "./MenuPlaces";
import { hasSpaces } from "./spaces";
import Welcome from "./Welcome";
import FirstBot from "./FirstBot";
import { SetupConnect, SetupNode, SetupPhone, SetupTeam, type SetupPath } from "./SetupChoice";
import { ProfileSetupInline } from "./ProfileSettings";
import RequestPanel from "./RequestPanel";
import { ProfileMigrationPrompt, useMigrationPrompt } from "./ProfileSettings";
import type { Attachment, BoardItem, Bot, Chat, MarketAgentTemplate, MentionInput, Message, MessageAgent, ModelChoice, NotificationItem, Project, State } from "./types";
import ProjectWorkspace, { AgentPicker } from "./ProjectWorkspace";
import { hasCoordinator } from "./ProjectCoordinator";
import { nextAgent } from "./shared/projectCoordinator";
import { canUseProject } from "./access";
import { mentionKey, type DraftMention } from "./MentionMenu";
import { refKey, RECORDS_ONLY_TEXT, withRailSource, type RailRef } from "./shared/composerRail";
import { teammatesForBot } from "./composerAutocomplete";
import { applyAppearance, startAppearance } from "./appearance";
import { BackdropLayer } from "./Backdrop";
import { backdropOf } from "./themes";
import QuickChat from "./QuickChat";
import DictationCapture from "./DictationCapture";
import { memberTeam, teamCan } from "./teamAccess";
import { chatMentionPeople } from "./peopleView";
import { leftEmpty, newChatToReuse } from "./emptyChat";
import { defaultThreadProject, eligibleProject, threadProjects } from "./threadProject";
import { allUnreadChats, botUnreadChats, keptUnread } from "./unread";
import { attentionStatus, countAttention, elsewhere, waitingBots } from "./shared/faceAttention";
import { attentionOf, mainOf, type DesktopAttention } from "./face/attention";
import { FaceAttention } from "./face/FaceAttention";
import TodoSheet from "./face/TodoSheet";
import { chatsPageUnreadChats } from "./chatSections";
import "glisse/styles.css";
import "./style.css";
import "./glisse.css";
import "./ui/liquid-glass/liquid-glass.css";
import "./ui.css";
import "./sidebar.css";
import { settingsState } from "./settingsHost";
import "./redo.css";
import "./desk/desktop.css";

// The remembered colors go on before anything is drawn.
startAppearance();
const api = window.botkins;
/** Where the first-run choice is kept for the window's session (src/SetupChoice.tsx). */
const SETUP_KEY = "botkins.setupPath";
const MAIN_BOT_KEY = "botkins.mainBot";
const SIDE_WIDTH_KEY = storageKey("sideColumnWidth");

function readSavedSideWidth(): number | null {
  try {
    const raw = localStorage.getItem(SIDE_WIDTH_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}
// Work is three pages with tabs between them (Routines, Projects, Tasks); Activity and Usage open from its top.
// With Spaces ("spaces-v1"), a space's page and All spaces take the Today page's place (src/SpacePage.tsx).
// All is the side menu's last place: every place as a tile (src/AllPage.tsx).
type Page = "Canvas" | "Home" | "Inbox" | "Bots" | "Today" | "Chats" | "Channels" | "Wiki" | "Market" | WorkTab | "Activity" | "Usage" | "Space" | "AllSpaces" | "All";
const WORK_PAGES: Page[] = [...WORK_TABS, "Activity", "Usage"];
type Modal = "" | "bot" | "chat" | "group" | "account" | "settings" | "model";
type ChatPlace = "Chats" | "Channels" | "Home" | "Inbox";
const personalChat = (chat: Chat) =>
  !chat.hostDispatch && !chat.archived && (!chat.main || !!(chat.count ?? chat.messages.length)) && !chat.botIds && !chat.panelId && !chat.schedules?.some((entry) => entry.routine);
// Worked out once per list of chats (the window keeps the list as the same array until a chat changes).
const chatIdSets = new WeakMap<Chat[], Set<string>>();
const chatIdsOf = (chats: Chat[]) => {
  let ids = chatIdSets.get(chats);
  if (!ids) chatIdSets.set(chats, (ids = new Set(chats.map((c) => c.id))));
  return ids;
};
const unreadCounts = new WeakMap<Chat[], number>();
const unreadCountOf = (chats: Chat[]) => {
  let n = unreadCounts.get(chats);
  if (n === undefined) unreadCounts.set(chats, (n = allUnreadChats(chats).length));
  return n;
};
const visitKey = (host: string, bot: string) => "botkins.lastChat." + JSON.stringify([host, bot]);
function App() {
  const [updates] = useState(() => new WindowState());
  const snapshot = useSyncExternalStore(updates.subscribe, updates.workspace);
  const [outboxes] = useState(() => new Map<string, PendingSends<Message & { clientMessageId: string }>>());
  function outbox(host: string) {
    let box = outboxes.get(host);
    if (!box) {
      box = new PendingSends();
      outboxes.set(host, box);
    }
    return box;
  }
  const [completionByHost] = useState(() => new Map<string, CompletionScroll>());
  const [display, setDisplay] = useState(readChatDisplay);
  const position = useRef(settleChatDisplay(display).completionPosition);
  function observeQueue(next: State) {
    const box = outboxes.get(next.remote?.unified ? "unified" : (next.remote?.using?.id ?? "local"));
    if (box) for (const id of box.chatIds()) {
      const chat = next.chats.find(chat => chat.id === id);
      box.observe(id, chat?.loaded?.from ?? 0, chat?.messages ?? [], next.queued?.[id] ?? []);
    }
  }
  function receiveSnapshot(received: State) {
    updates.whole(received, next => {
      const hostId = next.remote?.unified ? "unified" : (next.remote?.using?.id ?? "local");
      const scroll = completionByHost.get(hostId) ?? new CompletionScroll();
      completionByHost.set(hostId, scroll);
      scroll.observe(next.chats, next.runs, position.current);
      observeQueue(next);
    });
  }
  // Only one recovery request at a time. A newer delta may arrive before its base's RPC reply.
  const missed = useRef<HotMessage | null>(null);
  function receiveHot(hot: HotMessage) {
    if (updates.hot(hot, observeQueue)) return;
    if (missed.current) {
      if (hot.seq > missed.current.seq) missed.current = hot;
      return;
    }
    missed.current = hot;
    void api.snapshot().then(next => {
      const last = missed.current;
      missed.current = null;
      receiveSnapshot(next);
      if (last && next.seq !== undefined && last.seq > next.seq) receiveHot(last);
    }).catch(error => {
      missed.current = null;
      fail(error);
    });
  }
  useEffect(() => {
    const read = () => {
      const saved = readChatDisplay();
      position.current = settleChatDisplay(saved).completionPosition;
      setDisplay(saved);
    };
    window.addEventListener(chatDisplayEvent, read);
    window.addEventListener("storage", read);
    return () => {
      window.removeEventListener(chatDisplayEvent, read);
      window.removeEventListener("storage", read);
    };
  }, []);
  // Synced chat display from the host merges with local cache: host changes pushed from another
  // device update localStorage immediately, and explicit localStorage writes (e.g. smoke tests)
  // still take effect right away.
  const hostChatDisplayJson = JSON.stringify(snapshot?.settings?.chatDisplay ?? null);
  const lastHostChatDisplay = useRef<string>("null");
  useEffect(() => {
    const incoming = snapshot?.settings?.chatDisplay;
    if (!incoming || hostChatDisplayJson === lastHostChatDisplay.current) return;
    lastHostChatDisplay.current = hostChatDisplayJson;
    const saved = readChatDisplay();
    const currentSettled = settleChatDisplay(saved, snapshot?.settings?.showThinking);
    // Work in chat and the independent switches: the computer's own, or an older device's pair.
    const work = syncedWork(incoming, currentSettled.work);
    const switches = syncedSwitches(incoming, {
      work: currentSettled.work,
      showThinking: currentSettled.showThinking,
      tools: currentSettled.tools,
      updates: snapshot?.settings?.showUpdates !== false,
    });
    const merged = {
      ...saved,
      ...(work && { work }),
      ...(switches.showThinking !== undefined && { showThinking: switches.showThinking }),
      ...(switches.tools !== undefined && { tools: switches.tools }),
      steps: incoming.steps,
      stepsPicked: true,
      thinking: incoming.thinking,
      thinkingPicked: true,
      foldFinishedSteps: incoming.foldFinishedSteps,
      completionPosition: incoming.completionPosition,
      botTap: incoming.botTap,
      busyDelivery: incoming.busyDelivery,
    };
    try {
      localStorage.setItem(chatDisplayEvent, JSON.stringify(merged));
    } catch {
      /* storage unavailable */
    }
    position.current = settleChatDisplay(merged).completionPosition;
    setDisplay(merged);
  }, [hostChatDisplayJson]);

  // Auto-download any missing downloadable avatar faces (`face-<sha256>`) referenced by synced bots.
  const botFaceKey = (snapshot?.bots ?? []).filter(b => b.look?.head?.startsWith("face-")).map(b =>
    `${avatarSource(snapshot?.remote, b.hostId)}:${b.look?.head}`).sort().join(",");
  useEffect(() => {
    if (!botFaceKey || !snapshot?.bots?.length) return;
    const missing = missingDownloadedFaceIds(snapshot.bots, getFaces());
    if (!missing.length) return;
    const { bots, remote } = snapshot;
    let live = true;
    async function sync() {
      const market: string[] = [];
      await loadAvatarBatch(missing, () => live, async id => {
        const owner = bots.find(b => b.look?.head === id);
        const hostId = avatarSource(remote, owner?.hostId);
        if (hostId === null) return;
        if (!hostId || hostId === "local" || !await loadGeneratedAvatar(hostId, id)) market.push(id);
      });
      if (!live || !market.length) return;
      const rows = await window.botkins.ensureFaces?.(market);
      if (live && Array.isArray(rows)) setFaces(rows);
    }
    void sync().catch(e => console.warn("Could not load avatar faces", e));
    return () => { live = false; };
  }, [botFaceKey]);

  // The settings are one object until they change, so the rows that read them are not made again for a streamed word.
  const shownSettings = useMemo(() => snapshot && ({
    ...snapshot.settings, ...settleChatDisplay(display, snapshot.settings.showThinking)
  }), [snapshot?.settings, display]);
  const state = useMemo(() => snapshot && shownSettings && ({ ...snapshot, settings: shownSettings }), [snapshot, shownSettings]);
  const marketHostKey = state ? (state.remote?.using?.id ?? "here") : "";
  useEffect(() => {
    if (!state) return;
    const timer = window.setTimeout(() => warmMarketCache(state), 2500);
    return () => window.clearTimeout(timer);
  }, [marketHostKey]);
  const [startScreen, setStartScreen] = useState(readStartScreen);
  // Preferences can switch to or from Face while the window is open (src/startScreen.ts).
  useEffect(() => {
    const changed = () => setStartScreen(readStartScreen());
    window.addEventListener(START_SCREEN_EVENT, changed);
    return () => window.removeEventListener(START_SCREEN_EVENT, changed);
  }, []);
  // Face (src/face): the menu sheet and the profile sheet, each with what opened it for focus.
  const [faceMenu, setFaceMenu] = useState<{ trigger: HTMLElement | null } | null>(null);
  // The Face menu offers Pair a phone until this computer has a phone paired (src/face/FaceMenu.tsx).
  const [facePairable, setFacePairable] = useState(false);
  useEffect(() => {
    if (!faceMenu || state?.remote?.using) return setFacePairable(false);
    let live = true;
    api.phoneLink()
      .then((link) => live && setFacePairable(!link.managed && !link.locked && !link.devices.some((d) => (d.kind ?? "phone") === "phone")))
      .catch(() => live && setFacePairable(false));
    return () => { live = false; };
  }, [faceMenu, state?.remote?.using, state?.phones?.revision]);
  const [faceProfile, setFaceProfile] = useState<{ botId: string; from: "home" | "chat"; trigger: HTMLElement | null } | null>(null);
  const [faceReturn, setFaceReturn] = useState<{ botId: string; n: number }>();
  const [page, setPage] = useState<Page>(() => startScreen === "inbox" ? "Inbox" : "Home");
  const [studioRequest, setStudioRequest] = useState<{ chatId: string; session: string; panelId?: string }>();
  const lastStudio = useRef<{ chatId: string; session: string } | undefined>(undefined);
  const assignment = useAssignment(state, page === "Inbox" || page === "Canvas");
  const briefKey = JSON.stringify(["briefing", assignment.session]);
  const [savedSideWidth, setSavedSideWidth] = useState<number | null>(readSavedSideWidth);
  const [viewportWidth, setViewportWidth] = useState<number>(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
  const [resizingSide, setResizingSide] = useState(false);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [routeChatId, setChatId] = useState("");
  const inbox = useMemo(() => page === "Inbox" && state ? inboxBots(state) : undefined,
    [page, state?.bots, state?.chats, state?.team, state?.remote]);
  const [sheetOrigin, setSheetOrigin] = useState<{ session: string; pin: boolean; full: boolean }>();
  const cancelInboxOpen = useRef<(() => void) | null>(null);
  const sheetChat = inbox && routeChatId ? state?.chats.find(c => c.id === routeChatId) : undefined;
  const inboxChat = !!(sheetChat && inbox && state && sheetOrigin && (sheetOrigin.pin
    ? sheetOrigin.session === inboxSession(state) && inbox.all.some(b => b.id === sheetChat.botId && inboxMain(state, b)?.id === routeChatId)
    : sheetOrigin.session === inboxThreadSession(state, sheetChat)));
  // Never render, mark read or send through a stale sheet after a role, host or viewer change.
  const chatId = page === "Inbox" && !inboxChat ? "" : routeChatId;
  const sheet = inboxChat && !sheetOrigin?.full;
  const fullInbox = inboxChat && !sheet;
  useEffect(() => { if (routeChatId && !chatId) setChatId(""); }, [routeChatId, chatId]);
  // Thinking that grows shows only in its own chat (src/hotState.ts, subscribeLive): beside Threads
  // or on Main the window draws again for it only when it is the open chat's. Other pages may show
  // any turn's thinking, and hear of everyone's.
  const liveWatch = page === "Chats" || page === "Channels" || page === "Home" ? chatId : "*";
  const subscribeLive = useCallback((fn: () => void) => updates.subscribeLive(liveWatch, fn), [updates, liveWatch]);
  useSyncExternalStore(subscribeLive, () => updates.liveVersion(liveWatch));
  /** The space whose page is open (page "Space"). */
  const [spaceId, setSpaceId] = useState("");
  const [spacePanelTarget, setSpacePanelTarget] = useState<{ spaceId: string; panel: string; n: number } | null>(null);
  const pendingSpaceRef = useRef<{ space: string; panel?: string } | null>(null);
  /** The bot whose page is open, or "". */
  const [profileId, setProfileId] = useState("");
  // A profile can cover Inbox without changing page. A late creation must not open
  // over that profile, a different thread, or even a later visit to Inbox.
  const inboxVisit = useMemo(() => page === "Inbox" && !profileId && !routeChatId ? {} : null,
    [page, profileId, routeChatId]);
  const currentInboxVisit = useRef(inboxVisit);
  currentInboxVisit.current = inboxVisit;
  // Defer the main pane's route values so clicking a sidebar item updates the sidebar's selected
  // highlight in the press frame, and heavy page content follows in a low-priority commit.
  // When switching between chats, hold the previous thread rendered for up to 150 ms while the
  // target thread commits or hydrates so the viewport never flashes empty/stale for one frame.
  const pendingPage = useDeferredValue(page);
  // Expanding a sheet changes only the frame, not the chat, composer or transcript subtree.
  const expandingChat = pendingPage === "Inbox" && (page === "Home" || page === "Chats") && !!chatId;
  const deferredPage = expandingChat ? page : pendingPage;
  const pendingChatId = useDeferredValue(chatId);
  // A loading frame between two Studio threads would unmount the project canvas and its drawer.
  const deferredChatId = page === "Projects" || page === "Inbox" || expandingChat ? chatId : pendingChatId;
  const deferredSpaceId = useDeferredValue(spaceId);
  const deferredProfileId = useDeferredValue(profileId);
  const lastReadyChat = useRef<Chat | undefined>(undefined);
  const switchStartedAt = useRef<number>(0);
  const [holdExpired, setHoldExpired] = useState(false);
  const targetChatNow = state?.chats.find((c) => c.id === chatId);
  const targetChatDeferred = state?.chats.find((c) => c.id === deferredChatId);
  useEffect(() => {
    if (targetChatDeferred && targetChatDeferred.id === chatId) {
      lastReadyChat.current = targetChatDeferred;
      setHoldExpired(false);
      return;
    }
    if (!chatId) {
      lastReadyChat.current = undefined;
      setHoldExpired(false);
      return;
    }
    switchStartedAt.current = Date.now();
    setHoldExpired(false);
    const timer = window.setTimeout(() => setHoldExpired(true), SWITCH_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [chatId, targetChatDeferred?.id]);
  const switchHold = resolveSwitchHold(
    lastReadyChat.current,
    targetChatDeferred && targetChatDeferred.id === chatId ? targetChatDeferred : undefined,
    chatId,
    holdExpired ? SWITCH_HOLD_MS : Math.max(0, Date.now() - switchStartedAt.current),
    SWITCH_HOLD_MS,
  );
  const chatSwitching = !!chatId && switchHold.holding;
  const mainPending =
    (!chatSwitching && (deferredPage !== page || deferredChatId !== chatId)) ||
    deferredSpaceId !== spaceId ||
    deferredProfileId !== profileId;
  const host = state?.remote?.unified ? "unified" : (state?.remote?.using?.id ?? "local");
  const box = outbox(host);
  const pending = useSyncExternalStore(box.subscribe, () => box.rows(chatId));
  const pendingVisit = useRef<{ host: string; id: string } | null>(null);
  const [messageTarget, setMessageTarget] = useState<{ chatId: string; index: number } | null>(null);
  const [requestTarget, setRequestTarget] = useState<{ host: string; chatId: string; id: string }>();
  const [modal, setModal] = useState<Modal>("");
  // The command palette (⌘K / Ctrl+K): src/CommandPalette.tsx.
  const [palette, setPalette] = useState(false);
  // Inbox search, sidebar search and the keyboard shortcut share this palette.
  const inboxSearch = !!inboxVisit && !modal;
  useEffect(() => () => cancelInboxOpen.current?.(), [modal, palette]);
  // A project the New chat dialog opens with (a project's Chats); cleared when the dialog closes.
  const [chatProject, setChatProject] = useState<string>();
  const [creatingForStudio, setCreatingForStudio] = useState(false);
  useEffect(() => {
    if (modal !== "chat") {
      setChatProject(undefined);
      setCreatingForStudio(false);
    }
  }, [modal]);
  /** An agent template from Marketplace › Agents that Create a bot opens filled in from. */
  const [botStart, setBotStart] = useState<MarketAgentTemplate>();
  useEffect(() => {
    if (modal !== "bot") setBotStart(undefined);
  }, [modal]);
  function createBot(template: MarketAgentTemplate) {
    setBotStart(template);
    setModal("bot");
  }
  // The bot Main last showed, so that Main in the menu comes back to it. Kept for this computer.
  const lastMainBot = useRef("");
  useEffect(() => {
    try {
      lastMainBot.current = localStorage.getItem(MAIN_BOT_KEY) ?? "";
    } catch {
      /* storage unavailable */
    }
  }, []);
  // Work's Routines page has two views; the side column's list picks one.
  const [routineSection, setRoutineSection] = useState<"routines" | "workflows">("routines");
  const [settingsTab, setSettingsTab] = useState("Overview");
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [teamJoinUrl, setTeamJoinUrl] = useState("");
  const [side, setSide] = useState<Record<string, SideAnswer>>({});
  // The bot whose page opens on the setup steps of its Proactive agent (`actions.proactiveSetup`).
  const [setupId, setSetupId] = useState("");
  // A one-shot detail target for a bot's page (such as opening Self-improvement).
  const [botTarget, setBotTarget] = useState<(BotPageTarget & { n: number }) | null>(null);
  const botTargetSeq = useRef(0);
  const [settingsBot, setSettingsBot] = useState("");
  function settings(tab: string, botId = "") {
    // A bot's model, tools, apps and memory are on its own page now, not in Settings.
    const view = botViewFor(tab);
    const bot = view && (state?.bots.find((b) => b.id === botId) ?? state?.bots.find((b) => b.id === chat?.botId) ?? state?.bots[0]);
    if (view && bot) {
      openBotViewNext(view);
      botPage(bot.id);
      return;
    }
    setSettingsTab(tab);
    setSettingsRevision((revision) => revision + 1);
    setSettingsBot(botId);
    setModal("settings");
  }
  // What the last change to the side menu did, for the All page and a screen reader.
  const [arranged, setArranged] = useState("");
  const launched = useRef(false);
  useEffect(() => {
    if (launched.current || !state) return;
    launched.current = true;
    // Face needs bots this person may see; without them the window opens on Inbox as before.
    if (startScreen === "face" && page === "Home" && !chatId && !(teamCan(state, "agents") && rowBots(state).length > 0)) setPage("Inbox");
    // Only Carousel needs a Main chat. Keep incoming links ahead of the launch choice.
    if (startScreen !== "carousel") return;
    const primary = state.bots[0];
    const keeps = !state.remote?.using || state.remote.using.capabilities.includes("main-chat-v1");
    if (!state.settings.onboarded || !primary || !keeps || !teamCan(state, "chats", "create") || chatId || page !== "Home" || modal || profileId) return;
    // The bot Main last showed on this computer, else the primary one: as the phone's first tab does.
    const shown = state.bots.find((b) => b.id === lastMainBot.current && !b.hidden) ?? primary;
    void mainChat(shown.id).catch(() => {});
  }, [!!state]);
  // The model providers, shared with the pickers and Settings (src/providers.ts); asked again when they change.
  const { providers } = useProviders();
  const [error, setError] = useState("");
  /** An onboarded person chose Not now on the signed-out welcome; lasts until the app restarts. */
  const [later, setLater] = useState(false);
  /**
   * On a first launch, how the person chose to use Botkins here (src/SetupChoice.tsx); "" until they
   * choose. Kept for the window's session, so a reload stays on the step it was on.
   */
  const [setupPath, setSetupPathNow] = useState<SetupPath | "">(() => {
    try {
      const saved = sessionStorage.getItem(SETUP_KEY);
      return saved === "phone" || saved === "computer" || saved === "team" || saved === "node" ? saved : "";
    } catch {
      return "";
    }
  });
  const setSetupPath = (path: SetupPath | "") => {
    setSetupPathNow(path);
    try {
      sessionStorage.setItem(SETUP_KEY, path);
    } catch {}
  };
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  /** The run open beside Activity's list, still open after a visit to its chat. */
  const [activityRun, setActivityRun] = useState<string>();
  // A subagent or teammate worker open as a read-only thread in the chat pane ("child-work-v1"): its id and its parent chat.
  const [worker, setWorker] = useState<{ id: string; chatId: string }>();
  /** The tab Work shows when it is opened from the side menu: the one last looked at. */
  const [workTab, setWorkTab] = useState<WorkTab>("Routines");
  useEffect(() => {
    if ((WORK_TABS as Page[]).includes(page)) setWorkTab(page as WorkTab);
  }, [page]);
  /** Where Routines opens; `n` remounts the page for each visit. */
  const [routineTarget, setRoutineTarget] = useState<{ id?: string; botId?: string; create?: boolean; n: number }>({ n: 0 });
  // Where Projects opens; `n` remounts the page for each visit (src/Projects.tsx).
  const [projectTarget, setProjectTarget] = useState<ProjectsTarget>({ n: 0 });
  const [visibleProjectChat, setVisibleProjectChat] = useState<string>();
  const queueDay = useInboxDay();
  const { dismissed } = useInboxDismissals(state, queueDay);
  // Work, Tasks and Home still own every unresolved decision. Only the Inbox badge
  // follows local dismissal, without walking the live queue a second time.
  const needs = useMemo(() => state ? inboxNeeds(state, queueDay) : [], [state?.requests, state?.tasks, state?.workflowRuns, state?.team, state?.remote, state?.inboxMembers, state?.chats, queueDay]);
  const inboxWaiting = useMemo(() => visibleInboxNeeds(needs, dismissed).length, [needs, dismissed]);
  const waiting = needs.length;
  // Face: what waits on the person, bot by bot (src/shared/faceAttention.ts).
  const attention = useMemo(() => (state && startScreen === "face" ? attentionOf(state, rowBots(state)) : undefined),
    [startScreen, queueDay, state?.requests, state?.tasks, state?.workflowRuns, state?.chats, state?.runs, state?.board, state?.bots, state?.sections, state?.settings.carouselOrder, state?.team, state?.remote, state?.inboxMembers]);
  const [attentionTarget, setAttentionTarget] = useState<{ key: string; n: number }>();
  const [todoSheet, setTodoSheet] = useState(false);
  // Where Tasks opens: an optional task/epic id or project filter (src/Tasks.tsx).
  const [taskTarget, setTaskTarget] = useState<TasksTarget>({ n: 0 });
  // Where the Wiki opens: a page's path, or its home (src/Wiki.tsx).
  const [wikiTarget, setWikiTarget] = useState<WikiTarget>({ n: 0 });
  // Set while a wiki page has unsaved changes: asks before the person leaves it.
  const leaveGuard = useRef<(() => Promise<boolean>) | null>(null);
  function leave(go: () => void) {
    const ask = leaveGuard.current;
    if (!ask) return go();
    void ask().then((ok) => {
      if (!ok) return;
      leaveGuard.current = null;
      go();
    });
  }
  // The drafts live outside React's state, so a keystroke draws only its message box (src/draftStore.ts).
  const [drafts] = useState(() => new DraftStore());
  const setDrafts = drafts.set;
  // In a project chat: the agent, and its model, that the person picked for the next message ("project-chat-v1").
  const [agentPicks, setAgentPicks] = useState<Record<string, { botId?: string; model?: ModelChoice }>>({});
  // Records picked with "@" and "#" stay with their draft (src/MentionMenu.tsx).
  const [draftMentions, setDraftMentions] = useState<Record<string, DraftMention[]>>({});
  const [quotes, setQuotes] = useState<Record<string, string>>({});
  // People, bots and pull requests picked there sit on the rail too; they join the text when sent (src/shared/composerRail.ts).
  const [draftRefs, setDraftRefs] = useState<Record<string, RailRef[]>>({});
  const [sending, setSending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const closeBotForm = useRef<() => void>(null);
  function requestDialogClose() {
    if (modal === "bot" && closeBotForm.current) closeBotForm.current();
    else setModal("");
  }
  // The side menu collapsed to icons; shown at once, then kept with the preferences.
  const [collapsedNow, setCollapsedNow] = useState<boolean | undefined>(() => startScreen === "carousel" ? true : undefined);
  const collapsed = collapsedNow ?? !!state?.settings.sidebar?.collapsed;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // The chat's side pane is open beside it, and whether the person kept the side column out while it is.
  const [paneBeside, setPaneBeside] = useState(false);
  const [sideKept, setSideKept] = useState(false);
  useEffect(() => {
    if (!paneBeside) setSideKept(false);
  }, [paneBeside]);
  const compactedRef = useRef(false);
  const toggleSidebarRef = useRef(() => {});
  toggleSidebarRef.current = () => {
    if (compactedRef.current) {
      setSideKept(true);
      return;
    }
    const next = !collapsedRef.current;
    setCollapsedNow(next);
    api.setPreferences({ sidebar: { collapsed: next } } as Parameters<typeof api.setPreferences>[0]).catch((e) => {
      fail(e);
      setCollapsedNow(undefined);
    });
  };
  // The choice shows at once and gives way when the saved setting says the same. Letting go any
  // sooner would show the old setting for a moment, and a second ⌘B in that moment would undo the first.
  const savedCollapsed = state?.settings.sidebar?.collapsed;
  useEffect(() => {
    if (collapsedNow !== undefined && !!savedCollapsed === collapsedNow) setCollapsedNow(undefined);
  }, [savedCollapsed, collapsedNow]);
  const fail = (e: unknown) =>
    setError(e instanceof Error ? e.message : String(e));
  useEffect(() => {
    const off = api.subscribe(receiveSnapshot);
    const offHot = api.subscribeHot?.(receiveHot);
    api.snapshot().then(receiveSnapshot).catch(fail);
    const shortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        settings("Overview");
      }
      // ⌘B / Ctrl+B collapses or expands the side menu, unless a text editor uses it (bold in the wiki editor).
      const target = e.target as HTMLElement | null;
      // ⌘K / Ctrl+K opens the command palette from anywhere, also from a text field; again closes it.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k" && !e.defaultPrevented && !target?.isContentEditable) {
        e.preventDefault();
        setPalette((shown) => !shown);
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b" && !e.defaultPrevented && !target?.isContentEditable) {
        e.preventDefault();
        toggleSidebarRef.current();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => {
      off();
      offHot?.();
      window.removeEventListener("keydown", shortcut);
    };
  }, []);
  // Esc leaves Settings for the page underneath, as it closed the Settings window before; a sheet
  // or menu open inside Settings takes its own Esc first.
  useEffect(() => {
    if (modal !== "settings") return;
    const leave = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      setModal("");
    };
    window.addEventListener("keydown", leave);
    return () => window.removeEventListener("keydown", leave);
  }, [modal]);
  useEffect(() => {
    // Settings is a page over the whole window (below), not this dialog.
    if (modal && modal !== "settings") dialog.current?.showModal();
    else dialog.current?.close();
  }, [modal]);
  const chat = targetChatNow;
  const bot = state?.bots.find((b) => b.id === chat?.botId);
  // The open chat's own computer's models and default provider, for its composer's model (the unified
  // view shows chats of several computers; a chat's turn runs on its own). The Home composer is the
  // first bot's.
  const chatHost = listHost(state, chat?.hostId);
  const homeHost = listHost(state, (assignment.bot ?? state?.bots[0])?.hostId);
  const chatModels = useModelCatalog(chatHost).models;
  const chatProviderDefault = useProviders(chatHost).providers?.find((p) => p.default)?.id;
  const homeModels = useModelCatalog(homeHost).models;
  const homeProviderDefault = useProviders(homeHost).providers?.find((p) => p.default)?.id;
  // Main comes back to the bot it last showed.
  useEffect(() => {
    if (page !== "Home" || !chat) return;
    lastMainBot.current = chat.botId;
    try {
      localStorage.setItem(MAIN_BOT_KEY, chat.botId);
    } catch {
      /* storage unavailable */
    }
  }, [page, chat?.botId]);
  useEffect(() => {
    if (!chat || pendingVisit.current?.id !== chat.id || pendingVisit.current.host !== host) return;
    pendingVisit.current = null;
    if (personalChat(chat)) {
      try { localStorage.setItem(visitKey(host, chat.botId), chat.id); } catch { /* storage unavailable */ }
    }
  }, [chat, host]);
  // A new chat nobody wrote in is archived when the person leaves it (src/emptyChat.ts). Only a
  // chat left on the same computer counts: after a switch, the id belongs to the other one.
  const lastShown = useRef({ host, id: "" });
  // The empty chats this window took out of the archive to show again (selecting a bot with "Start
  // a new chat"). Until the computer's answer arrives, the window still knows them as archived.
  const reopenedChats = useRef(new Set<string>());
  const leaving = useRef({ state, sending });
  leaving.current = { state, sending };
  useEffect(() => {
    const before = lastShown.current;
    lastShown.current = { host, id: chatId };
    const now = leaving.current;
    if (!before.id || before.id === chatId || before.host !== host || now.sending || !now.state) return;
    const reopened = reopenedChats.current.delete(before.id);
    if (!drafts.attachments(before.id).length && leftEmpty(now.state.chats.find((c) => c.id === before.id), now.state, drafts.all()[before.id], reopened))
      void api.setChatFlags(before.id, { archived: true }).catch(() => {});
  }, [chatId, host]);
  // A reply that lands in the open chat marks it unread on the backend. It counts as read once the
  // window is visible and focused, so a reply that arrives while Botkins sits in the tray stays unread.
  useEffect(() => {
    if (!chat?.unread || keptUnread.has(chat.id)) return;
    const id = chat.id;
    const read = () => {
      if (!document.hidden && document.hasFocus()) void api.setChatFlags(id, { unread: false }).catch(() => {});
    };
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [chat?.id, chat?.unread]);
  // A chat marked unread from a message's drawer stays so until another chat is opened.
  useEffect(() => {
    const id = chat?.id;
    return () => void (id && keptUnread.delete(id));
  }, [chat?.id]);
  // The theme, light or dark, the text size and the bubble color (src/appearance.ts).
  const look = state?.settings.appearance;
  useEffect(() => {
    if (look) applyAppearance(look);
  }, [look?.theme, look?.colorTheme, look?.darkColorTheme, look?.contrast, look?.textSize, look?.font, look?.bubble, look?.backdrop]);
  // The main process is told which chat is on screen, so a phone isn't pinged for a reply here.
  const chatVisible = inboxChat || page === "Chats" || page === "Channels" || page === "Home" || (page === "Projects" && visibleProjectChat === chatId);
  const onScreen = chatVisible && chatId && !modal ? chatId : null;
  const visibleThread = useRef(onScreen);
  visibleThread.current = onScreen;
  useEffect(() => {
    void api.viewing(onScreen).catch(() => {});
  }, [onScreen]);
  function nav(p: Page) {
    leave(() => {
      cancelInboxOpen.current?.();
      setStudioRequest(undefined);
      if (p !== "Tasks") setTaskTarget(t => t.create ? { n: 0 } : t);
      setPage(p);
      setChatId("");
      setProfileId("");
      setBotTarget(null);
      setQuery("");
      setError("");
    });
  }
  /** Opens a worker as its own thread, beside Threads with its parent chat selected. */
  function openWorker(row: ChildWorkRow) {
    leave(() => {
      nav("Chats");
      setChatId(row.chatId);
      setWorker({ id: row.id, chatId: row.chatId });
      setModal("");
    });
  }
  function open(id: string, messageIndex?: number, place: ChatPlace | "Projects" = "Chats", requestId?: string) {
    leave(() => {
      let destination = place;
      if (place === "Inbox") {
        if (!inboxVisit || inboxVisit !== currentInboxVisit.current) return;
        const current = updates.workspace();
        if (!state || !current || inboxSession(state) !== inboxSession(current)) return;
        const thread = current.chats.find(c => c.id === id);
        const session = thread && inboxThreadSession(current, thread);
        const previous = state.chats.find(c => c.id === id);
        if (!session || (previous && inboxThreadSession(state, previous) !== session)) return;
        if (thread.main) setSheetOrigin({ session, pin: false, full: state.settings.inboxPinView === "full" });
        else destination = "Chats";
      }
      setWorker(undefined);
      if (destination === "Inbox") {
        cancelInboxOpen.current?.();
        setError("");
      } else nav(destination);
      pendingVisit.current = { host, id };
      setChatId(id);
      setMessageTarget(Number.isInteger(messageIndex) ? { chatId: id, index: messageIndex! } : null);
      setRequestTarget(requestId ? { host, chatId: id, id: requestId } : undefined);
      setModal("");
      if (state?.chats.find((c) => c.id === id)?.unread && teamCan(state, "agents"))
        void api.setChatFlags(id, { unread: false }).catch(fail);
    });
  }
  function openInboxThread(id: string, at?: number) {
    open(id, at, "Inbox");
  }
  function markChatsRead(ids: string[]) {
    if (!state || !teamCan(state, "agents") || ids.length === 0) return;
    void api.markChatsRead(ids).catch(fail);
  }
  function markBotRead(botId: string, exceptId?: string) {
    if (!state) return;
    markChatsRead(botUnreadChats(state.chats, botId).filter((c) => c.id !== exceptId).map((c) => c.id));
  }
  function markAllChatsRead() {
    if (!state) return;
    markChatsRead(allUnreadChats(state.chats).map((c) => c.id));
  }
  // Notification clicks open their chat.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => api.onOpenChat((id, requestId) => openAlert.current(id, requestId)), []);
  useEffect(() => api.onOpenItem?.((item) => openAlertItem.current(item)), []);
  useEffect(() => {
    if (!requestTarget) return;
    const { id, chatId: requested, host: origin } = requestTarget;
    if (origin === host && requested === onScreen && (deferredChatId !== requested || deferredPage !== page)) return;
    setRequestTarget(undefined);
    if (origin !== host || requested !== onScreen || document.querySelector("dialog[open]")) return;
    const live = state?.requests.find(item => item.chatId === requested && item.id === id);
    if (!live || (live.expiresAt && live.expiresAt <= Date.now())) return;
    const computer = state?.remote?.using ?? state?.remote?.unifiedHosts?.find(h => h.id === live.hostId);
    if (!computer || computer.state === "online")
      document.querySelector<HTMLButtonElement>(`.chat-main [data-response-id="request:${CSS.escape(id)}"]`)?.click();
  }, [requestTarget, host, onScreen, deferredChatId, deferredPage, page, state?.requests, state?.remote]);
  useEffect(() => api.onOpenSettings((tab) => settingsRef.current(tab)), []);
  // An HTML app's answer waits in its chat's message box; the person reviews and sends it.
  useEffect(() => {
    // The answer joins whatever is already typed in that chat, so nothing the person wrote is lost.
    const place = ({ chatId, text }: { chatId?: string; text: string }) => {
      if (!chatId) return;
      setDrafts((prev) => ({ ...prev, [chatId]: prev[chatId]?.trim() ? prev[chatId] + "\n\n" + text : text }));
      // Keep a responding Studio frame alive in the same conversation, including
      // the project dock and Inbox sheet. The person still decides whether to send.
      if (visibleThread.current !== chatId) openRef.current(chatId);
    };
    void api.takePrefill().then((p) => p && place(p)).catch(() => {});
    return api.onPrefill(place);
  }, []);
  function routines(target: { id?: string; botId?: string; create?: boolean } = {}) {
    leave(() => {
      nav("Routines");
      setRoutineTarget((t) => ({ ...target, n: t.n + 1 }));
    });
  }
  // A starter that suggests Proactive (Chief of Staff, Money manager) opens its setup steps once made, where the computer has them.
  const proactiveTeam = !state?.remote?.using || state.remote.using.capabilities.includes("proactive-team-v1");
  function botPage(id: string, options?: boolean | { setup?: boolean; detail?: BotDetail }) {
    const setup = typeof options === "boolean" ? options : options?.setup === true;
    const detail = typeof options === "object" ? options.detail : undefined;
    leave(() => {
      cancelInboxOpen.current?.();
      setChatId("");
      setModal("");
      setError("");
      setSetupId(setup ? id : "");
      setBotTarget(detail ? { botId: id, detail, n: ++botTargetSeq.current } : null);
      setProfileId(id);
    });
  }
  /** Opens a project's own chat in its workspace ("project-chat-v1"); `chatId` opens one of its threads there instead. */
  async function openProjectChat(projectId: string, chatId?: string) {
    const id = chatId ?? (await api.projectChat!(projectId));
    if (!chatId) receiveSnapshot(await api.snapshot());
    open(id, undefined, "Projects");
  }
  function projects(target: Omit<ProjectsTarget, "n"> = {}) {
    leave(() => {
      nav("Projects");
      setProjectTarget((t) => ({ ...target, n: t.n + 1 }));
    });
  }
  function openTask(taskId?: string, projectId?: string, filter?: TasksTarget["filter"]) {
    leave(() => {
      nav("Tasks");
      setTaskTarget((t) => ({ taskId, projectId, ...(filter && { filter, view: "board" as const }), n: t.n + 1 }));
    });
  }
  function workPage(tab: WorkTab) {
    if (tab === "Routines") routines();
    else if (tab === "Projects") projects();
    else nav("Tasks");
  }
  function wiki(path?: string) {
    leave(() => {
      nav("Wiki");
      setWikiTarget((t) => ({ path, n: t.n + 1 }));
    });
  }
  function openSpace(id: string, panelKey?: string) {
    const source = state?.spaces?.find(s => s.id === id);
    if (source?.apps && !panelKey && !source.standalone && (!source.builtin || source.builtin === "today")) return nav("AllSpaces");
    const alreadyOpen = page === "Space" && spaceId === id && !chatId && !profileId;
    leave(() => {
      nav("Space");
      setSpaceId(id);
      if (panelKey) {
        setSpacePanelTarget((prev) => ({ spaceId: id, panel: panelKey, n: (prev?.n ?? 0) + 1 }));
      } else {
        setSpacePanelTarget(null);
      }
      if (alreadyOpen && !panelKey && state?.spaces?.some((s) => s.id === id && s.changed > 0)) {
        void api["link.spaces.seen"](id).catch(fail);
      }
    });
  }
  /** Today: the Today space when the computer has Spaces, else the Today page. */
  function openToday() {
    const today = hasSpaces(state!) && (state!.spaces ?? []).find((s) => s.builtin === "today" && s.mine);
    if (today) openSpace(today.id);
    else nav("Today");
  }
  /** Opens a chat the computer just made, once the window knows it. */
  async function openNew(id: string, place: ChatPlace = "Chats") {
    const next = await api.snapshot();
    if (state && inboxSession(state) !== inboxSession(next)) return;
    if (inboxVisit && inboxVisit !== currentInboxVisit.current) return;
    receiveSnapshot(next);
    open(id, undefined, place);
  }
  /** A chat about a Feed, Ideas or Goals card. `send` sends the text; otherwise it waits in the message box. */
  async function boardChat(botId: string, text: string, send: boolean, item?: BoardItem) {
    const id = await newThread(botId);
    // A Today item goes along as a record: the chat shows a card for it and the bot reads it.
    const mention: DraftMention | undefined = item && { kind: "board", id: item.id, label: item.title };
    const isOwnerDest = state?.remote?.using?.member !== true;
    const tz = isOwnerDest ? detectClientTimeZone() : undefined;
    if (send) await api.send(id, text, { ...(mention && { mentions: [{ kind: "board", id: mention.id }] }), ...(tz && { tz }) });
    else {
      setDrafts((prev) => ({ ...prev, [id]: text }));
      if (mention) setDraftMentions((prev) => ({ ...prev, [id]: [mention] }));
    }
  }
  /** A new chat with the primary bot and a prepared message, not sent. A page comes as a "#" mention. */
  async function wikiChat(text: string, wikiPage?: { path: string; title: string }) {
    const id = await newThread(state!.bots[0].id);
    const mention: DraftMention | undefined = wikiPage && { kind: "wiki", path: wikiPage.path, label: wikiPage.title };
    setDrafts((prev) => ({ ...prev, [id]: text }));
    if (mention) setDraftMentions((prev) => ({ ...prev, [id]: [mention] }));
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composewrap textarea[role=combobox]")?.focus());
  }
  // A model picker outside Settings links to Settings › Model providers (src/providers.ts).
  /** A bot's own thread opens in its Face chat. A group or channel has its own page. */
  const facePlace = (id: string): ChatPlace => {
    const chat = state?.chats.find((c) => c.id === id);
    return chat && !chat.topicChannel && (chat.botIds?.length ?? 0) <= 1 ? "Home" : "Chats";
  };
  /** A request without a thread here, such as a node host's job, is answered in the Main of the bot that carries it. */
  const openAlert = useRef((_id: string, _requestId?: string) => {});
  openAlert.current = (id, requestId) => {
    const item = requestId && !state?.chats.some((c) => c.id === id) ? attention?.all.find((entry) => entry.requestId === requestId) : undefined;
    if (!item) return open(id, undefined, startScreen === "face" ? facePlace(id) : "Chats", requestId);
    openAttention(item);
  };
  /** Opens what a notification without a thread is about. */
  const openAlertItem = useRef((_item: NotificationItem) => {});
  openAlertItem.current = (item) => {
    if (item.kind === "todos") return setTodoSheet(true);
    const held = item.kind === "workflow" ? attention?.all.find((entry) => entry.workflow?.id === item.id) : undefined;
    if (held) openAttention(held);
    else if (item.kind === "workflow") routines();
    else openToday();
  };
  function openAttention(item: DesktopAttention) {
    const bot = state?.bots.find((b) => b.id === item.botId);
    if (!bot || !state) return;
    setAttentionTarget((t) => ({ key: item.key, n: (t?.n ?? 0) + 1 }));
    const main = mainOf(state, bot);
    if (main) open(main.id, undefined, "Home");
    else void mainChat(bot.id, "Home").catch(fail);
  }
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  useEffect(() => {
    // The detail is a tab name, or { tab, botId } to open a bot's page on that view ("Capabilities", "Memory").
    const show = (e: Event) => {
      const detail = (e as CustomEvent<string | { tab: string; botId?: string }>).detail;
      if (detail && typeof detail === "object") settingsRef.current(detail.tab || "Overview", detail.botId);
      else settingsRef.current(detail || "Overview");
    };
    window.addEventListener("botkins-open-settings", show);
    return () => window.removeEventListener("botkins-open-settings", show);
  }, []);
  // The bot page's Knowledge › Wiki row opens the Wiki.
  const wikiRef = useRef<() => void>(() => {});
  useEffect(() => {
    const show = () => wikiRef.current();
    window.addEventListener("botkins-open-wiki", show);
    return () => window.removeEventListener("botkins-open-wiki", show);
  }, []);
  useEffect(() => {
    const openJoin = (url: string) => {
      void api.takeTeamJoin().catch(() => {});
      setTeamJoinUrl(url);
      // On a first launch the link opens the Join a team step; otherwise Settings › Computers and teams.
      setSetupPath("team");
      settingsRef.current("Computers");
    };
    const off = api.onTeamJoin(openJoin);
    api.takeTeamJoin().then((url) => url && openJoin(url)).catch(() => {});
    return off;
  }, []);
  const handleSpaceDeepLinkRef = useRef<(target: { space: string; panel?: string }) => void>(() => {});
  handleSpaceDeepLinkRef.current = (target: { space: string; panel?: string }) => {
    if (!state) {
      pendingSpaceRef.current = target;
      return;
    }
    const resolved = resolveAccessibleSpace(state.spaces ?? [], target.space);
    if (!resolved) {
      setError(`Space "${target.space}" was not found or you don't have access to it.`);
      return;
    }
    setError("");
    openSpace(resolved.id, target.panel);
  };
  useEffect(() => {
    const onTarget = (target: { space: string; panel?: string }) => {
      void api.takeOpenSpace?.().catch(() => {});
      handleSpaceDeepLinkRef.current(target);
    };
    const off = api.onOpenSpace ? api.onOpenSpace(onTarget) : () => {};
    api.takeOpenSpace?.().then((target) => target && onTarget(target)).catch(() => {});
    return off;
  }, []);
  useEffect(() => {
    if (!state || !pendingSpaceRef.current) return;
    const target = pendingSpaceRef.current;
    pendingSpaceRef.current = null;
    handleSpaceDeepLinkRef.current(target);
  }, [!!state]);
  // Settings › Access links to a bot's page (src/access.ts).
  const botPageRef = useRef(botPage);
  botPageRef.current = botPage;
  useEffect(() => {
    const show = (e: Event) => {
      const detail = (e as CustomEvent<string | BotPageTarget>).detail;
      if (typeof detail === "string") botPageRef.current(detail);
      else if (detail && typeof detail.botId === "string") botPageRef.current(detail.botId, { detail: detail.detail });
    };
    window.addEventListener("botkins-open-bot", show);
    return () => window.removeEventListener("botkins-open-bot", show);
  }, []);
  async function newChat(id: string, projectId?: string) {
    const key = projectId ? await api.startProjectChat([id], projectId) : await api.createChat(id);
    await openNew(key);
    return key;
  }
  function newThread(id: string) {
    return newChat(id, state && defaultThreadProject(state, id)?.id);
  }
  // Every bot has a Main chat on a computer that keeps them; the Proactive setting doesn't decide that.
  const keepsMain = !state?.remote?.using || state.remote.using.capabilities.includes("main-chat-v1");
  // A bot's Main chat shows on Main: it is what picking the bot there opens.
  async function mainChat(id: string, place: ChatPlace = "Home") {
    if (!keepsMain) return newChat(id);
    const key = await api.mainChat(id);
    await openNew(key, place);
    return key;
  }
  function showInboxMain(b: Bot) {
    if (!state || !inbox?.all.includes(b)) return;
    cancelInboxOpen.current?.();
    setError("");
    const session = inboxSession(state);
    const full = state.settings.inboxPinView === "full";
    function show(id: string) {
      setSheetOrigin({ session, pin: true, full });
      setWorker(undefined);
      setMessageTarget(null);
      setChatId(id);
    }
    const held = inboxMain(state, b);
    if (held) return show(held.id);
    // A remote call can finish before the chat list catches up. Watch the window's existing
    // snapshot stream, including while the call is in flight. Never open a recent chat instead.
    return new Promise<void>((resolve, reject) => {
      let id: string | undefined;
      const cancel = () => finish();
      cancelInboxOpen.current = cancel;
      const off = updates.subscribe(check);
      const timer = window.setTimeout(() => finish(new Error("Main chat hasn’t synced yet. Check the connection and try again.")), 10000);
      function finish(error?: unknown) {
        if (cancelInboxOpen.current !== cancel) return;
        cancelInboxOpen.current = null;
        off();
        window.clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      function check() {
        const next = updates.workspace();
        if (!next || inboxSession(next) !== session) return cancel();
        const bot = inboxBots(next).all.find(bot => bot.id === b.id && bot.hostId === b.hostId);
        if (!bot) return cancel();
        if (!id || !next.chats.some(c => c.id === id)) return;
        if (inboxMain(next, bot)?.id !== id) return finish(new Error("Main chat isn’t available. Try again."));
        finish();
        show(id);
      }
      async function request() {
        const key = await api.mainChat(b.id);
        if (cancelInboxOpen.current !== cancel) return;
        if (!key) return finish(new Error("Main chat isn’t available. Try again."));
        id = key;
        check(); // A push may have beaten the RPC response.
        if (cancelInboxOpen.current !== cancel) return;
        const fresh = await api.snapshot();
        if (cancelInboxOpen.current !== cancel) return;
        if (inboxSession(fresh) !== session) return cancel();
        receiveSnapshot(fresh);
      }
      check();
      if (cancelInboxOpen.current === cancel) void request().catch(finish);
    });
  }
  function botChat(b: Bot, place: ChatPlace = "Home") {
    leave(() => {
      cancelInboxOpen.current?.();
      // On Face a thread stays unread until it has been shown (src/face/FaceAttention.tsx).
      const clear: typeof markBotRead = (...ids) => { if (startScreen !== "face") markBotRead(...ids); };
      // Settings › Chat › When you select a bot: "Main chat", when this computer keeps one.
      if (keepsMain && (state?.settings.botTap ?? "main") === "main" && state && teamCan(state, "chats", "create")) {
        clear(b.id);
        void mainChat(b.id, place).catch(fail);
        return;
      }
      const chats = state?.chats.filter((c) => c.botId === b.id && personalChat(c)) ?? [];
      // Settings › Chat › When you select a bot: "Start a new chat". A new chat nobody wrote in yet
      // is that new chat, so selecting the bot twice makes one, not two; so is one that was archived
      // when it was left. It is taken out of the archive first, also when it is not shown as
      // archived yet: the archiving of a chat just left may still be on its way.
      if (state?.settings.botTap === "new" && teamCan(state, "chats", "create")) {
        clear(b.id);
        const project = defaultThreadProject(state, b.id);
        const blank = newChatToReuse(state.chats, b.id, state, memberTeam(state)?.me.memberId, project);
        if (blank) {
          if (blank.archived) reopenedChats.current.add(blank.id);
          void api.setChatFlags(blank.id, { archived: false }).then(() => open(blank.id)).catch(fail);
        }
        else void newChat(b.id, project?.id).catch(fail);
        return;
      }
      let visited: string | null = null;
      try { visited = localStorage.getItem(visitKey(host, b.id)); } catch { /* storage unavailable */ }
      const eligible = new Set(chats.map((c) => c.id));
      // Before the first visit on this desktop, prefer the last conversation the person worked in.
      const lastTurn = state?.runs.find((run) => eligible.has(run.chatId) && run.scheduleId == null && run.trigger !== "scheduled");
      const recent = chats.sort((a, b) => b.time - a.time);
      const c = recent.find((c) => c.id === visited) ?? recent.find((c) => c.id === lastTurn?.chatId)
        ?? recent.find((c) => c.messages.some((message) => message.role === "user" && !message.runId))
        ?? recent[0];
      if (c) {
        clear(b.id, c.id);
        open(c.id, undefined, c.main ? place : "Chats");
      } else {
        clear(b.id);
        if (state && teamCan(state, "chats", "create")) void newThread(b.id).catch(fail);
        else nav("Chats");
      }
    });
  }
  // The same send path as a thread, including attachments, mentions, model
  // controls, interrupted sends and error recovery. Resolve the destination first.
  async function startRequest(key: string) {
    if (key === "home") return mainChat(state!.bots[0].id);
    const { bot, project, session } = assignment;
    const latest = updates.workspace();
    if (!latest || !bot || inboxSession(latest) !== session || !inboxBots(latest).createWith.some(b => b.id === bot.id)) {
      throw new Error("Choose a bot on the current computer.");
    }
    const currentBot = latest.bots.find(b => b.id === bot.id);
    if (project && (!currentBot || !threadProjects(latest).some(p => p.id === project.id && eligibleProject(latest, currentBot, p)))) {
      throw new Error("Choose an available project for this bot.");
    }
    const id = project ? await api.startProjectChat([bot.id], project.id)
      : await api.createChat(bot.id);
    const next = await api.snapshot();
    if (session !== inboxSession(next) || !next.chats.some(c => c.id === id && c.botId === bot.id && (!project || c.projectId === project.id))) {
      throw new Error("The thread is unavailable. Your message hasn't been sent.");
    }
    receiveSnapshot(next);
    open(id);
    return id;
  }
  async function send(key: string, options?: { attachments?: Attachment[]; quote?: string; mentions?: MentionInput[]; promptTags?: string[]; delivery?: "steer" | "queue" | "interrupt" }, onDispatch?: () => void) {
    const fresh = key === "home" || key === briefKey;
    const fileCount = options?.attachments?.length ?? 0;
    const rawPrompt = withRailSource(drafts.get(key), draftRefs[key], options?.promptTags);
    if (fileCount && /^\/(?:config|settings|theme|login|agents?|resume|new|clear|btw|ask|copy|compact)(?:\s|$)/i.test(rawPrompt)) {
      throw new Error("Send attachments separately from this command.");
    }
    const prompt = rawPrompt || (fileCount === 1 ? "See the attached file." : fileCount > 1 ? "See the attached files." : draftMentions[key]?.length ? RECORDS_ONLY_TEXT : "");
    if (!prompt || prompt === "/" || sending) return;
    setSending(true);
    try {
      const parts = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(prompt);
      const command = parts?.[1].toLowerCase(),
        args = parts?.[2]?.trim() || "";
      const clear = () => {
        setDrafts((prev) => ({ ...prev, [key]: "" }));
      };
      if (
        command === "config" ||
        command === "settings" ||
        command === "theme"
      ) {
        settings(command === "theme" ? "Appearance" : "Overview");
        clear();
        return;
      }
      if (command === "login") {
        settings("Account");
        clear();
        return;
      }
      if (command === "agent" || command === "agents") {
        setModal("chat");
        clear();
        return;
      }
      if (command === "resume") {
        nav("Chats");
        clear();
        return;
      }
      if (command === "new" || command === "clear") {
        // In a Main chat both clear its context in place; the Main chat stays the same chat.
        if (chat?.main) await api.changeMainFork(chat.id, "reset", undefined, chat.activeFork);
        else await newThread(bot?.id || state!.bots[0].id);
        clear();
        return;
      }
      const id = fresh ? await startRequest(key) : key;
      if ((command === "model" || command === "models") && !args) {
        setModal("model");
        clear();
        return;
      }
      if (command === "btw" || command === "ask") {
        if (!args)
          throw new Error("Enter a side question after /" + command + ".");
        if (side[id] && !side[id].answer && !side[id].error)
          throw new Error("Your previous side question is still running.");
        clear();
        setSide((p) => ({ ...p, [id]: { question: args } }));
        const finish = (result: { answer?: string; error?: string }) =>
          setSide((p) =>
            p[id]?.question === args
              ? { ...p, [id]: { question: args, ...result } }
              : p,
          );
        void api
          .sideQuestion(id, args)
          .then((answer) => finish({ answer }))
          .catch((e) => finish({ error: e.message }));
        return;
      }
      if (command === "copy") {
        // Another computer's chat: the reply is the one this window shows, copied to this computer's clipboard.
        const here = state?.chats.find((c) => c.id === id);
        const shown = state?.remote?.using || (here?.hostId ?? "local") !== "local" ? [...(here?.messages ?? [])].reverse().find((m) => m.role === "assistant" && !m.interim && m.text)?.text : undefined;
        if (shown) await api.copyText(shown);
        else await api.copyReply(id);
        clear();
        return;
      }
      if (command === "compact") {
        clear();
        onDispatch?.();
        const busyNow = id in (state?.streams ?? {});
        const agent = !fresh && chat?.projectChat ? messageAgent(chat) : undefined;
        const useSend = Boolean(args.trim() || agent);
        void triggerCompaction(
          id,
          () => (useSend ? api.send(id, prompt, { ...(agent && { agent }) }) : api.compact(id)),
          { busy: busyNow, priorHost: state?.compactions?.[id] },
        );
        return;
      }
      const clientMessageId = crypto.randomUUID();
      const message = { role: "user" as const, clientMessageId, text: prompt, time: Date.now(),
        quote: options?.quote, attachments: options?.attachments, mentions: draftMentions[key], promptTags: options?.promptTags,
        ...(!fresh && chat?.projectChat && { agent: messageAgent(chat) }) };
      const remote = state?.remote?.using;
      const legacy = remote && !remote.capabilities.includes("client-message-id-v1") ? {
        from: fresh ? 0 : chat?.count ?? chat?.messages.length ?? 0,
        queued: new Set((state?.queued?.[id] ?? []).map(q => q.id)),
      } : undefined;
      const savedDraft = drafts.all()[key];
      const savedMentions = draftMentions[key];
      const savedRefs = draftRefs[key];
      clear();
      onDispatch?.();
      try {
        const agent = !fresh && chat?.projectChat ? messageAgent(chat) : undefined;
        const isOwnerDest = state?.remote?.using?.member !== true && !(chat as { createdBy?: string } | undefined)?.createdBy;
        const tz = isOwnerDest ? detectClientTimeZone() : undefined;
        await box.send(id, message, () => api.send(id, prompt, legacy ? { ...options, ...(agent && { agent }), ...(tz && { tz }) } : { ...options, clientMessageId, ...(agent && { agent }), ...(tz && { tz }) }), legacy);
      } catch (error) {
        setDrafts(prev => ({ ...prev, [key]: [savedDraft, prev[key]].filter(Boolean).join("\n") }));
        if (savedMentions?.length) setDraftMentions(prev => ({
          ...prev, [key]: [...savedMentions, ...(prev[key] ?? []).filter(m => !savedMentions.some(old => mentionKey(old) === mentionKey(m)))],
        }));
        if (savedRefs?.length) setDraftRefs(prev => ({
          ...prev, [key]: [...savedRefs, ...(prev[key] ?? []).filter(r => !savedRefs.some(old => refKey(old) === refKey(r)))],
        }));
        throw error;
      }
      // A model picked in a project chat is for that one message: the next goes to the agent's default (the phone does the same).
      if (chat?.projectChat && !fresh && agentPicks[chat.id]?.model) setAgentPicks((prev) => ({ ...prev, [chat.id]: { ...prev[chat.id], model: undefined } }));
      // Dispatch can succeed before the host has published the new row.
      void api.snapshot().then(receiveSnapshot).catch(fail);
      return true;
    } catch (e) {
      if (fileCount > 0) throw e;
      fail(e);
    } finally {
      setSending(false);
    }
  }
  async function pickModel(key: string) {
    if (key === "home" || key === briefKey) {
      const id = await startRequest(key);
      if (drafts.attachments(key).length) {
        drafts.setAttachments(id, drafts.attachments(key));
        drafts.setAttachments(key, []);
      }
      setDrafts((prev) => ({ ...prev, [id]: prev[key] || "", [key]: "" }));
      setDraftMentions((prev) => ({ ...prev, [id]: prev[key] ?? [], [key]: [] }));
      setDraftRefs((prev) => ({ ...prev, [id]: prev[key] ?? [], [key]: [] }));
    }
    setModal("model");
  }
  function prefill(text: string, append = false) {
    setDrafts((p) => ({ ...p, [chatId]: append && p[chatId]?.trim() ? p[chatId] + "\n\n" + text : text }));
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLTextAreaElement>(
          ".composewrap textarea[role=combobox]",
        )
        ?.focus(),
    );
  }
  /** The bots that may answer in a project's chat: those with access to the project. */
  function projectAgents(project: Project | undefined) {
    return project ? state!.bots.filter((b) => !b.hidden && canUseProject(state!, b, project)) : [];
  }
  /** Who a project chat's next message goes to: the person's pick, else the project's coordinator, else the last agent there, else its first bot. */
  function agentOf(c: Chat) {
    const project = state!.projects?.find((p) => p.id === c.projectId);
    return nextAgent(c, projectAgents(project), agentPicks[c.id]?.botId, hasCoordinator(state!) ? project?.coordinator?.botId : undefined);
  }
  function messageAgent(c: Chat): MessageAgent | undefined {
    const bot = agentOf(c);
    if (!bot) return undefined;
    const model = agentPicks[c.id]?.model;
    return { botId: bot.id, ...(model && { model }) };
  }
  function coordinatorDefault(c: Chat, agent?: Bot) {
    const setting = hasCoordinator(state!) ? state!.projects?.find((p) => p.id === c.projectId)?.coordinator : undefined;
    if (!setting || !agent || setting.botId !== agent.id) return;
    const base = setting.model ?? (setting.thinking ? agent.model ?? pickerHost(state, c.hostId).settings?.model : undefined);
    return base && { ...base, ...(setting.thinking && { reasoningEffort: setting.thinking }) };
  }
  function composer(key: string, placeholder: string) {
    const briefing = key === briefKey;
    const fresh = briefing || key === "home";
    // A remote creation can return its ID before the chat list arrives. A held
    // transcript must never use the incoming chat's bot, model or send target.
    if (!fresh && chat?.id !== key) return null;
    const target = briefing ? assignment.bot : fresh ? state?.bots[0] : bot;
    if (!target) return null;
    if (!fresh && chat?.hostDispatch) {
      return state?.streams[key] !== undefined
        ? <button className="secondary" onClick={() => void api.stop(key).catch(fail)}>Stop request</button>
        : null;
    }
    const composerModels = fresh ? homeModels : chatModels;
    const composerDefault = fresh ? homeProviderDefault : chatProviderDefault;
    const chatPeople = !fresh && chat ? chatMentionPeople(state!, chat) : [];
    const canTyping =
      !fresh &&
      chatPeople.length > 0 &&
      (!state?.remote?.using || state.remote.using.capabilities.includes("chat-typing-v1"));
    const projectChat = !fresh && chat?.projectChat ? chat : undefined;
    const agent = projectChat ? agentOf(projectChat) : undefined;
    // The coordinator answers on its own model and thinking when the person picks none (desktop/coordinator.mjs).
    const picker = pickerHost(state, fresh ? target.hostId : chat?.hostId);
    const hostDefaults = picker.settings;
    const canPick = picker.online && (fresh || key === chat?.id) && (projectChat ? picker.access.chat : picker.access.manage &&
      (fresh || !picker.access.member || (!!picker.access.memberId && picker.access.memberId === chat?.createdBy)));
    const choice = projectChat ? agentPicks[projectChat.id]?.model ?? coordinatorDefault(projectChat, agent) ?? agent?.model ?? hostDefaults?.model
      : (!fresh ? chat?.model : undefined) ?? (!fresh && isRoutineChat(chat) ? hostDefaults?.routineModel : undefined) ?? target.model ?? hostDefaults?.model;
    const topicChannel = !fresh && !!chat?.topicChannel;
    const isGroupChat = topicChannel || (!projectChat && !fresh && (chat?.botIds?.length ?? 0) > 1);
    const chatMembers = isGroupChat
      ? chat!.botIds!.map((id) => state!.bots.find((b) => b.id === id)!).filter(Boolean)
      : undefined;
    const chatTeammates = !isGroupChat && !projectChat ? teammatesForBot(state!.bots, target.id, state!.settings.teamwork) : undefined;
    return (
      <DraftComposer
        key={key}
        drafts={drafts}
        draftKey={key}
        selection={state!.remote?.selection}
        botId={(agent ?? target).id}
        chatId={fresh ? undefined : key}
        listPulls={!fresh && !!chat?.projectId && !memberHost && (!state?.remote?.using || state.remote.using.capabilities.includes("prs-v1"))}
        sourceKey={JSON.stringify([state!.mcpServers, state!.skills, target.skillsOff, target.mcpOff, state!.plugins?.map((p) => [p.id, p.enabled, p.bots])])}
        placeholder={placeholder}
        model={choice ? modelLabel(choice, composerModels, composerDefault) : "Default"}
        modelProvider={choice?.provider ?? composerDefault}
        pickModel={canPick && teamCan(state!, "agents", "manage") && (!memberHost || chat?.createdBy === member?.me.memberId) ? () => void pickModel(key).catch(fail) : undefined}
        busy={state?.streams[key] !== undefined}
        busyDelivery={!teamCan(state!, "chats", "control") && state!.settings.busyDelivery === "interrupt" ? "queue" : state!.settings.busyDelivery ?? "steer"}
        sending={sending}
        above={!fresh || page === "Canvas"}
        change={(value) => {
          if (briefing && value) assignment.remember();
          setDrafts((prev) => ({ ...prev, [key]: value }));
        }}
        mentions={draftMentions[key]}
        setMentions={(list) => setDraftMentions((prev) => ({ ...prev, [key]: list }))}
        refs={draftRefs[key]}
        setRefs={(list) => setDraftRefs((prev) => ({ ...prev, [key]: list }))}
        send={(options, onDispatch) => send(key, options, onDispatch)}
        stop={teamCan(state!, "chats", "control") ? () => void api.stop(key).catch(fail) : undefined}
        canUpload={teamCan(state!, "chats", "upload")}
        canVoice={teamCan(state!, "chats", "voice")}
        botName={topicChannel ? chat!.title : isGroupChat ? "The group" : (agent ?? target).name}
        botLook={(agent ?? target).look}
        botVoice={(agent ?? target).voice}
        asking={!fresh && state!.requests.some((request) => request.chatId === key && !request.detached)}
        noVoice={!!projectChat}
        agent={briefing ? <AssignmentControls value={assignment} fixedProject={page === "Canvas"} /> : projectChat ? (
          <AgentPicker
            bots={projectAgents(state!.projects?.find((p) => p.id === projectChat.projectId))}
            value={agent}
            coordinatorId={state!.projects?.find((p) => p.id === projectChat.projectId)?.coordinator?.botId}
            pick={(botId) => setAgentPicks((prev) => ({ ...prev, [projectChat.id]: { ...prev[projectChat.id], botId, model: undefined } }))}
          />
        ) : undefined}
        startChat={fresh ? () => startRequest(key) : undefined}
        members={chatMembers}
        topicChannel={topicChannel}
        teammates={chatTeammates?.length ? chatTeammates : undefined}
        people={chatPeople.length ? chatPeople : undefined}
        onTyping={canTyping ? (active) => void api["link.chat.typing"](key, active).catch(() => {}) : undefined}
      />
    );
  }
  // The welcome shows on first launch and whenever no model provider that is on is connected. A workspace
  // with chats predates it. A computer set up as a node host has finished setup without bots or a model
  // provider, so it opens straight into the window. While the list loads, or every provider is still
  // starting, nothing is known yet, so an onboarded person isn't shown the welcome in the meantime.
  const isNodeHost = !!state?.nodeHost?.enabled && !state?.remote?.using;
  const enabledProviders = providers?.filter((p) => p.enabled) ?? [];
  const connectedProviders = enabledProviders.filter(isConnected);
  // Setup finished on a paired phone counts here too: a bot made there and a provider that lists a
  // chat model on this computer, not just a connected flag. It ends the first run once, in place.
  const ownModels = useModelCatalog();
  const phoneFinished = !!state && phoneFinishedSetup({ onboarded: !!state.settings.onboarded, remote: !!state.remote?.using, bots: state.bots.length, providers, models: ownModels.loading ? undefined : ownModels.models });
  const onboarded = !!state && (!!state.settings.onboarded || isNodeHost || phoneFinished || state.chats.some(c => !c.main || c.messages.length > 0));
  const settled = !!providers && !(enabledProviders.length > 0 && enabledProviders.every((p) => p.starting));
  // A first launch opens on the choice of where the bots run (src/SetupChoice.tsx), unless the window
  // already uses another computer or a team: their bots are already there.
  const firstRun = !!state && !onboarded && !state.remote?.using && !memberTeam(state);
  const welcome = !!state && (firstRun || (onboarded && !isNodeHost && settled && !connectedProviders.length && !later));
  // The computer in use has sent nothing yet (it can't be reached, a different computer answered, or
  // it no longer knows this one): the window says so in place of its pages, and offers the way back.
  const using = state?.remote?.using;
  const hostDown = !!state && !!using && using.state !== "online" && !state.bots.length && !state.chats.length;
  useEffect(() => {
    if (welcome) setModal("");
  }, [welcome]);
  // The phone already opened the first chat there; here the window just opens on the bot, once.
  const phoneDone = useRef(false);
  useEffect(() => {
    if (!phoneFinished || phoneDone.current) return;
    phoneDone.current = true;
    void api.setPreferences({ onboarded: true }).then(() => mainChat(state!.bots[0].id), () => (phoneDone.current = false)).catch(() => {});
  }, [phoneFinished]);
  // With Spaces, Today is a space; without them (another computer, an older Botkins) there are no space pages.
  const spaces = !!state && hasSpaces(state);
  const appSource = spacePanelTarget?.spaceId === spaceId && state?.spaces?.find(s => s.apps?.some(app => app.id === spacePanelTarget.panel));
  const openedSpace = page === "Space" ? appSource || state?.spaces?.find((s) => s.id === spaceId) : undefined;
  const hadSpace = useRef("");
  useEffect(() => {
    if (!state) return;
    if (!spaces && (page === "Space" || page === "AllSpaces")) return nav("Home");
    if (spaces && page === "Today") return openToday();
    if (openedSpace) hadSpace.current = openedSpace.id;
    // The open space went away (deleted, or no longer shared): go to the first pinned one.
    else if (page === "Space" && hadSpace.current === spaceId) {
      hadSpace.current = "";
      const first = state.spaces?.find((s) => s.pinned && s.id !== spaceId);
      if (first) openSpace(first.id);
      else nav("Home");
    }
  }, [spaces, page, spaceId, !!openedSpace]);
  const migrationPrompt = useMigrationPrompt(state?.profile);
  // Goals > Following up: send changes queued on this device to their own host once it is back.
  useFollowingSync(state);
  // The actions the pages call, each one function for the life of the window (it calls the newest
  // code), so the rows that hold them are not drawn again on every change (src/stable.ts).
  const actions = useStableFunctions<PageActions>({
    open: (id) => open(id),
    botChat: (b) => botChat(b),
    markBotRead: (id) => markBotRead(id),
    markAllRead: () => {
      if (!state) return;
      markChatsRead(chatsPageUnreadChats(state.chats).map((c) => c.id));
    },
    mainChat: id => void mainChat(id).catch(fail),
    addBot: () => setModal("bot"),
    newChat: () => setModal("chat"),
    newChatIn: (projectId) => {
      setChatProject(projectId);
      setModal("chat");
    },
    showChats: () => nav("Chats"),
    newChatWith: (id) => void newThread(id).catch(fail),
    botPage: (id) => botPage(id),
    proactiveSetup: (id) => botPage(id, true),
    capabilities: (id) => settings("Capabilities", id),
    fail: (e) => fail(e),
  });
  const workerOpen = useStableFunctions({ openWorker: (row: ChildWorkRow) => openWorker(row) }).openWorker;
  const workerLinks = useRef<{ page: WorkerLinks; column?: WorkerLinks }>({ page: { open: workerOpen } });
  // A person in their first run was offered a profile on that very screen. The prompt for an
  // installation that already has bots would otherwise take the window the moment the first bot is
  // made, before its chat: it waits for another launch, and nothing about the profile is decided here.
  const firstRunHere = useRef(false);
  if (firstRun) firstRunHere.current = true;
  if (!state) return <main>{error ? error : <LoadingGrid launch delay={0} label="Opening Botkins" caption="Opening Botkins…" />}</main>;
  if (migrationPrompt.open && !firstRunHere.current) return <ProfileMigrationPrompt state={state} onDismiss={migrationPrompt.dismiss} />;
  // The first run is three steps on one screen (src/FirstRun.tsx): a model provider, the first bot,
  // then its chat. The other ways to use Botkins here are links at its foot, open until the
  // workspace has a bot.
  const noBots = !state.bots.length && !isNodeHost && !state.remote?.using && !memberTeam(state);
  const setting = firstRun || noBots;
  if (setting && setupPath === "phone") return <SetupPhone back={() => setSetupPath("")} state={state} />;
  if (setting && setupPath === "computer") return <SetupConnect back={() => setSetupPath("")} />;
  if (setting && setupPath === "team") return <SetupTeam back={() => setSetupPath("")} initialJoin={teamJoinUrl || undefined} />;
  if (setting && setupPath === "node")
    return (
      <SetupNode
        back={() => setSetupPath("")}
        state={state}
        finish={async () => {
          receiveSnapshot(await api.snapshot());
          setSetupPath("");
        }}
      />
    );
  if (welcome)
    return (
      <Welcome
        onboarded={onboarded}
        finish={() => api.setPreferences({ onboarded: true })}
        later={onboarded ? () => setLater(true) : undefined}
        other={firstRun ? setSetupPath : undefined}
        extra={firstRun ? <ProfileSetupInline state={state} /> : undefined}
      />
    );
  // A workspace of this computer's with no bots opens on the first-run step: the person's existing
  // agents, or Create a bot. Never while another computer is in use, and never on an empty node host.
  if (noBots)
    return (
      <FirstBot
        other={setSetupPath}
        remote={state.remote}
        saved={state.templates}
        learningRevision={(settingsState(state) ?? state).settings.learningRevision}
        created={async (id, after) => {
          const next = await api.snapshot();
          receiveSnapshot(next);
          if (id && after?.setUp && proactiveTeam) return botPage(id, true);
          // Face: setup ends by revealing Home, the new bot on the full stage; a tap opens its Main
          // (Face spec, Person → primary bot).
          if (startScreen === "face") return nav("Home");
          // The third step: the new bot's chat, or the first of the agents brought in.
          const first = id ?? next.bots[0]?.id;
          if (first) await mainChat(first);
        }}
      />
    );
  const stream = state.streams[chatId];
  const chatIds = chatIdsOf(state.chats);
  // Face lists these with the bot that carries them; the bar is for the ones it doesn't.
  const hostRequests = state.requests.filter((r) => (r.nodeJob || !chatIds.has(r.chatId)) && !attention?.all.some((item) => item.requestId === r.id));
  const profileBot = state.bots.find((b) => b.id === profileId);
  const deferredChat = chatSwitching ? switchHold.shown : (targetChatDeferred ?? targetChatNow);
  const deferredBot = deferredChat ? state.bots.find((b) => b.id === deferredChat.botId) : undefined;
  const messagePlaceholder = deferredChat?.topicChannel
    ? "Message " + deferredChat.title + "…"
    : (deferredChat?.botIds?.length ?? 0) > 1 ? "Message the group… Type @ to ask one bot" : "Message " + deferredBot?.name + "…";
  // A chat opened from a project shows in the project's workspace: its threads, the chat, its context ("project-chat-v1").
  const workspaceProject = deferredPage === "Projects" && deferredChat?.projectId ? state.projects?.find((p) => p.id === deferredChat.projectId) : undefined;
  const deferredProfileBot = state.bots.find((b) => b.id === deferredProfileId);
  const showingInbox = deferredPage === "Inbox" && !deferredProfileBot;
  const deferredOpenedSpace = deferredPage === "Space" ? state.spaces?.find((s) => s.id === deferredSpaceId) : undefined;
  // The side menu's Models line: how many providers are connected, or what to do.
  const modelsState = !providers
    ? "Checking…"
    : connectedProviders.length
      ? connectedProviders.length === 1
        ? connectedProviders[0].name
        : connectedProviders.length + " connected"
      : enabledProviders.some((p) => p.starting)
        ? "Starting…"
        : "Sign in";
  const teamRequests = !state.remote?.using && state.team && "requests" in state.team ? state.team.requests.length : 0;
  const providerCliUpdates = !state.remote?.using ? (state.providers?.cliUpdates?.filter((u) => u.updateAvailable).length ?? 0) : 0;
  const settingsBadge = teamRequests + providerCliUpdates;
  const member = memberTeam(state);
  const memberHost = !!member || state.remote?.using?.member === true;
  const canViewAgents = teamCan(state, "agents");
  const canCreateBot = teamCan(state, "agents", "create");
  const canChat = teamCan(state, "agents", "chat");
  const canStart = teamCan(state, "chats", "create");
  // Face (src/face): Home is a portrait of the team, and a bot's chat wears its color under a
  // floating header. Other places keep the side menu; Face's own menu reaches the main ones.
  const faceMode = startScreen === "face" && canViewAgents && rowBots(state).length > 0 && !hostDown;
  const faceChatOpen = faceMode && deferredPage === "Home" && !!deferredChat && !!deferredBot && !deferredChat.topicChannel
    && (deferredChat.botIds?.length ?? 0) <= 1 && !sheet && !workspaceProject && !deferredProfileBot;
  const faceHomeOpen = faceMode && deferredPage === "Home" && !deferredChat && !deferredProfileBot && !mainPending;
  // A place inside Face wears the one page frame (src/face/FacePage.tsx), with the window to itself.
  const facePageOpen = faceMode && (deferredPage === "Bots" || deferredPage === "Channels") && !deferredChat && !deferredProfileBot && !mainPending;
  const faceDark = () => document.documentElement.dataset.mode === "dark";
  const faceColorsOf = (b: Bot) => faceColors(lookOf(b), colorOf(b));
  const faceEntry = (b: Bot, now: number): FaceEntry => {
    const activity = botActivity(state, b.id) as FaceActivity;
    const last = state.chats.reduce((t, c) => (c.botId === b.id && c.time > t ? c.time : t), 0) || undefined;
    const { status, pose } = attentionStatus(activity, countAttention(attention?.attentionFor(b.id) ?? []), last, now);
    return { bot: b, colors: faceColorsOf(b), status, pose: pose as AvatarState };
  };
  // A band always opens Main, whatever "When you select a bot" says and whichever thread is waiting: Main
  // lists what waits elsewhere. Opening it reads nothing but Main itself.
  const faceMain = (b: Bot) => leave(() => {
    cancelInboxOpen.current?.();
    const held = mainOf(state, b);
    if (held) open(held.id, undefined, "Home");
    else if (keepsMain && canStart) void mainChat(b.id, "Home").catch(fail);
    else botChat(b, "Home");
  });
  const faceWaiting = (b: Bot, mainId?: string) => {
    const items = elsewhere(attention?.attentionFor(b.id) ?? [], mainId);
    const others = mainId ? waitingBots((id) => attention?.attentionFor(id) ?? [], rowBots(state), b.id).map(({ botId, count }) => ({ bot: state.bots.find((x) => x.id === botId)!, count })) : [];
    if (!items.length && !others.length) return undefined;
    const go = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { setFaceProfile(null); run(...args); };
    return <FaceAttention key={b.id} state={state} bot={b} colors={faceColorsOf(b)} items={items} others={others} openBot={faceMain} fail={fail}
      openThread={go((id, at, requestId) => open(id, at, facePlace(id), requestId))} openTask={go((id) => openTask(id))}
      openFlow={teamCan(state, "workflows") ? go(() => routines()) : undefined} target={mainId ? attentionTarget : undefined} />;
  };
  // A band opens its bot's Main chat; the face flies to the header while the chat mounts beneath.
  const faceOpen = (b: Bot, band: HTMLElement, face: HTMLElement) => {
    const colors = faceColorsOf(b);
    const roster = band.closest<HTMLElement>("[data-face-roster]");
    if (roster) flyIntoChat({ roster, band, face, fill: colors.fill, wash: faceDark() ? colors.washDark : colors.wash,
      target: () => document.querySelector<HTMLElement>(".face-chat [data-face-anchor] .bot-avatar") });
    faceMain(b);
  };
  // Back to Home: the chat's face returns to its band, and the band gets focus.
  const faceGoHome = () => {
    if (!deferredBot) return nav("Home");
    const b = deferredBot;
    const from = document.querySelector<HTMLElement>(".face-chat [data-face-anchor] .bot-avatar");
    const colors = faceColorsOf(b);
    if (from) flyHome({ from, fill: colors.fill, wash: faceDark() ? colors.washDark : colors.wash,
      band: () => document.querySelector<HTMLElement>(`[data-face-band="${CSS.escape(b.id)}"]`) });
    setFaceReturn((r) => ({ botId: b.id, n: (r?.n ?? 0) + 1 }));
    nav("Home");
  };
  const faceFrame = { menu: (trigger: HTMLElement) => setFaceMenu({ trigger }), home: () => nav("Home") };
  const placeAllowed = (place: string): boolean => {
    // The Market adds apps, bots and skills: whoever may manage plugins sees it.
    if (place === "Market") return teamCan(state, "plugins") || teamCan(state, "skills") || teamCan(state, "mcp") || teamCan(state, "agents", "create");
    // With Spaces, Today is a space, not a place; without them there is no section of spaces.
    if (place === "Today" && spaces) return false;
    if (place === "Spaces") return spaces && (!memberHost || teamCan(state, "today"));
    if (!memberHost) return true;
    if (place === "Home") return canViewAgents;
    if (place === "Chats") return teamCan(state, "chats");
    if (place === "Today") return teamCan(state, "today");
    if (place === "Work") return teamCan(state, "projects") || teamCan(state, "routines") || teamCan(state, "workflows");
    if (place === "Activity") return teamCan(state, "chats");
    if (place === "Routines") return teamCan(state, "routines") || teamCan(state, "workflows");
    if (place === "Projects") return teamCan(state, "projects");
    if (place === "Tasks") return teamCan(state, "tasks");
    if (place === "Wiki") return teamCan(state, "wiki");
    return false;
  };
  // The places this person may open, in their order: All's tiles. The menu's rows are the ones on
  // the menu; its section of spaces is drawn under them.
  // All keeps one order, so a tile is where it was after it is pinned or moved on the menu.
  const allowedPlaces = placeOrder(state.settings.sidebar?.order).filter(placeAllowed);
  const canInbox = canViewAgents || canCreateBot || canChat || placeAllowed("Work");
  const menuRows = menuPlaces(state.settings.sidebar).filter(placeAllowed);
  // What the command palette searches. Only built while it is open, so a closed palette costs nothing.
  const paletteSource: PaletteSource | null = palette
    ? {
        bots: canViewAgents ? state.bots : [],
        chats: state.chats.map((c) => ({ id: c.id, title: c.title, botId: c.botId, archived: c.archived, time: c.time, routine: isRoutineChat(c), messages: c.messages })),
        projects: memberHost ? [] : state.projects?.map((p) => ({ id: p.id, name: p.name })),
        places: [...(canInbox ? [{ id: "Inbox", title: "Inbox" }] : []), ...allowedPlaces.map((p) => ({ id: p, title: placeLabel(p) })), { id: "All", title: "All" }],
        // The sections a team member may not open are left to Settings itself, which says so there.
        settings: memberHost ? [] : Object.entries(SECTION_TEXT).map(([id, section]) => ({ tab: id, title: section.label, words: section.about + " " + (section.words ?? "") })),
      }
    : null;
  const pickFromPalette = (item: PaletteItem) => {
    if (item.kind === "thread" || item.kind === "routine" || item.kind === "message") {
      const from = inboxSearch && item.kind === "message" ? state.chats.find(c => c.id === item.target)?.loaded?.from ?? 0 : 0;
      open(item.target, item.messageIndex == null ? undefined : from + item.messageIndex, inboxSearch ? "Inbox" : "Chats");
    } else if (item.kind === "bot") {
      const b = state.bots.find((x) => x.id === item.target);
      if (b) botChat(b, inboxSearch ? "Inbox" : "Home");
    } else if (item.kind === "project") projects({ projectId: item.target });
    else if (item.kind === "place") goPlace(item.target as Place | "All" | "Inbox");
    else if (item.kind === "setting") settings(item.target);
  };
  // "@bot prompt" in the palette: a new thread with that bot, the prompt sent at once.
  const paletteThread = (botId: string, prompt: string) =>
    void (async () => {
      const id = await newThread(botId);
      const tz = state?.remote?.using?.member !== true ? detectClientTimeZone() : undefined;
      await api.send(id, prompt, tz ? { tz } : undefined);
    })().catch(fail);
  // Main is the bot you are with: its chat, with your other bots beside it. It comes back to the bot
  // it last showed, else the primary one. With no bot to show, or no right to chat, it is the bots page.
  const goMain = () => {
    const b = state.bots.find((x) => x.id === lastMainBot.current && !x.hidden) ?? state.bots[0];
    if (startScreen === "list" || faceMode) nav("Home");
    else if (b && canStart) botChat(b);
    else nav("Home");
  };
  wikiRef.current = () => wiki();
  const goPlace = (p: Place | "All" | "Inbox") =>
    p === "Home" ? goMain() : p === "Work" ? openWork() : p === "Wiki" ? wiki() : p === "Projects" ? projects() : p === "Routines" ? routines() : p === "Spaces" ? nav("AllSpaces") : nav(p);
  const arrange = (next: Arranged, said: string) => {
    setArranged(said);
    void api.setPreferences({ sidebar: next } as Parameters<typeof api.setPreferences>[0]).catch(fail);
  };
  const inCanvas = deferredPage === "Canvas" && !deferredProfileBot && !hostDown && canInbox;
  const compacted = !collapsed && autoCompactSide(paneBeside, viewportWidth, sideKept);
  const sideShown = !collapsed && !compacted && !inCanvas;
  // Which of Work's pages is open, as its side list names them.
  const workAt: WorkPlace | "" =
    page === "Routines" ? (routineSection === "workflows" ? "Workflows" : "Routines") : page === "Projects" || page === "Tasks" || page === "Activity" || page === "Usage" ? page : "";
  // Work follows the current role even after a group change.
  const work: WorkNav = {
    tabs: WORK_TABS.filter(placeAllowed),
    workflows: teamCan(state, "workflows"),
    routines: teamCan(state, "routines"),
    member: memberHost,
    // Routines from a tab or the side list is the routines themselves; Workflows is asked for by name.
    go: (tab) => {
      if (tab === "Routines") setRoutineSection("routines");
      workPage(tab);
    },
    side: sideShown && !!workAt && !chat,
    section: routineSection,
    setSection: setRoutineSection,
    activityAllowed: placeAllowed("Activity"),
    activity: () => nav("Activity"),
    usage: () => nav("Usage"),
    waiting: needs.filter(row => row.task).length,
  };
  const openWork = () => work.tabs.length ? workPage(work.tabs.includes(workTab) ? workTab : work.tabs[0]) : nav("Home");
  // The menu marks the place the page belongs to. A chat shows on Main (beside the bots) or in
  // Threads; Work is the place of every page under it, unless that page is on the menu itself.
  const menuSelected: Place | "All" | "" =
    page === "All" ? "All"
    : profileBot ? ""
    : page === "Space" || page === "AllSpaces" ? (menuRows.includes("Spaces") ? "Spaces" : "")
    : menuRows.includes(page as Place) ? (page as Place)
    : WORK_PAGES.includes(page) && menuRows.includes("Work") ? "Work"
    : "";
  // The worker open in the chat pane, while it is still in the list and its chat is the one open.
  const openWorkerRow = worker && state && page === "Chats" && worker.chatId === chatId && showsWorkers(state) ? state.childWork?.find((row) => row.id === worker.id && row.chatId === worker.chatId) : undefined;
  // The same object while the selected worker is, so the list column's rows are not drawn again.
  const columnWorkers = (selected?: string) => {
    const kept = workerLinks.current.column;
    if (kept && kept.selected === selected) return kept;
    return (workerLinks.current.column = { open: workerOpen, selected });
  };
  // Asked for while the column is folded for the pane: it comes back for as long as that pane stays open.
  const foldSide = () => toggleSidebarRef.current();
  const mainLens = page === "Home";
  // The list below the pinned destinations follows the current workspace.
  const sideContent: { label: string; node: ReactNode } | null =
    hostDown || profileBot || page === "Channels" ? null
    : canViewAgents && ((chat && (mainLens || workspaceProject)) || page === "Inbox" || page === "All" || page === "Wiki" || page === "Market" || page === "Today") ? {
        label: "Your bots",
        node: (
          <BotsSection
            state={state}
            actions={actions}
            className="bots-col"
            selected={chat ? bot?.id : undefined}
            column={{ collapse: null, canAdd: teamCan(state, "agents", "create") }}
          />
        ),
      }
    : chat && bot ? { label: "Threads", node: <ChatListColumn state={state} actions={actions} selectedChatId={openWorkerRow ? undefined : chat.id} workers={columnWorkers(openWorkerRow?.id)} fold={null} /> }
    : workAt ? {
        label: "Work",
        node: (
          <WorkColumn
            work={work}
            pinned={menuRows}
            at={workAt}
            workflows={() => {
              routines();
              setRoutineSection("workflows");
            }}
            counts={{
              Tasks: (state.tasks ?? []).length,
              Workflows: (state.workflows ?? []).length,
              Projects: (state.projects ?? []).length,
            }}
          />
        ),
      }
    : (page === "Space" || page === "AllSpaces") && placeAllowed("Spaces") ? {
        label: "Spaces",
        node: (
          <>
            <SidebarSpaces
              state={state}
              collapsed={false}
              fold={null}
              selected={page === "Space" ? spaceId : "all"}
              openSpace={openSpace}
              openAll={() => nav("AllSpaces")}
              fail={fail}
            />
          </>
        ),
      }
    : null;
  // A side pane open beside the chat folds the column to the rail on a medium window; it comes back when the pane closes.
  const sideWidth = clampSideColumnWidth(savedSideWidth, viewportWidth);
  compactedRef.current = compacted;
  const sideResize: SideColumnResize = {
    width: sideWidth,
    maxWidth: maxSideColumnWidth(viewportWidth),
    onChange: (next) => setSavedSideWidth(next),
    onCommit: (next) => {
      setSavedSideWidth(next);
      try {
        localStorage.setItem(SIDE_WIDTH_KEY, String(next));
      } catch {
        /* per-viewer convenience only */
      }
    },
    onReset: () => {
      setSavedSideWidth(null);
      try {
        localStorage.removeItem(SIDE_WIDTH_KEY);
      } catch {
        /* per-viewer convenience only */
      }
    },
    onDragging: setResizingSide,
  };
  const shellStyle: CSSProperties | undefined = sideShown ? ({ "--side-col-width": sideWidth + "px" } as CSSProperties) : undefined;
  function showStudio(id?: string, panelId?: string) {
    if (!state) return;
    const session = inboxSession(state);
    const available = studioThreads(state, inCanvas ? assignment.project?.id : undefined);
    const previous = lastStudio.current;
    const target = id ? available.find(c => c.id === id) :
      available.find(c => previous?.session === session && c.id === previous.chatId) ?? available[0];
    if (!target) {
      if (canStart && assignment.bot) {
        setCreatingForStudio(true);
        setChatProject(assignment.project?.id);
        setModal("chat");
      } else if (!state.bots.length && canCreateBot) actions.addBot();
      else nav(placeAllowed("Chats") ? "Chats" : "All");
      return;
    }
    open(target.id);
    setStudioRequest({ chatId: target.id, session, panelId: panelId ?? frontItem(target)?.id });
  }
  const changeView = (view: Destination) => {
    if (view === "Briefing") nav("Inbox");
    if (view === "Canvas") {
      if (chat?.projectId) assignment.setProject(chat.projectId);
      nav("Canvas");
    }
    if (view === "Studio") showStudio();
  };
  const switcher = (current: Destination) => <ViewSwitch current={current} go={changeView}
    enabled={!modal && !palette && !sheet && !deferredProfileBot} />;
  const requestBox = inboxChat ? null : assignment.unavailable ?
    <div className="brief-unavailable">
      <span role="status">The selected bot or project is unavailable. Your draft is saved.</span>
      <button type="button" className="btn soft" onClick={() => assignment.setProject("")}>Reset selection</button>
    </div> : assignment.bot ? composer(briefKey, inCanvas ?
    "Ask " + assignment.bot.name + (assignment.project ? " about " + assignment.project.name : "") + "…" : "What should we work on?") : null;
  const studioProps = {
    quotes, setQuotes,
    discussAlert: async (botId: string, text: string) => {
      const id = await newThread(botId);
      setQuotes(prev => ({ ...prev, [`${host}:${id}`]: text.trim().slice(0, 1200) }));
    },
    workspaceNavigation: canInbox ? switcher("Studio") : undefined,
    studioRequest: studioRequest?.session === inboxSession(state) ? studioRequest : undefined,
    studioOpened: (id: string) => {
      lastStudio.current = { chatId: id, session: inboxSession(state) };
      setStudioRequest(undefined);
    },
    onPaneBeside: setPaneBeside,
  };
  return (
    <AvatarAnimations enabled={state.settings.appearance.avatarAnimations !== false}>
    <ModelPickerState.Provider value={state}>
    <ThinkingAppearance.Provider value={state.settings.appearance}>
    <OpenWorkerChat.Provider value={workerOpen}>
    <BackdropLayer backdrop={backdropOf(state.settings.appearance.backdrop)} />
    <div data-page={inCanvas ? "Canvas" : deferredProfileBot ? "Profile" : deferredChat ? "Chat" : deferredPage} className={"shell collapsed team-shell" + (sideShown ? " with-side" : "") + (resizingSide ? " resizing-side" : "") + (faceHomeOpen || faceChatOpen || facePageOpen ? " face-shell" : "")} style={shellStyle} inert={modal === "settings"}>
      <aside aria-label="Side menu" inert={sheet}>
        <div className="team-head">
          {sideShown && <Wordmark />}
          {sideShown ? <FoldSide fold={foldSide} what="side column" /> : (
            <button type="button" className="icon-btn" aria-label="Show side column" title={"Show side column (" + MOD + "B)"} onClick={foldSide}><PanelLeftOpen size={18} /></button>
          )}
          {canStart && <button type="button" className="icon-btn newchat" aria-label="New chat" title="New chat" onClick={() => setModal("chat")}><SquarePen size={19} /></button>}
        </div>
        <button type="button" className="team-search" aria-label="Search" title={"Search (" + MOD + "K)"} onClick={() => setPalette(true)}>
          <Search size={17} />{sideShown && <>Search<kbd>{MOD}K</kbd></>}
        </button>
        {canInbox && (
          <button type="button" className="team-inbox" aria-label={inboxWaiting ? `Inbox, ${inboxWaiting} need you` : "Inbox"} title="Inbox" aria-current={page === "Inbox" ? "page" : undefined} onClick={() => nav("Inbox")}>
            <InboxIcon size={19} /><span>Inbox</span>{inboxWaiting > 0 && <span className="count-badge waiting">{inboxWaiting}</span>}
          </button>
        )}
        {placeAllowed("Spaces") && state.spaces?.some(s => s.apps) && <AppShortcuts state={state} open={openSpace} fail={fail} collapsed={!sideShown} />}
        <MenuPlaces
          rows={menuRows}
          sidebar={state.settings.sidebar}
          collapsed={!sideShown}
          selected={menuSelected}
          go={goPlace}
          arrange={arrange}
          notes={(p) => {
            const working = p === "Work" && Object.keys(state.streams).length > 0;
            const unreadChats = p === "Chats" ? unreadCountOf(state.chats) : 0;
            return {
              described: [working && "Bots are working", unreadChats > 0 && unreadChats + " unread"].filter(Boolean).join(", ") || undefined,
              after: (
                <>
                  {working && <i />}
                  {unreadChats > 0 && (
                    <span className="count-badge" aria-hidden="true">
                      {unreadChats}
                    </span>
                  )}
                </>
              ),
            };
          }}
        />
        {/* Off the All page, a change to the menu is still said to a screen reader. */}
        {page !== "All" && (
          <span className="visually-hidden" role="status">
            {arranged}
          </span>
        )}
        {sideShown && <SideColumn label={sideContent?.label ?? "Side menu"} resize={sideResize}>{sideContent?.node}</SideColumn>}
        <div className="sidebar-foot">
          <HostSwitcher
            state={state}
            collapsed={!sideShown}
            connect={() => settings("Computers")}
            admin={() => settings("Team")}
            models={{
              label: "Models · " + modelsState,
              line: modelsState,
              on: connectedProviders.length > 0,
              icons: connectedProviders.length ? (
                connectedProviders.slice(0, 3).map((p) => <ProviderIcon key={p.id} provider={p.id} name={p.name} size={14} />)
              ) : (
                <BrainCircuit size={15} />
              ),
              open: () => settings("Account"),
            }}
          />
          <button className="settings-link" aria-label="Settings" title={"Settings (" + MOD + ",)"} onClick={() => settings("Overview")}>
            <SlidersHorizontal size={19} />
            {settingsBadge > 0 && <span className="settings-badge" aria-hidden="true">{settingsBadge}</span>}
          </button>
        </div>
      </aside>
      <main>
        {!hostDown && <HostBanner state={state} pairAgain={() => settings("Computers")} />}
        {hostRequests.length > 0 && !(showingInbox && canInbox && !hostDown) && (
          <div style={{ padding: "12px 18px 0" }}>
            <RequestPanel
              key={hostRequests[0].id}
              req={hostRequests[0]}
              count={hostRequests.length}
              bot={hostRequests[0].sourceBotName || state.nodeHost?.name || "Node host"}
            />
          </div>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
            <button aria-label="Dismiss error" onClick={() => setError("")}>
              <X size={16} />
            </button>
          </div>
        )}
        {inCanvas && !mainPending && <WorkspaceCanvas key={inboxSession(state)} state={state} assignment={assignment}
          navigation={switcher("Canvas")} composer={requestBox} search={() => setPalette(true)}
          activity={placeAllowed("Activity") ? work.activity : undefined}
          openChat={id => open(id)} openStudio={showStudio} openTask={openTask}
          newTask={placeAllowed("Tasks") && !memberHost ? () => {
            nav("Tasks");
            setTaskTarget(t => ({ create: true, projectId: assignment.project?.id, n: t.n + 1 }));
          } : undefined}
          openProject={id => projects({ projectId: id })} />}
        {!hostDown && !mainPending && showingInbox && canInbox && (
          <Activity mode={fullInbox ? "hidden" : "visible"}>
          <Inbox
            state={state}
            navigation={switcher("Briefing")}
            composer={requestBox}
            openStudio={showStudio}
            openChat={openInboxThread}
            openTask={(task) => openTask(task.id, task.projectId)}
            openProject={(id) => projects({ projectId: id })}
            openActivity={work.activity}
            openMain={showInboxMain}
            sheetOpen={inboxChat}
            search={() => setPalette(true)}
            allBots={canViewAgents && state.bots.length ? () => nav("Bots") : undefined}
            newBot={canCreateBot ? actions.addBot : undefined}
            newChat={inbox?.createWith.length ? () => setModal("chat") : undefined}
            newGroup={inbox?.createWith.some((a, i, bots) => bots.some((b, j) => j > i && a.hostId === b.hostId)) ? () => setModal("group") : undefined}
            fail={fail}
          />
          </Activity>
        )}
        {sheet && <div className="inbox-scrim" onClick={() => setChatId("")} />}
        {hostDown ? (
          <HostUnreachable state={state} pairAgain={() => settings("Computers")} />
        ) : mainPending ? (
          <div className="content">
            <LoadingGrid label="Loading" />
          </div>
        ) : inCanvas || showingInbox && canInbox && !inboxChat ? null : deferredChat && deferredBot && openWorkerRow?.chatId === deferredChat.id ? (
          <div className="chat-with-list">
            <WorkerChat key={openWorkerRow.id} state={state} row={openWorkerRow} back={() => open(openWorkerRow.chatId)} open={openWorker} />
          </div>
        ) : deferredChat && deferredBot && workspaceProject ? (
          <ProjectWorkspace
            key={JSON.stringify([host, workspaceProject.id])}
            state={state}
            project={workspaceProject}
            chat={deferredChat}
            onVisibleChat={setVisibleProjectChat}
            openProject={(id) => projects({ projectId: id })}
            openChat={(id) => open(id, undefined, "Projects")}
            openProjectChat={() => void openProjectChat(workspaceProject.id).catch(fail)}
            newThread={canChat ? () => { setChatProject(workspaceProject.id); setModal("chat"); } : undefined}
            details={(section) => projects({ projectId: workspaceProject.id, details: section ?? "overview" })}
            openTasks={(taskId, filter) => openTask(taskId, workspaceProject.id, filter)}
            openWiki={(path) => wiki(path)}
          >
          <ChatView
            {...studioProps}
            workspace={host}
            paneAsDrawer
            updates={updates}
            completions={completionByHost.get(host)!}
            onScreen={onScreen === deferredChat.id}
            state={state}
            chat={deferredChat}
            goalAgent={messageAgent(deferredChat)}
            pending={pending}
            bot={deferredBot}
            back={() => projects()}
            botSettings={() => settings("Bot")}
            prefill={prefill}
            pickModel={() => setModal("model")}
            side={side[deferredChat.id]}
            dismissSide={() =>
              setSide((p) => {
                const v = { ...p };
                delete v[deferredChat.id];
                return v;
              })
            }
            composer={canChat ? composer(
              deferredChat.id,
              deferredChat.projectChat ? "Message the project…" : messagePlaceholder,
            ) : null}
            openChat={(id, index) => open(id, index, "Projects")}
            openFreshChat={(id) => openNew(id, "Home")}
            messageTarget={messageTarget?.chatId === deferredChat.id ? messageTarget : undefined}
            openProject={(projectId) => projects({ projectId })}
            openTask={(taskId) => openTask(taskId)}
            openWiki={(path) => wiki(path)}
            openToday={openToday}
            openSpace={openSpace}
            openRoutines={routines}
            openBot={() => botPage(deferredBot.id)}
            newThread={canChat ? () => void newChat(deferredBot.id, workspaceProject.id).catch(fail) : undefined}
          />
          </ProjectWorkspace>
        ) : deferredChat && deferredBot ? (
          <div className={sheet ? "chat-with-list inbox-chat" : "chat-with-list" + (faceChatOpen ? " face-chat" : "")} role={sheet ? "dialog" : undefined}
            aria-modal={sheet || undefined} aria-label={sheet ? (deferredChat.main ? "Main chat" : deferredChat.title || "Chat") : undefined}
            style={faceChatOpen ? faceVars(faceColorsOf(deferredBot)) : undefined}>
          {faceChatOpen && <FaceEscape home={faceGoHome} />}
          {sheet && <InboxSheet main={!!deferredChat.main} close={() => setChatId("")} expand={() => setSheetOrigin(origin => origin && { ...origin, full: true })} />}
          <ChatView
            {...studioProps}
            workspace={host}
            paneAsDrawer={sheet}
            faceHead={faceChatOpen ? {
              menu: <button type="button" className="face-round face-menu-button" aria-label="Menu" title="Menu" aria-haspopup="dialog"
                onClick={(e) => setFaceMenu({ trigger: e.currentTarget })}><Menu size={20} aria-hidden="true" /></button>,
              mark: (() => {
                const choice = deferredChat.model ?? chatDefault(state.settings, deferredChat, deferredBot);
                const label = "Model: " + modelLabel(choice, chatModels, chatProviderDefault);
                const family = modelFamily(choice.model, choice.provider ?? chatProviderDefault);
                const icon = family ? <ProviderIcon provider={family} size={20} /> : <Sparkles size={19} aria-hidden="true" />;
                return teamCan(state, "agents", "manage")
                  ? <button type="button" className="face-round face-model" aria-label={label} title={label} onClick={() => setModal("model")}>{icon}</button>
                  : <span className="face-round face-model" role="img" aria-label={label} title={label}>{icon}</span>;
              })(),
              profile: (from) => setFaceProfile({ botId: deferredBot.id, from: "chat", trigger: from }),
              waiting: deferredChat.main ? faceWaiting(deferredBot, deferredChat.id) : undefined,
            } : undefined}
            row={
              !faceChatOpen && deferredPage === "Home" && collapsed && canViewAgents && !deferredChat.topicChannel && (deferredChat.botIds?.length ?? 0) <= 1 ? (
                <BotRow state={state} bot={deferredBot} face={botActivity(state, deferredBot.id)} actions={actions} canAdd={teamCan(state, "agents", "create")} />
              ) : undefined
            }
            updates={updates}
            completions={completionByHost.get(host)!}
            onScreen={onScreen === deferredChat.id}
            state={state}
            chat={deferredChat}
            pending={pending}
            bot={deferredBot}
            backToInbox={fullInbox}
            threads={actions.showChats}
            backToChannels={deferredPage === "Channels"}
            back={() => inboxChat ? setChatId("") : nav(deferredPage === "Channels" ? "Channels" : "Chats")}
            botSettings={() => settings("Bot")}
            prefill={prefill}
            pickModel={() => setModal("model")}
            side={side[deferredChat.id]}
            dismissSide={() =>
              setSide((p) => {
                const v = { ...p };
                delete v[deferredChat.id];
                return v;
              })
            }
            composer={canChat ? composer(
              deferredChat.id,
              messagePlaceholder,
            ) : null}
            openChat={open}
            openFreshChat={(id) => openNew(id, deferredPage === "Home" ? "Home" : "Chats")}
            messageTarget={messageTarget?.chatId === deferredChat.id ? messageTarget : undefined}
            openProject={(projectId) => projects({ projectId })}
            openTask={(taskId) => openTask(taskId)}
            openWiki={(path) => wiki(path)}
            openToday={openToday}
            openSpace={openSpace}
            openRoutines={routines}
            openBot={() => botPage(deferredBot.id)}
            newThread={canStart ? () => void newThread(deferredBot.id).catch(fail) : undefined}
          />
          </div>
        ) : faceHomeOpen ? (
          <FaceHome
            entries={rowBots(state).map((b) => faceEntry(b, Date.now()))}
            open={faceOpen}
            profile={(b, face) => {
              setFaceProfile({ botId: b.id, from: "home", trigger: face.closest<HTMLElement>("[data-face-band]") });
              flyToProfile(face, () => document.querySelector<HTMLElement>("[data-face-profile-art] .bot-avatar"));
            }}
            menu={(trigger) => setFaceMenu({ trigger })}
            focusBot={faceReturn?.botId}
            focusKey={faceReturn?.n}
          />
        ) : deferredProfileBot ? (
          <div className="content">
            <BotProfile
              key={deferredProfileBot.id}
              state={state}
              bot={deferredProfileBot}
              actions={actions}
              back={() => {
                setBotTarget(null);
                setProfileId("");
              }}
              proactiveSetup={setupId === deferredProfileBot.id}
              target={botTarget?.botId === deferredProfileBot.id ? botTarget : undefined}
              routines={routines}
            />
          </div>
        ) : facePageOpen ? (
          <FaceFrame.Provider value={faceFrame}>
            {deferredPage === "Channels" ? (
              <ChannelsPage key={inboxSession(state)} state={state} actions={actions}
                open={(id) => open(id, undefined, "Channels")} created={(id) => openNew(id, "Channels")} />
            ) : (
              <FacePage title="Bots" actions={canCreateBot && <FaceAction primary onClick={actions.addBot}><UserPlus size={17} aria-hidden="true" />New bot</FaceAction>}>
                {canViewAgents && state.bots.length ? <BotsSection state={state} actions={actions} className="main-column" /> : <p>No bots available.</p>}
              </FacePage>
            )}
          </FaceFrame.Provider>
        ) : deferredPage === "Wiki" && memberHost ? (
          <TeamWiki key={host + ":" + member?.me.memberId + ":" + teamCan(state, "wiki") + ":" + teamCan(state, "wiki", "manage") + JSON.stringify(member?.me.role.pages)} state={state} />
        ) : deferredPage === "Wiki" ? (
          <WikiPage
            key={wikiTarget.n}
            state={state}
            target={wikiTarget}
            openProject={(projectId) => projects({ projectId })}
            startChat={(text, wikiPage) => void wikiChat(text, wikiPage).catch(fail)}
            guard={(ask) => (leaveGuard.current = ask)}
          />
        ) : deferredPage === "Space" && deferredOpenedSpace ? (
          <SpacePage
            key={host + ":" + (spacePanelTarget?.panel && deferredOpenedSpace.apps ? spacePanelTarget.spaceId + ":" + spacePanelTarget.panel : deferredOpenedSpace.id)}
            state={state}
            space={deferredOpenedSpace}
            openApp={openSpace}
            backToSpaces={() => nav("AllSpaces")}
            focusPanel={spacePanelTarget?.spaceId === deferredOpenedSpace.id ? { key: spacePanelTarget.panel, n: spacePanelTarget.n } : undefined}
            open={open}
            openNew={(id) => void openNew(id).catch(fail)}
            openProject={(projectId) => projects({ projectId })}
            boardChat={boardChat}
            removed={() => {
              hadSpace.current = "";
              const first = state.spaces?.find((s) => s.pinned && s.id !== deferredOpenedSpace.id);
              if (first) openSpace(first.id);
              else nav("Home");
            }}
            fail={fail}
          />
        ) : (
          <div className="content">
            {deferredPage === "All" && <AllPage state={state} waiting={waiting} places={allowedPlaces} go={goPlace} arrange={arrange} said={arranged} />}
            {deferredPage === "AllSpaces" && <AllSpaces state={state} openSpace={openSpace} openNew={id => void openNew(id).catch(fail)} fail={fail} />}
            {/* The Market: apps, bots, skills, plugins and Pi packages to add (Settings › Marketplace has the same). */}
            {deferredPage === "Market" && <MarketPage state={state} bots={state.bots} createBot={createBot} />}
            {deferredPage === "Today" && !spaces && (
              <Today
                state={state}
                open={open}
                fail={fail}
                request={async (botId, text) => {
                  const id = await newChat(botId);
                  await api.send(id, "/today-panel " + text);
                }}
                board={
                  <BoardPanel state={state} fail={fail} startChat={boardChat} openChat={open} />
                }
              />
            )}
            {(deferredPage === "Inbox" || deferredPage === "Canvas") && !canInbox && <AllPage state={state} waiting={waiting} places={allowedPlaces} go={goPlace} arrange={arrange} said={arranged} />}
            {deferredPage === "Bots" && (
              <div className="page home-page" role="region" aria-label="All bots">
                <div className="inbox-directory-head">
                  <button type="button" className="link-button" onClick={() => nav("Inbox")}><ChevronLeft size={16} />Back to Inbox</button>
                  {canCreateBot && <button type="button" className="btn primary" onClick={actions.addBot}><UserPlus size={16} />New bot</button>}
                </div>
                {canViewAgents && state.bots.length ? <BotsSection state={state} actions={actions} className="main-column" /> : <p>No bots available.</p>}
              </div>
            )}
            {deferredPage === "Home" && state.bots.length > 0 && (
              startScreen === "list" && canViewAgents ? <div className="page home-page">
                <BotsSection state={state} actions={actions} className="main-column" />
              </div> : <HomePage
                state={state}
                actions={actions}
                composer={canStart ? composer(
                  "home",
                  "Ask " + state.bots[0].name + "…",
                ) : null}
                decisions={needs}
                openInbox={() => nav("Inbox")}
                openTask={openTask}
                openRoutines={routines}
                openToday={openToday}
              />
            )}
            {deferredPage === "Chats" && (
              <ChatsPage
                state={state}
                actions={actions}
                query={query}
                setQuery={setQuery}
                workers={workerLinks.current.page}
              />
            )}
            {deferredPage === "Activity" && (
              <ActivityPage state={state} actions={actions} filter={filter} setFilter={setFilter} routines={routines} back={openWork} side={work.side} selected={activityRun} select={setActivityRun} openWorker={openWorker} />
            )}
            {deferredPage === "Home" && state.bots.length === 0 && (
              <div className="empty">
                {memberHost ? (
                  <div style={{ display: "grid", gap: 10, justifyItems: "center" }}>
                    <strong>{member?.me.role.name ?? "Team member"}</strong>
                    <span>No bots are shared with you.</span>
                    {work.tabs.length > 0 && <button type="button" className="btn primary" onClick={openWork}>Open Work</button>}
                    {placeAllowed("Wiki") && <button type="button" className="btn" onClick={() => wiki()}>Open Wiki</button>}
                    <button type="button" className="btn quiet" onClick={() => settings("Team")}>Your access</button>
                  </div>
                ) : isNodeHost && state.nodeHost ? (
                  <div style={{ display: "grid", gap: 10, justifyItems: "center", maxWidth: 460 }}>
                    <strong>
                      {state.nodeHost.name} · {state.nodeHost.paused ? "Paused" : "Online"}
                    </strong>
                    <span>
                      Node host with {state.nodeHost.sharedProjects.length} shared{" "}
                      {state.nodeHost.sharedProjects.length === 1 ? "folder" : "folders"}
                      {state.nodeHost.lastCompleted
                        ? ` · Last request: ${state.nodeHost.lastCompleted.sourceBotName} (${state.nodeHost.lastCompleted.status})`
                        : ""}
                    </span>
                    <button type="button" className="primary" onClick={() => settings("Node host")}>
                      Manage Node host
                    </button>
                  </div>
                ) : (
                  (state.remote?.using?.name ?? "This computer") + " has no bots yet. Create one with the + beside Bots."
                )}
              </div>
            )}
            {memberHost && (deferredPage === "Projects" || deferredPage === "Tasks") && (
              <TeamWork key={host + ":" + member?.me.memberId} tab={deferredPage} state={state} work={work} openChat={open} />
            )}
            {!memberHost && deferredPage === "Projects" && (
              <ProjectsPage
                key={projectTarget.n}
                state={state}
                target={projectTarget}
                work={work}
                actions={actions}
                openChat={open}
                openTask={(taskId, projectId) => openTask(taskId, projectId)}
                botPage={botPage}
                openSpace={openSpace}
                openNew={(id) => void openNew(id).catch(fail)}
                openProjectChat={api.projectChat && (!state.remote?.using || state.remote.using.capabilities.includes("project-chat-v1")) ? (projectId) => void openProjectChat(projectId).catch(fail) : undefined}
                fail={fail}
              />
            )}
            {!memberHost && deferredPage === "Tasks" && (
              <TasksPage state={state} target={taskTarget} openChat={open} work={work} fail={fail} />
            )}
            {deferredPage === "Routines" && (
              <RoutinesPage
                key={routineTarget.n}
                state={state}
                actions={actions}
                initial={routineTarget}
                work={work}
                openToday={openToday}
              />
            )}
            {!memberHost && deferredPage === "Usage" && (
              <div className="page work-page usage-page">
                <WorkBack back={openWork} side={work.side} />
                <h1 className="page-title">Usage</h1>
                <Usage runCount={state.runs.length} openChat={open} canRedeemResetCredits={canRedeemBankedResets(state)} />
              </div>
            )}
          </div>
        )}
      </main>
      {faceMode && faceMenu && (
        <FaceMenu
          places={{
            ...(canViewAgents && { Bots: () => nav("Bots") }),
            ...(placeAllowed("Chats") && { Channels: () => nav("Channels") }),
            ...(placeAllowed("Routines") && { Flows: () => routines() }),
            ...(placeAllowed("Market") && { Marketplace: () => nav("Market") }),
            Settings: () => settings("Overview"),
          } satisfies Partial<Record<FacePlace, () => void>>}
          home={faceHomeOpen ? undefined : faceChatOpen ? faceGoHome : () => nav("Home")}
          pair={facePairable ? () => settings("phone:pair") : undefined}
          close={() => setFaceMenu(null)}
          returnFocus={faceMenu.trigger}
        />
      )}
      {faceMode && faceProfile && (() => {
        const b = state.bots.find((x) => x.id === faceProfile.botId);
        if (!b) return null;
        const entry = faceEntry(b, Date.now());
        const close = () => setFaceProfile(null);
        return (
          <FaceProfile
            key={b.id}
            state={state}
            bot={b}
            colors={entry.colors}
            status={entry.status}
            pose={entry.pose}
            close={close}
            returnFocus={faceProfile.trigger}
            openChat={faceProfile.from === "home" ? () => { close(); faceMain(b); } : undefined}
            attention={faceWaiting(b)}
            todos={rowBots(state)[0]?.id === b.id ? () => { close(); setTodoSheet(true); } : undefined}
            edit={canViewAgents ? () => { close(); botPage(b.id); } : undefined}
            defaults={teamCan(state, "agents", "manage") ? () => { close(); settings("Bot", b.id); } : undefined}
            activity={placeAllowed("Activity") ? () => { close(); nav("Activity"); } : undefined}
          />
        );
      })()}
      {todoSheet && <TodoSheet state={state} close={() => setTodoSheet(false)} />}
      {paletteSource && (
        <CommandPalette open={palette} close={() => setPalette(false)} source={paletteSource} bots={state.bots} pick={pickFromPalette} startThread={canChat ? paletteThread : undefined} />
      )}
      <dialog
        ref={dialog}
        className={modal === "settings" ? "settings-window" : modal === "bot" ? "bot-sheet new-bot-sheet" : modal === "model" ? "model-dialog" : undefined}
        aria-label={modal === "settings" ? "Settings" : modal === "bot" ? "New bot" : modal === "model" ? "Model" : undefined}
        onClick={(event) => {
          if (modal !== "model" || event.target !== event.currentTarget) return;
          const box = event.currentTarget.getBoundingClientRect();
          if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) setModal("");
        }}
        onCancel={event => {
          event.preventDefault();
          requestDialogClose();
        }}
      >
        {modal !== "settings" && <div className="sectionhead">
          <h2>
            {modal === "bot"
              ? "New bot"
              : modal === "group" ? "New group chat"
              : modal === "chat"
                ? chatProject
                  ? "New chat in " + (state.projects?.find((p) => p.id === chatProject)?.name ?? "project")
                  : "New chat"
                : modal === "model"
                  ? "Model"
                  : ""}
          </h2>
          <button aria-label="Close dialog" onClick={requestDialogClose}>
            <X size={19} />
          </button>
        </div>}
        {modal === "model" && chat?.projectChat && (() => {
          const agent = agentOf(chat);
          return (
            <>
              <ModelPicker
                key={chat.id + (agent?.id ?? "")}
                scope="message"
                id={chat.id}
                rail
                value={agentPicks[chat.id]?.model}
                inherited={chatDefault(state.settings, undefined, agent)}
                coordinator={coordinatorDefault(chat, agent)}
                bot={agent}
                hostId={listHost(state, chat.hostId)}
                onChange={(model) => setAgentPicks((prev) => ({ ...prev, [chat.id]: { ...prev[chat.id], botId: prev[chat.id]?.botId ?? agent?.id, model } }))}
                done={() => setModal("")}
                openProviders={() => settings("Account")}
              />
            </>
          );
        })()}
        {modal === "model" && chat && bot && !chat.projectChat && (
          <>
            <ModelPicker
              key={chat.id}
              scope="chat"
              id={chat.id}
              rail
              value={chat.model}
              speedSettings={!state.remote?.using || state.remote.using.capabilities.includes("fast-mode-v1") ? { value: chat.fastMode, inherited: bot.fastMode ?? state.settings.fastMode } : undefined}
              inherited={chatDefault(state.settings, chat, bot)}
              inheritLabel={isRoutineChat(chat) ? "Use the routines default" : undefined}
              bot={bot}
              hostId={listHost(state, chat.hostId)}
              done={() => setModal("")}
              openProviders={() => settings("Account")}
            />
            {stream !== undefined && (
              <small>Changes apply to the next turn.</small>
            )}
          </>
        )}
        {(modal === "chat" || modal === "group") && canStart && (
          <NewChat
            key={inboxSession(state)}
            state={inbox && inboxVisit ? { ...state, bots: inbox.createWith } : state}
            groupOnly={modal === "group"}
            project={chatProject}
            fail={fail}
            open={async id => {
              await openNew(id);
              if (creatingForStudio) setStudioRequest({ chatId: id, session: inboxSession(state) });
            }}
          />
        )}
        {modal === "bot" && (
          <BotForm
            key={botStart?.id ?? "blank"}
            closeRef={closeBotForm}
            remote={state.remote}
            members={state.inboxMembers}
            creationAllowed={canCreateBot}
            start={botStart}
            fail={fail}
            cancel={() => setModal("")}
            saved={state.templates}
            taken={state.bots.map((b) => b.look)}
            created={async (id, after) => {
              receiveSnapshot(await api.snapshot());
              setModal("");
              if (after?.setUp && proactiveTeam) botPage(id, true);
              else await mainChat(id, inboxVisit ? "Inbox" : "Home");
            }}
          />
        )}
      </dialog>
    </div>
    <PdfStudioHost using={host} />
    <MarkdownFileHost key={JSON.stringify([host, state.remote?.selection])} state={state} />
    {/* Settings: a page over the whole window, its own list of sections where the side menu was.
        Back (or Esc) returns to the page underneath, which kept its place. */}
    {modal === "settings" && (
      <div className="settings-host" role="dialog" aria-modal="true" aria-label="Settings">
        <Settings
          key={settingsTab + ":" + settingsRevision}
          state={state}
          close={() => setModal("")}
          initialTab={settingsTab}
          initialBot={settingsBot || bot?.id || state.bots[0]?.id || ""}
          initialJoin={teamJoinUrl}
          createBot={createBot}
          openChat={(id) => {
            setModal("");
            open(id);
          }}
        />
      </div>
    )}
    <RecipeStudio key={`${host}:${state.remote?.settingsHost}:${!!member || !!state.remote?.using?.member}`} state={state} compose={canStart ? async (botId, text) => {
      const id = await newChat(botId);
      setDrafts(prev => ({ ...prev, [id]: text }));
    } : undefined} />
    </OpenWorkerChat.Provider>
    </ThinkingAppearance.Provider>
    </ModelPickerState.Provider>
    </AvatarAnimations>
  );
}
const windowMode = new URLSearchParams(window.location.search).get("mode");
if (windowMode === "dictation-capture") {
  createRoot(document.getElementById("root")!).render(<DictationCapture />);
} else if (windowMode === "quick-chat") {
  void window.botkins.installedFaces?.().then(setFaces).catch(console.warn);
  createRoot(document.getElementById("root")!).render(<QuickChat />);
} else {
  // Read local artwork at boot. The catalog is opened explicitly from Bot Studio.
  void window.botkins.installedFaces?.().then(setFaces).catch(console.warn);
  createRoot(document.getElementById("root")!).render(<App />);
}
