import { startAnswerTiming } from "./answerTiming";
import { replyForCopy } from "./windowHistory";
import { createPortal } from "react-dom";
import { OpenWorkerChat, showsWorkers } from "./ChildWork";
import { WorkerChat } from "./WorkerChat";
import { useFollowingSync } from "./followingOutbox";
import { workerForThread, type ChildWorkRow } from "./shared/childWork";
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
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { PanelLeft, UserPlus, X } from "lucide-react";
import CommandPalette from "./CommandPalette";
import BotsPage from "./face/BotsPage";
import ChannelPage, { channelColors } from "./face/ChannelPage";
import ChannelsPage from "./face/ChannelsPage";
import { ChannelForm } from "./face/ChannelForm";
import { findChannel, type ChannelView } from "./shared/channel";
import PrimaryNotice from "./face/PrimaryNotice";
import "./face/faceParts.css";
import { keptText, onKept, parseKept, primaryKey } from "./primaryKept";
import { homeMain, primaryFirst } from "./face/home";
import { placeForOldLink, VIEW_TITLES, type OldLink } from "./shared/botSpace";
import FaceHome, { type FaceEntry } from "./face/FaceHome";
import FaceMenu, { type FacePlace } from "./face/FaceMenu";
import FacePage, { FaceFrame } from "./face/FacePage";
import FaceProfile from "./face/FaceProfile";
import { faceColors, modelMaker, type FaceActivity } from "./shared/face";
import { flyHome, flyIntoChat, flyToProfile } from "./face/faceMotion";
import { lookOf, colorOf, type AvatarState } from "./botkins";
import { FaceEscape, faceVars } from "./face/FaceChat";
import "./face/face.css";
import { inboxSession } from "./inboxView";
import type { PaletteItem, PaletteSource } from "./shared/commandPalette";
import { PLACES, placeLabel, SEARCH_ACTIONS, type Place } from "./places";
import AIConsent, { AIOffLine } from "./AIConsent";
import { AccessStep } from "./DeviceAccess";
import DraftComposer from "./DraftComposer";
import { CallButton } from "./ComposerVoice";
import { DraftStore } from "./draftStore";
import PdfStudioHost from "./PdfStudio";
import { MarkdownFileHost } from "./PlanReview";
import { useStableFunctions } from "./stable";
import Settings from "./Settings";
import { botViewFor, SECTION_TEXT } from "./settingsLayout";
import MarketPage from "./MarketPage";
import RecipeStudio from "./StudioReview";
import { warmMarketCache } from "./marketCache";
import { ModelMark } from "./ModelMark";
import { modelName } from "./providers";
import ModelPicker, { chatDefault, isRoutineChat, modelLabel } from "./ModelPicker";
import { ModelPickerState, pickerHost } from "./ModelPickerHost";
import { canRedeemBankedResets, isConnected, listHost, useModelCatalog, useProviders } from "./providers";
import { phoneFinishedSetup } from "./shared/guidedSetup";
import { AvatarAnimations, botActivity } from "./Avatar";
import { errorText } from "./SettingsRows";
import { ScreenGuard } from "./ScreenGuard";
import { ThinkingAppearance } from "./ThinkingSlider";
import ChatView, { type SideAnswer } from "./ChatView";
import { WindowState, type HotMessage } from "./hotState";
import { rowBots, type PageActions } from "./Pages";
import LoadingGrid from "./LoadingGrid";
import type { WorkNav } from "./WorkBar";
import FlowsPage, { type FlowTarget } from "./Flows";
import TasksPage, { type TasksTarget } from "./Tasks";
import Usage from "./Usage";
import { HostBanner, HostUnreachable } from "./RemoteHosts";
import LocalDevice from "./LocalDevice";
import BotForm from "./BotForm";
import BotProfile, { type BotPlace } from "./BotProfile";
import type { BotPageTarget } from "./access";
import { detailForView } from "./botPageModel";
import NewChat from "./NewChat";
import { TeamWork, TeamWiki } from "./TeamWork";
import WikiPage, { type WikiTarget } from "./Wiki";
import { SpacePage } from "./SpacePage";
import { hasSpaces } from "./spaces";
import Welcome from "./Welcome";
import FirstBot from "./FirstBot";
import { SetupConnect, SetupNode, SetupPhone, SetupTeam, type SetupPath } from "./SetupChoice";
import { ProfileSetupInline } from "./ProfileSettings";
import RequestPanel from "./RequestPanel";
import { ProfileMigrationPrompt, useMigrationPrompt } from "./ProfileSettings";
import type { Attachment, BoardItem, Bot, Chat, MarketAgentTemplate, MentionInput, Message, MessageAgent, ModelChoice, NotificationItem, Project, State } from "./types";
import { AgentPicker } from "./AgentPicker";
import { hasCoordinator } from "./ProjectCoordinator";
import { nextAgent } from "./shared/projectCoordinator";
import { canUseProject } from "./access";
import { mentionKey, type DraftMention } from "./MentionMenu";
import { refKey, RECORDS_ONLY_TEXT, withRailSource, type RailRef } from "./shared/composerRail";
import { draftWith } from "./shared/promptTags";
import { teammatesForBot } from "./composerAutocomplete";
import { applyAppearance, startAppearance } from "./appearance";
import { BackdropLayer } from "./Backdrop";
import { backdropOf } from "./themes";
import Dock from "./dock/Dock";
import QuickChat from "./QuickChat";
import DictationCapture from "./DictationCapture";
import { memberTeam, teamCan } from "./teamAccess";
import { chatMentionPeople } from "./peopleView";
import { leftEmpty, newChatToReuse } from "./emptyChat";
import { defaultThreadProject } from "./threadProject";
import { botUnreadChats, keptUnread } from "./unread";
import { useInboxDay } from "./useInboxDay";
import { attentionStatus, countAttention, elsewhere, uncarried, waitingBots, waitingCount } from "./shared/faceAttention";
import { attentionOf, mainOf, type DesktopAttention } from "./face/attention";
import { FaceAttention } from "./face/FaceAttention";
import { Dismissed, DismissButton } from "./face/Dismissed";
import { useDismissals } from "./useDismissals";
import TodoSheet from "./face/TodoSheet";
import "glisse/styles.css";
import "./style.css";
import "./glisse.css";
import "./ui/liquid-glass/liquid-glass.css";
import "./ui.css";
import "./shell.css";
import { settingsState } from "./settingsHost";
import { useLiveConsent } from "./voice";
import "./desk/desktop.css";
import { followWindowControls } from "./windowControls";
import "./windowControls.css";

// The remembered colors go on before anything is drawn.
startAppearance();
followWindowControls(document.documentElement);
const api = window.botkins;
// Even with the sidebar open there must be room for a chat and its 720px split workspace.
const wideWindow = window.matchMedia("(min-width: 1056px)");
function onWidthChange(update: () => void) {
  wideWindow.addEventListener("change", update);
  return () => wideWindow.removeEventListener("change", update);
}
/** Where the first-run choice is kept for the window's session (src/SetupChoice.tsx). */
const SETUP_KEY = "botkins.setupPath";
// Home opens the primary bot’s Main chat, unless the person chose a roster. The menu's five places are Bots, Channels, Flows ("Routines" here), Marketplace
// ("Market") and Settings (over the window). The rest open from what owns them, a link or search. A
// chat shows on Home, on Channels for a channel, or in its project's workspace.
/** "Channel" is one channel's page, for the channel in `channelId`. */
type Page = "Home" | "Bots" | "Channels" | "Channel" | Place;
type Modal = "" | "bot" | "chat" | "group" | "account" | "settings" | "model";
type ChatPlace = "Home" | "Channels";
/** What a chat, a bot's page or a linked place was opened from, innermost first. Back and Escape go there. */
type BotSpot = Omit<BotPlace, "n" | "create">;
type Trail = { page: Page; chatId: string; profileId: string; /** The part of the bot's page. */ spot?: BotSpot; channelId?: string; label: string; from?: Trail };
const personalChat = (chat: Chat) =>
  !chat.hostDispatch && !chat.archived && (!chat.main || !!(chat.count ?? chat.messages.length)) && !chat.botIds && !chat.panelId && !chat.schedules?.some((entry) => entry.routine);
// Worked out once per list of chats (the window keeps the list as the same array until a chat changes).
const chatIdSets = new WeakMap<Chat[], Set<string>>();
const chatIdsOf = (chats: Chat[]) => {
  let ids = chatIdSets.get(chats);
  if (!ids) chatIdSets.set(chats, (ids = new Set(chats.map((c) => c.id))));
  return ids;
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
  function observeState(next: State) {
    const hostId = next.remote?.unified ? "unified" : (next.remote?.using?.id ?? "local");
    const scroll = completionByHost.get(hostId) ?? new CompletionScroll();
    completionByHost.set(hostId, scroll);
    scroll.observe(next.chats, next.runs, position.current);
    observeQueue(next);
  }
  function receiveSnapshot(received: State) {
    updates.whole(received, observeState);
  }
  // Only one recovery request at a time. A newer delta may arrive before its base's RPC reply.
  const missed = useRef<HotMessage | null>(null);
  function receiveHot(hot: HotMessage) {
    if (updates.hot(hot, observeQueue, observeState)) return;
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
      // A computer from before the default changed may hold "latest" that nobody chose: it doesn't count.
      ...((incoming.completionPosition === "beginning" || incoming.completionPicked) && { completionPosition: incoming.completionPosition, completionPicked: incoming.completionPicked }),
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
  // Face (src/face): the menu sheet and the profile sheet, each with what opened it for focus.
  const [sidebarChannel, setSidebarChannel] = useState<{ session: string; channel?: ChannelView }>();
  const [sidebarFolds, setSidebarFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [faceMenu, setFaceMenu] = useState<{ trigger: HTMLElement | null } | null>(null);
  const [faceProfile, setFaceProfile] = useState<{ botId: string; from: "home" | "chat"; trigger: HTMLElement | null } | null>(null);
  const [faceReturn, setFaceReturn] = useState<{ botId: string; n: number }>();
  const [editingOrder, setEditingOrder] = useState(false);
  const [openPage, setPage] = useState<Page>("Home");
  // The person may have the list of bots as Home (Settings › Appearance). It is then that one place, never a page over itself.
  const listHome = !!state?.bots.length && teamCan(state, "agents") && state.settings.appearance.homeScreen === "bots";
  const page = listHome && openPage === "Bots" ? "Home" : openPage;
  // The model providers, shared with the pickers and Settings (src/providers.ts); asked again when they change.
  const { providers } = useProviders();
  /** An onboarded person chose Not now on the signed-out welcome; lasts until the app restarts. */
  const [later, setLater] = useState(false);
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
  const migrationPrompt = useMigrationPrompt(state?.profile);
  const firstRunHere = useRef(false);
  if (firstRun) firstRunHere.current = true;
  const [profileId, setProfileId] = useState("");
  const [selectedChat, setChatId] = useState("");
  const savedPrimary = state && primaryKey(state);
  const kept = useSyncExternalStore(onKept, () => savedPrimary ? keptText(savedPrimary) : "");
  const roster = useMemo(() => state && teamCan(state, "agents") ? primaryFirst(state, rowBots(state)) : [],
    [state?.bots, state?.sections, state?.settings.carouselOrder, state?.remote, state?.team]);
  // Resolve Home while rendering, so the first frame and the live subscription both belong
  // to the right chat. An explicit route always wins, including a link received during setup.
  const atHome = page === "Home" && !selectedChat && !profileId;
  const landing = state?.settings.aiSharing && atHome && !welcome && (!migrationPrompt.open || firstRunHere.current)
    ? homeMain(state, roster[0], parseKept(kept)) : undefined;
  const chatId = selectedChat || landing?.chatId || "";
  const wide = useSyncExternalStore(onWidthChange, () => wideWindow.matches);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const splitMenu = !!chatId && wide && !sidebarHidden && !faceMenu;
  // The Face menu offers Pair a phone until this computer has a phone paired (src/face/FaceMenu.tsx).
  const [facePairable, setFacePairable] = useState(false);
  useEffect(() => {
    if ((!faceMenu && !splitMenu) || state?.remote?.using) return setFacePairable(false);
    let live = true;
    api.phoneLink()
      .then((link) => live && setFacePairable(!link.managed && !link.locked && !link.devices.some((d) => (d.kind ?? "phone") === "phone")))
      .catch(() => live && setFacePairable(false));
    return () => { live = false; };
  }, [splitMenu, faceMenu, state?.remote?.using, state?.phones?.revision]);
  const [trail, setTrail] = useState<Trail>();
  /** The chat that was open last: a new channel starts with its bot. */
  const lastChat = useRef("");
  if (chatId) lastChat.current = chatId;
  // Thinking that grows shows only in its own chat (src/hotState.ts, subscribeLive): the
  // window draws again for it only when it is the open chat's. Other pages may show
  // any turn's thinking, and hear of everyone's.
  const liveWatch = page === "Channels" || page === "Home" ? chatId : "*";
  const subscribeLive = useCallback((fn: () => void) => updates.subscribeLive(liveWatch, fn), [updates, liveWatch]);
  useSyncExternalStore(subscribeLive, () => updates.liveVersion(liveWatch));
  /** The space whose page is open (page "Space"). */
  const [spaceId, setSpaceId] = useState("");
  const [spacePanelTarget, setSpacePanelTarget] = useState<{ spaceId: string; panel: string; n: number } | null>(null);
  const pendingSpaceRef = useRef<{ space: string; panel?: string } | null>(null);
  // Defer the main pane's route values so a press answers at once and heavy page content follows in
  // a low-priority commit.
  // When switching between chats, hold the previous thread rendered for up to 150 ms while the
  // target thread commits or hydrates so the viewport never flashes empty/stale for one frame.
  const deferredPage = useDeferredValue(page);
  const pendingChatId = useDeferredValue(chatId);
  const deferredChatId = pendingChatId;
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
  // A project the New chat dialog opens with (a project's Chats); cleared when the dialog closes.
  const [chatProject, setChatProject] = useState<string>();
  useEffect(() => {
    if (modal !== "chat") setChatProject(undefined);
  }, [modal]);
  useLiveConsent(state?.settings.aiSharing);
  /** An agent template from Marketplace › Agents that Create a bot opens filled in from. */
  const [botStart, setBotStart] = useState<MarketAgentTemplate>();
  useEffect(() => {
    if (modal !== "bot") setBotStart(undefined);
  }, [modal]);
  function createBot(template: MarketAgentTemplate) {
    setBotStart(template);
    setModal("bot");
  }
  const [settingsTab, setSettingsTab] = useState("Overview");
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [teamJoinUrl, setTeamJoinUrl] = useState("");
  const [side, setSide] = useState<Record<string, SideAnswer>>({});
  // The bot whose page opens on the setup steps of its Proactive agent (`actions.proactiveSetup`).
  const [setupId, setSetupId] = useState("");
  // A one-shot detail target for a bot's page (such as opening Self-improvement).
  const [botTarget, setBotTarget] = useState<(BotPageTarget & BotPlace) | null>(null);
  const botTargetSeq = useRef(0);
  const botSpot = useRef<BotSpot & { botId: string }>(undefined);
  const [settingsBot, setSettingsBot] = useState("");
  function settings(tab: string, botId = "") {
    // A bot's model, tools, apps and memory are on its own page now, not in Settings.
    const view = botViewFor(tab);
    const bot = view && (state?.bots.find((b) => b.id === botId) ?? state?.bots.find((b) => b.id === chat?.botId) ?? state?.bots[0]);
    if (view && bot) {
      botPage(bot.id, { detail: detailForView(view) });
      return;
    }
    setSettingsTab(tab);
    setSettingsRevision((revision) => revision + 1);
    setSettingsBot(botId);
    setModal("settings");
  }
  const [error, setError] = useState("");
  /** The first run's provider is connected: this computer's access is next (src/DeviceAccess.tsx). */
  const [accessStep, setAccessStep] = useState(false);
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
  // A subagent or teammate worker open as a thread in the chat pane ("child-work-v1"): its id and its parent chat.
  const [worker, setWorker] = useState<{ id: string; chatId: string; threadId?: string }>();
  /** Where Routines opens; `n` remounts the page for each visit. */
  const [routineTarget, setRoutineTarget] = useState<FlowTarget & { n: number }>({ n: 0 });
  /** The channel whose page is open (page "Channel"): a project's id, or a topic channel's. */
  const [channelId, setChannelId] = useState("");
  // What waits on the person, bot by bot (src/shared/faceAttention.ts).
  const queueDay = useInboxDay();
  const dismissals = useDismissals(state, queueDay);
  const attention = useMemo(() => (state ? attentionOf(state, roster, undefined, dismissals.hides) : undefined),
    [queueDay, dismissals.hides, state?.requests, state?.tasks, state?.workflowRuns, state?.chats, state?.runs, state?.board, roster, state?.inboxMembers]);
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
  const fail = (e: unknown) => setError(errorText(e));
  useEffect(() => {
    const off = api.subscribe(receiveSnapshot);
    const offHot = api.subscribeHot?.(receiveHot);
    api.snapshot().then(receiveSnapshot).catch(fail);
    const shortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        settings("Overview");
      }
      const target = e.target as HTMLElement | null;
      // ⌘K / Ctrl+K opens the command palette from anywhere, also from a text field; again closes it.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k" && !e.defaultPrevented && !target?.isContentEditable) {
        e.preventDefault();
        setPalette((shown) => !shown);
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
    const box = dialog.current;
    if (!box || !modal || modal === "settings") return box?.close();
    if (modal === "model") {
      // A popover under the model button in the chat's header; the style's own place without one.
      const button = document.querySelector<HTMLElement>(".face-model")?.getBoundingClientRect();
      box.style.setProperty("--mp-top", button ? Math.round(button.bottom + 6) + "px" : "");
      box.style.setProperty("--mp-right", button ? Math.max(8, Math.round(window.innerWidth - button.right)) + "px" : "");
    }
    box.showModal();
  }, [modal]);
  const chat = targetChatNow;
  const bot = state?.bots.find((b) => b.id === chat?.botId);
  // The open chat's own computer's models and default provider, for its composer's model (the unified
  // view shows chats of several computers; a chat's turn runs on its own).
  const chatHost = listHost(state, chat?.hostId);
  const chatModels = useModelCatalog(chatHost).models;
  const chatProviderDefault = useProviders(chatHost).providers?.find((p) => p.default)?.id;
  useEffect(() => {
    if (!chat || pendingVisit.current?.id !== chat.id || pendingVisit.current.host !== host) return;
    pendingVisit.current = null;
    if (personalChat(chat)) {
      try { localStorage.setItem(visitKey(host, chat.botId), chat.id); } catch { /* storage unavailable */ }
    }
  }, [chat, host]);
  // Some computers don't include an unused Main in the snapshot. Ask once, then let sync
  // supply it. Never navigate in the continuation: a notification or a click may have won.
  const missingMain = landing?.chatId === "" ? landing.botId : undefined;
  const selection = state && inboxSession(state);
  useEffect(() => {
    setSidebarChannel(undefined);
    setSidebarFolds(new Set());
    setEditingOrder(false);
  }, [selection]);
  const [missingFailed, setMissingFailed] = useState("");
  useEffect(() => {
    setMissingFailed("");
    if (!missingMain) return;
    let current = true;
    void api.mainChat(missingMain).then(async id => {
      if (!current) return;
      const next = await api.snapshot();
      if (!current || selection !== inboxSession(next)) return;
      receiveSnapshot(next);
      const bot = next.bots.find(bot => bot.id === missingMain);
      if (!bot || !id || mainOf(next, bot)?.id !== id) setMissingFailed(missingMain);
    }).catch(error => {
      if (current) { setMissingFailed(missingMain); fail(error); }
    });
    return () => { current = false; };
  }, [missingMain, selection]);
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
  const chatVisible = page === "Channels" || page === "Home";
  // The model popover leaves the chat in view.
  const onScreen = chatVisible && chatId && (!modal || modal === "model") ? chatId : null;
  const visibleThread = useRef(onScreen);
  visibleThread.current = onScreen;
  useEffect(() => {
    void api.viewing(onScreen).catch(() => {});
  }, [onScreen]);
  function nav(p: Page, editOrder = false) {
    leave(() => {
      setEditingOrder(editOrder);
      if (p !== "Tasks") setTaskTarget(t => t.create ? { n: 0 } : t);
      setPage(p === "Bots" && listHome ? "Home" : p);
      setChatId("");
      setProfileId("");
      setBotTarget(null);
      setWorker(undefined);
      setTrail(undefined);
      setError("");
    });
  }
  const PAGE_NAMES: Partial<Record<Page, string>> = { Home: "Home", Bots: "Bots", Channels: "Channels", Channel: "Channel" };
  const spotOf = (id: string): BotSpot | undefined => {
    if (botSpot.current?.botId !== id) return undefined;
    const { botId: _, ...spot } = botSpot.current;
    return spot;
  };
  /** Where the person is now, to come back to. Home itself needs no entry: every trail ends there. */
  function here(): Trail | undefined {
    const at = chatId ? state?.chats.find((c) => c.id === chatId) : undefined;
    const who = profileId || (at?.main ? at.botId : "");
    const spot = profileId && !at ? spotOf(profileId) : undefined;
    const label = (spot?.view && VIEW_TITLES[spot.view]) || (page === "Channel" && !at && !profileId && findChannel(channelId, state?.projects ?? [], state?.chats ?? [], state?.bots ?? [])?.title) || (who && state?.bots.find((b) => b.id === who)?.name) || at?.title || (PAGE_NAMES[page] ?? placeLabel(page as Place));
    return atHome ? undefined : { page, chatId: at ? chatId : "", profileId, spot, ...(page === "Channel" && { channelId }), label, from: trail };
  }
  /** The trail for what opens next. Opening something already on the trail goes back to it, so links never build a loop. */
  function trailTo(next: { page: Page; chatId?: string; profileId?: string; channelId?: string }): Trail | undefined {
    const same = (t: Trail) => t.page === next.page && t.chatId === (next.chatId ?? "") && t.profileId === (next.profileId ?? "") && (next.page !== "Channel" || !!next.chatId || !!next.profileId || t.channelId === next.channelId);
    for (let t = here(); t; t = t.from) if (same(t)) return t.from;
    return here();
  }
  /** Opens a place from a link: Back returns to where the link was. The menu and search use nav. */
  function follow(p: Page) {
    const from = trailTo({ page: p });
    nav(p);
    setTrail(from);
  }
  /** Opens a worker as its own thread, over its parent chat. */
  function openWorker(row: ChildWorkRow) {
    leave(() => {
      if (row.chatId !== chatId) open(row.chatId);
      setWorker({ id: row.id, chatId: row.chatId, threadId: row.delegated ? row.threadId : undefined });
      setModal("");
    });
  }
  /** Opens one chat, at a message or request when the link names one. A Main chat always leads back to Home. */
  function open(id: string, messageIndex?: number, place?: ChatPlace, requestId?: string) {
    leave(() => {
      const target = updates.workspace()?.chats.find((c) => c.id === id);
      const destination = place ?? (target?.topicChannel || target?.projectChat ? "Channels" : "Home");
      const from = target?.main ? undefined : trailTo({ page: destination, chatId: id });
      nav(destination);
      setTrail(from);
      pendingVisit.current = { host, id };
      setChatId(id);
      setMessageTarget(Number.isInteger(messageIndex) ? { chatId: id, index: messageIndex! } : null);
      setRequestTarget(requestId ? { host, chatId: id, id: requestId } : undefined);
      setModal("");
      if (target?.unread && teamCan(state!, "agents")) void api.setChatFlags(id, { unread: false }).catch(fail);
    });
  }
  function markChatsRead(ids: string[]) {
    if (!state || !teamCan(state, "agents") || ids.length === 0) return;
    void api.markChatsRead(ids).catch(fail);
  }
  function markBotRead(botId: string, exceptId?: string) {
    if (!state) return;
    markChatsRead(botUnreadChats(state.chats, botId).filter((c) => c.id !== exceptId).map((c) => c.id));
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
      // the project dock. The person still decides whether to send.
      if (visibleThread.current !== chatId) openRef.current(chatId);
    };
    void api.takePrefill().then((p) => p && place(p)).catch(() => {});
    return api.onPrefill(place);
  }, []);
  function routines(target: FlowTarget = {}) {
    leave(() => {
      follow("Routines");
      setRoutineTarget((t) => ({ ...target, n: t.n + 1 }));
    });
  }
  // A starter that suggests Proactive (Chief of Staff, Money manager) opens its setup steps once made, where the computer has them.
  const proactiveTeam = !state?.remote?.using || state.remote.using.capabilities.includes("proactive-team-v1");
  function botPage(id: string, options?: boolean | ({ setup?: boolean } & Omit<BotPlace, "n">)) {
    const { setup, ...place } = typeof options === "object" ? options : { setup: options === true };
    leave(() => {
      const from = trailTo({ page, profileId: id });
      setChatId("");
      setWorker(undefined);
      setModal("");
      setError("");
      setTrail(from);
      setSetupId(setup ? id : "");
      setBotTarget({ botId: id, ...place, n: ++botTargetSeq.current });
      setProfileId(id);
    });
  }
  /** Opens a channel's page. An old project link carries the project's id, which is the channel's. */
  function openChannel(id: string) {
    leave(() => {
      const from = trailTo({ page: "Channel", channelId: id });
      nav("Channel");
      setTrail(from);
      setChannelId(id);
      setModal("");
    });
  }
  /** Opens a channel's conversation. A project gets its own the first time someone asks for it. */
  async function openChannelChat(channel: ChannelView) {
    if (channel.chatId) return open(channel.chatId);
    const id = await api.projectChat!(channel.projectId!);
    receiveSnapshot(await api.snapshot());
    open(id, undefined, "Channels");
  }
  /**
   * Opens what a link to the old Today, Spaces, Tasks or Activity meant: the item on its bot's page, or
   * in its channel (src/shared/botSpace.ts). A list with no item is the primary bot's.
   */
  function openOld(link: OldLink, filter?: TasksTarget["filter"]) {
    if (!state) return;
    const to = placeForOldLink(link, state);
    if (to?.to === "bot") return botPage(to.botId, { view: to.view, item: to.itemId });
    if (to?.to === "space") return openSpace(to.spaceId, to.panel);
    // A channel's own tasks, and a member's shared ones when no bot is shared with them.
    if (to || (link.kind === "tasks" && !link.taskId)) {
      return leave(() => {
        follow("Tasks");
        setTaskTarget((t) => ({ ...(to && { taskId: to.taskId, projectId: to.projectId }), ...(filter && { filter, view: "board" as const }), n: t.n + 1 }));
      });
    }
    if (!state.bots.length) return nav("Home");
    setError("That isn’t here any more, or it isn’t shared with you.");
  }
  /** One task, or a project's tasks. */
  const openTask = (taskId?: string, projectId?: string, filter?: TasksTarget["filter"]) => openOld({ kind: "tasks", taskId, projectId }, filter);
  function wiki(path?: string) {
    leave(() => {
      follow("Wiki");
      setWikiTarget((t) => ({ path, n: t.n + 1 }));
    });
  }
  function openSpace(id: string, panelKey?: string) {
    const source = state?.spaces?.find(s => s.id === id);
    const place = state && placeForOldLink({ kind: "space", id }, state);
    // The person's own Feed, Ideas and Goals are on their bots' pages.
    if (place?.to === "bot") return botPage(place.botId, { view: place.view });
    // A space kept as apps has no page of its own: they are in its bot's Spaces.
    if (source?.apps && !panelKey && !source.standalone && (!source.builtin || source.builtin === "today") && place?.to === "space" && place.botId) return botPage(place.botId, { view: "spaces" });
    const alreadyOpen = page === "Space" && spaceId === id && !chatId && !profileId;
    leave(() => {
      follow("Space");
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
  const openToday = () => openOld({ kind: "today" });
  /** Opens a chat the computer just made, once the window knows it. */
  async function openNew(id: string, place?: ChatPlace) {
    const next = await api.snapshot();
    if (state && inboxSession(state) !== inboxSession(next)) return;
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
    // The message box keeps a mention only while its tag is in the text.
    setDrafts((prev) => ({ ...prev, [id]: mention ? draftWith(mention, text) : text }));
    if (mention) setDraftMentions((prev) => ({ ...prev, [id]: [mention] }));
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composewrap textarea[role=combobox]")?.focus());
  }
  // A model picker outside Settings links to Settings › Model providers (src/providers.ts).
  /** A request without a thread here, such as a node host's job, is answered in the Main of the bot that carries it. */
  const openAlert = useRef((_id: string, _requestId?: string) => {});
  openAlert.current = (id, requestId) => {
    const item = requestId && !state?.chats.some((c) => c.id === id) ? waitingItem((entry) => entry.requestId === requestId) : undefined;
    if (!item) return open(id, undefined, undefined, requestId);
    openAttention(item);
  };
  /** Opens what a notification without a thread is about. */
  const openAlertItem = useRef((_item: NotificationItem) => {});
  openAlertItem.current = (item) => {
    if (item.kind === "todos") return setTodoSheet(true);
    const held = item.kind === "workflow" ? waitingItem((entry) => entry.workflow?.id === item.id) : undefined;
    if (held?.botId) openAttention(held);
    else if (item.kind === "workflow") routines();
    // A goal's letter: that goal, on the page of the bot that keeps it.
    else openOld({ kind: "card", id: item.id });
  };
  /** One item, also when it was put aside: a notification still opens it. */
  function waitingItem(is: (item: DesktopAttention) => boolean) {
    return attention?.all.find(is) ?? attention?.dismissed.find(is);
  }
  function openAttention(item: DesktopAttention) {
    const bot = state?.bots.find((b) => b.id === item.botId);
    if (!bot || !state) return;
    if (item.ref && dismissals.hides(item.ref)) dismissals.restore([item.ref]);
    setAttentionTarget((t) => ({ key: item.key, n: (t?.n ?? 0) + 1 }));
    const main = mainOf(state, bot);
    if (main) open(main.id);
    else void mainChat(bot.id).catch(fail);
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
  // Marketplace opens a flow by its id.
  const flowRef = useRef<(id: string) => void>(() => {});
  flowRef.current = (id) => routines({ id });
  useEffect(() => {
    const show = (e: Event) => flowRef.current((e as CustomEvent<string>).detail);
    window.addEventListener("botkins-open-flow", show);
    return () => window.removeEventListener("botkins-open-flow", show);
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
      // On a first launch the link opens the Join a team step; otherwise Settings › Computers.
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
  async function mainChat(id: string) {
    if (!keepsMain) return newChat(id);
    const key = await api.mainChat(id);
    await openNew(key);
    return key;
  }
  function botChat(b: Bot) {
    leave(() => {
      // Selecting a bot reads only the chat it opens. What waits in its other threads stays unread until it
      // has been shown (src/face/FaceAttention.tsx).
      // Settings › Chat › When you select a bot: "Main chat", when this computer keeps one.
      if (keepsMain && (state?.settings.botTap ?? "main") === "main" && state && teamCan(state, "chats", "create")) {
        void mainChat(b.id).catch(fail);
        return;
      }
      const chats = state?.chats.filter((c) => c.botId === b.id && personalChat(c)) ?? [];
      // Settings › Chat › When you select a bot: "Start a new chat". A new chat nobody wrote in yet
      // is that new chat, so selecting the bot twice makes one, not two; so is one that was archived
      // when it was left. It is taken out of the archive first, also when it is not shown as
      // archived yet: the archiving of a chat just left may still be on its way.
      if (state?.settings.botTap === "new" && teamCan(state, "chats", "create")) {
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
        open(c.id);
      } else {
        if (state && teamCan(state, "chats", "create")) void newThread(b.id).catch(fail);
        else botPage(b.id);
      }
    });
  }
  async function send(key: string, options?: { attachments?: Attachment[]; quote?: string; mentions?: MentionInput[]; promptTags?: string[]; delivery?: "steer" | "queue" | "interrupt" }, onDispatch?: () => void) {
    const fileCount = options?.attachments?.length ?? 0;
    const rawPrompt = withRailSource(drafts.get(key), draftRefs[key], options?.promptTags);
    if (fileCount && /^\/(?:config|settings|theme|login|agents?|resume|new|clear|btw|ask|copy|compact)(?:\s|$)/i.test(rawPrompt)) {
      throw new Error("Send attachments separately from this command.");
    }
    const prompt = rawPrompt || (fileCount === 1 ? "See the attached file." : fileCount > 1 ? "See the attached files." : draftMentions[key]?.length ? RECORDS_ONLY_TEXT : "");
    if (!prompt || prompt === "/" || sending) return;
    // Off: the draft stays, with the line over it. The window's own commands still work.
    if (state?.settings.aiSharing !== "allow" && !/^\/(?:config|settings|theme|login|agents?|resume|new|clear|copy)(?:\s|$)/i.test(prompt)) return;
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
        setPalette(true);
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
      const id = key;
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
        const shown = here && (state?.remote?.using || (here.hostId ?? "local") !== "local") ? await replyForCopy(here) : undefined;
        if (shown) await api.copyText(shown);
        else await api.copyReply(id);
        clear();
        return;
      }
      if (command === "compact") {
        clear();
        onDispatch?.();
        const busyNow = id in (state?.streams ?? {});
        const agent = chat?.projectChat ? messageAgent(chat) : undefined;
        const useSend = Boolean(args.trim() || agent);
        void triggerCompaction(
          id,
          () => (useSend ? api.send(id, prompt, { ...(agent && { agent }) }) : api.compact(id)),
          { busy: busyNow, priorHost: state?.compactions?.[id] },
        );
        return;
      }
      const clientMessageId = crypto.randomUUID();
      if (import.meta.env?.VITE_BOTKINS_TIMING === "1") startAnswerTiming(clientMessageId);
      const message = { role: "user" as const, clientMessageId, text: prompt, time: Date.now(),
        quote: options?.quote, attachments: options?.attachments, mentions: draftMentions[key], promptTags: options?.promptTags,
        ...(chat?.projectChat && { agent: messageAgent(chat) }) };
      const remote = state?.remote?.using;
      const legacy = remote && !remote.capabilities.includes("client-message-id-v1") ? {
        from: chat?.count ?? chat?.messages.length ?? 0,
        queued: new Set((state?.queued?.[id] ?? []).map(q => q.id)),
      } : undefined;
      const savedDraft = drafts.all()[key];
      const savedMentions = draftMentions[key];
      const savedRefs = draftRefs[key];
      clear();
      onDispatch?.();
      try {
        const agent = chat?.projectChat ? messageAgent(chat) : undefined;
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
      if (chat?.projectChat && agentPicks[chat.id]?.model) setAgentPicks((prev) => ({ ...prev, [chat.id]: { ...prev[chat.id], model: undefined } }));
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
  /** The bots that may answer in a project's channel: the ones chosen for it, else all with access to it. */
  function projectAgents(project: Project | undefined) {
    const chosen = project?.channel?.botIds;
    return project ? state!.bots.filter((b) => !b.hidden && canUseProject(state!, b, project) && (!chosen || chosen.includes(b.id))) : [];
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
    // A remote creation can return its ID before the chat list arrives. A held
    // transcript must never use the incoming chat's bot, model or send target.
    if (!chat || chat.id !== key || !bot) return null;
    const target = bot;
    if (chat.hostDispatch) {
      return state?.streams[key] !== undefined
        ? <button className="secondary" onClick={() => void api.stop(key).catch(fail)}>Stop request</button>
        : null;
    }
    const chatPeople = chatMentionPeople(state!, chat);
    const canTyping =
      chatPeople.length > 0 &&
      (!state?.remote?.using || state.remote.using.capabilities.includes("chat-typing-v1"));
    const projectChat = chat.projectChat ? chat : undefined;
    const agent = projectChat ? agentOf(projectChat) : undefined;
    // The coordinator answers on its own model and thinking when the person picks none (desktop/coordinator.mjs).
    const picker = pickerHost(state, chat.hostId);
    const hostDefaults = picker.settings;
    const canPick = picker.online && (projectChat ? picker.access.chat : picker.access.manage &&
      (!picker.access.member || (!!picker.access.memberId && picker.access.memberId === chat.createdBy)));
    const choice = projectChat ? agentPicks[projectChat.id]?.model ?? coordinatorDefault(projectChat, agent) ?? agent?.model ?? hostDefaults?.model
      : chat.model ?? (isRoutineChat(chat) ? hostDefaults?.routineModel : undefined) ?? target.model ?? hostDefaults?.model;
    const topicChannel = !!chat.topicChannel;
    const isGroupChat = topicChannel || (!projectChat && (chat.botIds?.length ?? 0) > 1);
    const chatMembers = isGroupChat
      ? chat.botIds!.map((id) => state!.bots.find((b) => b.id === id)!).filter(Boolean)
      : undefined;
    const chatTeammates = !isGroupChat && !projectChat ? teammatesForBot(state!.bots, target.id, state!.settings.teamwork) : undefined;
    return (
      <>
      {state!.settings.aiSharing !== "allow" && <AIOffLine review={() => settings("Device access")} />}
      <DraftComposer
        key={key}
        drafts={drafts}
        draftKey={key}
        selection={state!.remote?.selection}
        botId={(agent ?? target).id}
        chatId={key}
        listPulls={!!chat.projectId && !memberHost && (!state?.remote?.using || state.remote.using.capabilities.includes("prs-v1"))}
        sourceKey={JSON.stringify([state!.mcpServers, state!.skills, target.skillsOff, target.mcpOff, state!.plugins?.map((p) => [p.id, p.enabled, p.bots])])}
        placeholder={placeholder}
        model={choice ? modelLabel(choice, chatModels, chatProviderDefault) : "Default"}
        modelProvider={choice?.provider ?? chatProviderDefault}
        pickModel={canPick && teamCan(state!, "agents", "manage") && (!memberHost || chat.createdBy === member?.me.memberId) ? () => setModal("model") : undefined}
        busy={state?.streams[key] !== undefined}
        busyDelivery={!teamCan(state!, "chats", "control") && state!.settings.busyDelivery === "interrupt" ? "queue" : state!.settings.busyDelivery ?? "steer"}
        sending={sending}
        above
        change={(value) => setDrafts((prev) => ({ ...prev, [key]: value }))}
        mentions={draftMentions[key]}
        setMentions={(list) => setDraftMentions((prev) => ({ ...prev, [key]: list }))}
        refs={draftRefs[key]}
        setRefs={(list) => setDraftRefs((prev) => ({ ...prev, [key]: list }))}
        send={(options, onDispatch) => send(key, options, onDispatch)}
        stop={teamCan(state!, "chats", "control") ? () => void api.stop(key).catch(fail) : undefined}
        canUpload={teamCan(state!, "chats", "upload")}
        canVoice={teamCan(state!, "chats", "voice")}
        mainChat={!!chat.main && !chat.hostDispatch}
        botName={topicChannel ? chat.title : isGroupChat ? "The group" : (agent ?? target).name}
        botLook={(agent ?? target).look}
        botVoice={(agent ?? target).voice}
        hostId={state!.remote?.unified ? (chat.hostId ?? "local") : undefined}
        asking={state!.requests.some((request) => request.chatId === key && !request.detached)}
        noVoice={!!projectChat}
        agent={projectChat ? (
          <AgentPicker
            bots={projectAgents(state!.projects?.find((p) => p.id === projectChat.projectId))}
            value={agent}
            coordinatorId={state!.projects?.find((p) => p.id === projectChat.projectId)?.coordinator?.botId}
            pick={(botId) => setAgentPicks((prev) => ({ ...prev, [projectChat.id]: { ...prev[projectChat.id], botId, model: undefined } }))}
          />
        ) : undefined}
        members={chatMembers}
        topicChannel={topicChannel}
        teammates={chatTeammates?.length ? chatTeammates : undefined}
        people={chatPeople.length ? chatPeople : undefined}
        onTyping={canTyping ? (active) => void api["link.chat.typing"](key, active).catch(() => {}) : undefined}
      />
      </>
    );
  }
  useEffect(() => {
    if (welcome) setModal("");
  }, [welcome]);
  // The phone already opened the first chat there. Home resolves it like any other launch.
  const phoneDone = useRef(false);
  useEffect(() => {
    if (!phoneFinished || phoneDone.current) return;
    phoneDone.current = true;
    void api.setPreferences({ onboarded: true }).catch(() => { phoneDone.current = false; });
  }, [phoneFinished]);
  // With Spaces, Today is a space; without them (another computer, an older Botkins) there are no space pages.
  const spaces = !!state && hasSpaces(state);
  const appSource = spacePanelTarget?.spaceId === spaceId && state?.spaces?.find(s => s.apps?.some(app => app.id === spacePanelTarget.panel));
  const openedSpace = page === "Space" ? appSource || state?.spaces?.find((s) => s.id === spaceId) : undefined;
  const hadSpace = useRef("");
  useEffect(() => {
    if (!state) return;
    if (!spaces && page === "Space") return nav("Home");
    if (openedSpace) hadSpace.current = openedSpace.id;
    // The open space went away (deleted, or no longer shared): go to the first pinned one.
    else if (page === "Space" && hadSpace.current === spaceId) {
      hadSpace.current = "";
      const first = state.spaces?.find((s) => s.pinned && s.id !== spaceId);
      if (first) openSpace(first.id);
      else nav("Home");
    }
  }, [spaces, page, spaceId, !!openedSpace]);
  // Goals > Following up: send changes queued on this device to their own host once it is back.
  useFollowingSync(state);
  // The actions the pages call, each one function for the life of the window (it calls the newest
  // code), so the rows that hold them are not drawn again on every change (src/stable.ts).
  const actions = useStableFunctions<PageActions>({
    open: (id) => open(id),
    botChat: (b) => botChat(b),
    markBotRead: (id) => markBotRead(id),
    mainChat: id => void mainChat(id).catch(fail),
    addBot: () => setModal("bot"),
    newChat: () => setModal("chat"),
    newChatIn: (projectId) => {
      setChatProject(projectId);
      setModal("chat");
    },
    newChatWith: (id) => void newThread(id).catch(fail),
    botPage: (id) => botPage(id),
    proactiveSetup: (id) => botPage(id, true),
    capabilities: (id) => settings("Capabilities", id),
    fail: (e) => fail(e),
  });
  const workerOpen = useStableFunctions({ openWorker: (row: ChildWorkRow) => openWorker(row) }).openWorker;
  // A person in their first run was offered a profile on that very screen. The prompt for an
  // installation that already has bots would otherwise take the window the moment the first bot is
  // made, before its chat: it waits for another launch, and nothing about the profile is decided here.
  if (!state) return <main>{error ? error : <LoadingGrid launch delay={0} label="Opening Botkins" caption="Opening Botkins…" />}</main>;
  // Before anything else, once: may AI providers receive what this person shares? What the launch was for
  // (a notification, a link) is already set behind it and shows as soon as it is answered.
  if (!state.settings.aiSharing) return <AIConsent />;
  if (migrationPrompt.open && !firstRunHere.current) return <ProfileMigrationPrompt state={state} onDismiss={migrationPrompt.dismiss} />;
  // The first run is four steps on one screen (src/FirstRun.tsx): a model provider, this computer's
  // access, the first bot, then Home. The other ways to use Botkins here are links at its foot, open until the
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
  if (firstRun && accessStep) return <AccessStep finish={() => api.setPreferences({ onboarded: true })} other={setSetupPath} />;
  if (welcome)
    return (
      <Welcome
        onboarded={onboarded}
        finish={async () => (firstRun ? setAccessStep(true) : void (await api.setPreferences({ onboarded: true })))}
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
          receiveSnapshot(await api.snapshot());
          if (id && after?.setUp && proactiveTeam) return botPage(id, true);
          // Setup ends in the primary bot’s Main chat.
          nav("Home");
        }}
      />
    );
  const stream = state.streams[chatId];
  const chatIds = chatIdsOf(state.chats);
  // A request is answered with the bot that carries it. The bar asks the ones no bot here carries.
  const hostRequests = uncarried(state.requests, attention?.all ?? [], (id) => chatIds.has(id), chatId, attention?.dismissed);
  const hostAsk = hostRequests[0] && attention?.all.find((item) => item.requestId === hostRequests[0].id);
  const hostDismissed = attention?.dismissedFor("").filter((item) => item.request) ?? [];
  const deferredChat = chatSwitching ? switchHold.shown : (targetChatDeferred ?? targetChatNow);
  const deferredBot = deferredChat ? state.bots.find((b) => b.id === deferredChat.botId) : undefined;
  const messagePlaceholder = deferredChat?.topicChannel
    ? "Message " + deferredChat.title + "…"
    : (deferredChat?.botIds?.length ?? 0) > 1 ? "Message the group… Type @ to ask one bot" : "Message " + deferredBot?.name + "…";
  // A chat opened from a project shows in the project's workspace: its threads, the chat, its context ("project-chat-v1").
  const deferredProfileBot = state.bots.find((b) => b.id === deferredProfileId);
  const deferredOpenedSpace = deferredPage === "Space" ? state.spaces?.find((s) => s.id === deferredSpaceId) : undefined;
  const teamRequests = !state.remote?.using && state.team && "requests" in state.team ? state.team.requests.length : 0;
  const providerCliUpdates = !state.remote?.using ? (state.providers?.cliUpdates?.filter((u) => u.updateAvailable).length ?? 0) : 0;
  const settingsBadge = teamRequests + providerCliUpdates;
  const member = memberTeam(state);
  const memberHost = !!member || state.remote?.using?.member === true;
  const canViewAgents = teamCan(state, "agents");
  const canCreateBot = teamCan(state, "agents", "create");
  const canChat = teamCan(state, "agents", "chat");
  const canStart = teamCan(state, "chats", "create");

  const faceDark = () => document.documentElement.dataset.mode === "dark";
  const faceColorsOf = (b: Bot) => faceColors(lookOf(b), colorOf(b));
  // The model's family mark at the header's trailing edge; pressing it sets this chat's model.
  const faceMark = (c: Chat, b: Bot) => {
    const agent = c.projectChat ? agentOf(c) ?? b : b;
    const choice = (c.projectChat ? agentPicks[c.id]?.model : c.model) ?? chatDefault(state.settings, c.projectChat ? undefined : c, agent);
    const name = modelName(choice, chatModels, chatProviderDefault);
    const maker = modelMaker(choice.model, choice.provider) ?? modelMaker(name);
    // A maker without a mark of its own is named in words.
    const label = "Model: " + modelLabel(choice, chatModels, chatProviderDefault) + (maker && !maker.mark ? ", made by " + maker.name : "");
    const icon = <ModelMark model={choice.model} name={name} provider={choice.provider} size={20} />;
    return teamCan(state, "agents", "manage")
      ? <button type="button" className="face-round face-model" aria-label={label} title={label} onClick={() => setModal("model")}>{icon}</button>
      : <span className="face-round face-model" role="img" aria-label={label} title={label}>{icon}</span>;
  };
  // Back unwinds one step of the trail; at its end it is Home.
  const goBack = () => leave(() => {
    if (!trail) return nav("Home");
    nav(trail.page);
    setProfileId(trail.profileId);
    if (trail.profileId && trail.spot?.view) setBotTarget({ botId: trail.profileId, ...trail.spot, n: ++botTargetSeq.current });
    setChatId(trail.chatId);
    if (trail.channelId) setChannelId(trail.channelId);
    setMessageTarget(null);
    setTrail(trail.from);
  });
  const backTo = trail?.label ?? "Home";
  const spacePlace = deferredOpenedSpace && placeForOldLink({ kind: "space", id: deferredOpenedSpace.id }, state);
  const spaceBot = spacePlace && "botId" in spacePlace ? state.bots.find((b) => b.id === spacePlace.botId) : undefined;
  const faceEntry = (b: Bot, now: number): FaceEntry => {
    const activity = botActivity(state, b.id) as FaceActivity;
    const last = state.chats.reduce((t, c) => (c.botId === b.id && c.time > t ? c.time : t), 0) || undefined;
    const { status, pose } = attentionStatus(activity, countAttention(attention?.attentionFor(b.id) ?? []), last, now);
    return { bot: b, colors: faceColorsOf(b), status, pose: pose as AvatarState };
  };
  // A band always opens Main, whatever "When you select a bot" says and whichever thread is waiting: Main
  // lists what waits elsewhere. Opening it reads nothing but Main itself.
  const faceMain = (b: Bot) => leave(() => {
    const held = mainOf(state, b);
    if (held) open(held.id);
    else if (keepsMain && canStart) void mainChat(b.id).catch(fail);
    else botChat(b);
  });
  const faceWaiting = (b: Bot, mainId?: string, close?: () => void) => {
    const items = elsewhere(attention?.attentionFor(b.id) ?? [], mainId);
    const others = mainId ? waitingBots((id) => attention?.attentionFor(id) ?? [], roster, b.id).map(({ botId, count }) => ({ bot: state.bots.find((x) => x.id === botId)!, count })) : [];
    // With nothing else to list, Main's panel keeps only Undo. The profile has Restore dismissed.
    const aside = elsewhere(attention?.dismissedFor(b.id) ?? [], mainId).filter((item) => !mainId || items.length > 0 || others.length > 0 || dismissals.undo.includes(item.ref ?? ""));
    if (!items.length && !others.length && !aside.length) return undefined;
    const go = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { setFaceProfile(null); close?.(); run(...args); };
    return <FaceAttention key={b.id} state={state} bot={b} colors={faceColorsOf(b)} items={items} dismissed={aside} dismissals={dismissals} others={others} openBot={go(faceMain)} fail={fail}
      openThread={go((id, at, requestId) => open(id, at, undefined, requestId))} openTask={go((id) => openTask(id))}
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
    if (!deferredBot || !listHome && state.settings.appearance.homeScreen !== "faces") return nav("Home");
    const b = deferredBot;
    // The list has no band to fly to: its row gets the focus.
    const from = listHome ? null : document.querySelector<HTMLElement>(".face-chat [data-face-anchor] .bot-avatar");
    const colors = faceColorsOf(b);
    if (from) flyHome({ from, fill: colors.fill, wash: faceDark() ? colors.washDark : colors.wash,
      band: () => document.querySelector<HTMLElement>(`[data-face-band="${CSS.escape(b.id)}"]`) });
    setFaceReturn((r) => ({ botId: b.id, n: (r?.n ?? 0) + 1 }));
    nav("Home");
  };
  const faceFrame = { menu: (trigger: HTMLElement) => setFaceMenu({ trigger }), back: { label: backTo, go: goBack } };
  const menuButton = <button type="button" className="face-round face-menu-button" aria-label="Menu" title={splitMenu ? "Hide sidebar" : "Menu"}
    aria-haspopup={wide ? undefined : "dialog"} aria-expanded={splitMenu || !!faceMenu}
    onClick={(e) => wide ? setSidebarHidden(!sidebarHidden) : setFaceMenu({ trigger: e.currentTarget })}><PanelLeft size={20} aria-hidden="true" /></button>;
  const placeAllowed = (place: string): boolean => {
    // The Market adds apps, bots and skills: whoever may manage plugins sees it.
    if (place === "Market") return teamCan(state, "plugins") || teamCan(state, "skills") || teamCan(state, "mcp") || teamCan(state, "agents", "create");
    // With Spaces, Today is a space, not a place.
    if (place === "Today" && spaces) return false;
    if (place === "AllSpaces") return spaces && (!memberHost || teamCan(state, "today"));
    if (!memberHost) return true;
    if (place === "Channels") return teamCan(state, "chats") || teamCan(state, "projects");
    if (place === "Today") return teamCan(state, "today");
    if (place === "Activity") return teamCan(state, "chats");
    if (place === "Routines") return teamCan(state, "routines") || teamCan(state, "workflows");
    if (place === "Tasks") return teamCan(state, "tasks");
    if (place === "Wiki") return teamCan(state, "wiki");
    return false;
  };
  // What the command palette searches. Only built while it is open, so a closed palette costs nothing.
  const paletteSource: PaletteSource | null = palette
    ? {
        bots: canViewAgents ? state.bots : [],
        chats: state.chats.map((c) => ({ id: c.id, title: c.title, botId: c.botId, archived: c.archived, time: c.time, routine: isRoutineChat(c), main: c.main, from: c.loaded?.from, messages: c.messages })),
        projects: memberHost ? [] : state.projects?.map((p) => ({ id: p.id, name: p.name })),
        places: [
          ...(canViewAgents ? [{ id: "Bots", title: "Bots" }] : []),
          ...(placeAllowed("Channels") ? [{ id: "Channels", title: "Channels" }] : []),
          ...PLACES.filter(placeAllowed).map((p) => ({ id: p, title: placeLabel(p) })),
          { id: "Settings", title: "Settings" },
          // They belong to no bot, and Home may show none to open them from.
          ...(canViewAgents ? [{ id: "todos", title: "My to-dos" }] : []),
        ],
        start: canStart ? SEARCH_ACTIONS : [],
        // The sections a team member may not open are left to Settings itself, which says so there.
        settings: memberHost ? [] : Object.entries(SECTION_TEXT).map(([id, section]) => ({ tab: id, title: section.label, words: [section.about, section.words].filter(Boolean).join(" ") })),
      }
    : null;
  const pickFromPalette = (item: PaletteItem) => {
    if (item.kind === "thread" || item.kind === "routine" || item.kind === "message") {
      open(item.target, item.messageIndex);
    } else if (item.kind === "bot") {
      const b = state.bots.find((x) => x.id === item.target);
      if (b) botChat(b);
    } else if (item.kind === "project") openChannel(item.target);
    else if (item.kind === "place") goPlace(item.target);
    else if (item.kind === "setting") settings(item.target);
  };
  // "@bot prompt" in the palette: a new thread with that bot, the prompt sent at once.
  const paletteThread = (botId: string, prompt: string) =>
    void (async () => {
      const id = await newThread(botId);
      const tz = state?.remote?.using?.member !== true ? detectClientTimeZone() : undefined;
      await api.send(id, prompt, tz ? { tz } : undefined);
    })().catch(fail);
  wikiRef.current = () => wiki();
  /** The menu's and search's places. Each starts over from Home, so Back leads there. */
  const goPlace = (id: string) => {
    if (id === "Settings") return settings("Overview");
    if (id === "todos") return setTodoSheet(true);
    if (id === "new-chat") return setModal("chat");
    if (id === "new-group") return setModal("group");
    leave(() => {
      if (id === "Wiki") wiki();
      else if (id === "Routines") routines();
      else if (id === "Today") openToday();
      else if (id === "AllSpaces") openOld({ kind: "spaces" });
      else if (id === "Tasks") openTask();
      else if (id === "Activity") openOld({ kind: "activity" });
      else nav(id as Page);
      setTrail(undefined);
    });
  };
  const work: WorkNav = {
    member: memberHost,
    workflows: teamCan(state, "workflows"),
    routines: teamCan(state, "routines"),
    tasks: () => openTask(),
  };
  // The worker open in the chat pane, while it is still in the list and its chat is the one open.
  // The model for the open chat, in the dialog below.
  const modelSheet = () => {
    if (!chat) return null;
    if (chat.projectChat) {
      const agent = agentOf(chat);
      return (
        <ModelPicker
          key={chat.id + (agent?.id ?? "")}
          scope="message"
          id={chat.id}
          value={agentPicks[chat.id]?.model}
          inherited={chatDefault(state.settings, undefined, agent)}
          coordinator={coordinatorDefault(chat, agent)}
          bot={agent}
          hostId={listHost(state, chat.hostId)}
          onChange={(model) => setAgentPicks((prev) => ({ ...prev, [chat.id]: { ...prev[chat.id], botId: prev[chat.id]?.botId ?? agent?.id, model } }))}
          done={() => setModal("")}
          openProviders={() => settings("Account")}
        />
      );
    }
    return bot && (
      <ModelPicker
        key={chat.id}
        scope="chat"
        id={chat.id}
        value={chat.model}
        speedSettings={!state.remote?.using || state.remote.using.capabilities.includes("fast-mode-v1") ? { value: chat.fastMode, inherited: bot.fastMode ?? state.settings.fastMode } : undefined}
        inherited={chatDefault(state.settings, chat, bot)}
        bot={bot}
        hostId={listHost(state, chat.hostId)}
        done={() => setModal("")}
        openProviders={() => settings("Account")}
      />
    );
  };
  const openWorkerRow = worker && worker.chatId === chatId && showsWorkers(state) ? workerForThread(state.childWork, worker.chatId, worker.id, worker.threadId) : undefined;
  const chatProps = {
    quotes, setQuotes,
    discussAlert: async (botId: string, text: string) => {
      const id = await newThread(botId);
      setQuotes(prev => ({ ...prev, [`${host}:${id}`]: text.trim().slice(0, 1200) }));
    },
  };
  // The bare center of Home when there is no team to show: what happened, and a way on.
  const emptyHome = () => {
    if (memberHost && !state.bots.length) return (
      <>
        <strong>No bots are shared with you</strong>
        <span>{member?.me.role.name ?? "Team member"}</span>
        {(["Channels", "Tasks", "Wiki"] as const).filter(placeAllowed).map((p) => <button type="button" className="face-pill" key={p} onClick={() => goPlace(p)}>{p}</button>)}
        <button type="button" className="face-pill" onClick={() => settings("Team")}>Your access</button>
      </>
    );
    if (isNodeHost && state.nodeHost) return (
      <>
        <strong>{state.nodeHost.name} · {state.nodeHost.paused ? "Paused" : "Online"}</strong>
        <span>
          Node host with {state.nodeHost.sharedProjects.length} shared {state.nodeHost.sharedProjects.length === 1 ? "folder" : "folders"}
          {state.nodeHost.lastCompleted ? ` · Last request: ${state.nodeHost.lastCompleted.sourceBotName} (${state.nodeHost.lastCompleted.status})` : ""}
        </span>
        <button type="button" className="face-pill" data-primary="" onClick={() => settings("Node host")}>Manage Node host</button>
      </>
    );
    return (
      <>
        <strong>{state.bots.length ? "Your bots are hidden" : (state.remote?.using?.name ?? "This computer") + " has no bots yet"}</strong>
        {state.bots.length > 0 && canViewAgents && <button type="button" className="face-pill" data-primary="" onClick={() => nav("Bots")}>Show bots</button>}
        {!state.bots.length && canCreateBot && <button type="button" className="face-pill" data-primary="" onClick={actions.addBot}><UserPlus size={17} aria-hidden="true" />New bot</button>}
      </>
    );
  };
  const inChannel = (c: Chat) => !!(c.topicChannel || c.projectChat);
  /** Who a chat's color comes from: its bot, or the Lead of a channel. */
  const chatColors = (c: Chat, b: Bot) => {
    const channel = inChannel(c) && findChannel(c.id, state.projects ?? [], state.chats, state.bots);
    return (channel && channelColors(state, channel)) || faceColorsOf(b);
  };
  /** One chat with its header, transcript and composer. A channel's header and menu lead to the channel's page. */
  const chatView = (c: Chat, b: Bot) => (
    <ChatView
      {...chatProps}
      workspace={host}
      faceHead={{
        menu: menuButton,
        // Main keeps the call beside dictation, with its checks and notes.
        mark: <>{!c.main && canChat && !c.hostDispatch && teamCan(state, "chats", "voice") && <CallButton chatId={c.id} botName={b.name} />}{faceMark(c, b)}</>,
        profile: (from) => inChannel(c) ? openChannel(c.id) : setFaceProfile({ botId: b.id, from: "chat", trigger: from }),
        waiting: c.main ? {
          count: waitingCount(elsewhere(attention?.attentionFor(b.id) ?? [], c.id), waitingBots((id) => attention?.attentionFor(id) ?? [], roster, b.id), state.settings.notifications?.routines !== false),
          list: (close) => faceWaiting(b, c.id, close), asked: attentionTarget?.n,
        } : undefined,
      }}
      updates={updates}
      completions={completionByHost.get(host)!}
      onScreen={onScreen === c.id}
      state={state}
      chat={c}
      goalAgent={c.projectChat ? messageAgent(c) : undefined}
      pending={pending}
      bot={b}
      threads={() => inChannel(c) ? openChannel(c.id) : botPage(b.id, { view: "threads" })}
      backTo={c.main ? undefined : backTo}
      back={c.main ? faceGoHome : goBack}
      botSettings={() => settings("Bot")}
      prefill={prefill}
      pickModel={() => setModal("model")}
      side={side[c.id]}
      dismissSide={() =>
        setSide((p) => {
          const v = { ...p };
          delete v[c.id];
          return v;
        })
      }
      composer={canChat ? composer(c.id, c.projectChat ? "Message the channel…" : c.main ? "Ask " + b.name + "…" : messagePlaceholder) : null}
      openChat={(id, index) => open(id, index)}
      openFreshChat={(id) => openNew(id)}
      messageTarget={messageTarget?.chatId === c.id ? messageTarget : undefined}
      openProject={openChannel}
      openTask={(taskId) => openTask(taskId)}
      openWiki={(path) => wiki(path)}
      openToday={openToday}
      openSpace={openSpace}
      openRoutines={routines}
      openBot={() => botPage(b.id)}
      newThread={canStart ? () => void newThread(b.id).catch(fail) : undefined}
    />
  );
  /** The open place. A page whose layout fills the window takes `fill`. */
  const pageView = () => {
    if (deferredPage === "Bots" || (deferredPage === "Home" && listHome)) return (
      <BotsPage state={state} actions={actions} editing={editingOrder} setEditing={setEditingOrder} entry={(b) => faceEntry(b, Date.now())} open={faceMain} manage={(b, trigger) => setFaceProfile({ botId: b.id, from: "home", trigger })}
        {...(deferredPage === "Home" && { home: true, focusBot: faceReturn?.botId, focusKey: faceReturn?.n })} />
    );
    if (deferredPage === "Home" && missingMain && missingFailed !== missingMain)
      return <FacePage title="Home" quiet back={false}><LoadingGrid label="Opening Main chat" /></FacePage>;
    if (deferredPage === "Home") return roster.length ? (
      <FaceHome
        entries={roster.map((b) => faceEntry(b, Date.now()))}
        open={faceOpen}
        profile={(b, face) => {
          setFaceProfile({ botId: b.id, from: "home", trigger: face.closest<HTMLElement>("[data-face-band]") });
          flyToProfile(face, () => document.querySelector<HTMLElement>("[data-face-profile-art] .bot-avatar"));
        }}
        menu={(trigger) => setFaceMenu({ trigger })}
        focusBot={faceReturn?.botId}
        focusKey={faceReturn?.n}
      />
    ) : <FacePage title="Home" back={false} quiet><div className="face-page-empty">{emptyHome()}</div></FacePage>;
    if (deferredPage === "Channels") return (
      <ChannelsPage key={inboxSession(state)} state={state} active={state.chats.find((c) => c.id === lastChat.current)?.botId}
        open={(channel) => channel.chatId ? open(channel.chatId) : openChannel(channel.id)} created={(id) => openNew(id, "Channels")} />
    );
    if (deferredPage === "Channel") return (
      <ChannelPage key={host + ":" + channelId} state={state} channelId={channelId} actions={actions} work={work} back={goBack} backLabel={backTo}
        openChat={(id, index) => open(id, index)} openMain={(channel) => void openChannelChat(channel).catch(fail)}
        openTask={(taskId, projectId) => openTask(taskId, projectId)} openWiki={(path) => wiki(path)} openSpace={openSpace}
        openNew={(id) => void openNew(id).catch(fail)} fail={fail} />
    );
    if (deferredPage === "Routines") return (
      <FlowsPage key={routineTarget.n} state={state} actions={actions} initial={routineTarget} openToday={openToday} />
    );
    if (deferredPage === "Market") return <MarketPage state={state} bots={state.bots} createBot={createBot} />;
    if (deferredPage === "Wiki") return (
      <FacePage title="Wiki" fill quiet>
        {memberHost ? (
          <TeamWiki key={host + ":" + member?.me.memberId + ":" + teamCan(state, "wiki") + ":" + teamCan(state, "wiki", "manage") + JSON.stringify(member?.me.role.pages)} state={state} />
        ) : (
          <WikiPage
            key={wikiTarget.n}
            state={state}
            target={wikiTarget}
            openProject={openChannel}
            startChat={(text, wikiPage) => void wikiChat(text, wikiPage).catch(fail)}
            guard={(ask) => (leaveGuard.current = ask)}
          />
        )}
      </FacePage>
    );
    if (deferredPage === "Space") return deferredOpenedSpace ? (
        <SpacePage
          key={host + ":" + (spacePanelTarget?.panel && deferredOpenedSpace.apps ? spacePanelTarget.spaceId + ":" + spacePanelTarget.panel : deferredOpenedSpace.id)}
          state={state}
          space={deferredOpenedSpace}
          openApp={openSpace}
          back={goBack}
          accent={spaceBot && faceColorsOf(spaceBot)}
          focusPanel={spacePanelTarget?.spaceId === deferredOpenedSpace.id ? { key: spacePanelTarget.panel, n: spacePanelTarget.n } : undefined}
          open={(id) => open(id)}
          openNew={(id) => void openNew(id).catch(fail)}
          openProject={openChannel}
          boardChat={boardChat}
          removed={() => {
            hadSpace.current = "";
            goBack();
          }}
          fail={fail}
        />
    ) : <FacePage title="Space"><p>This space isn’t available.</p></FacePage>;
    if (deferredPage === "Usage") return (
      <FacePage title="Usage">
        {memberHost ? <p>Usage belongs to the owner of this computer.</p> : <Usage runCount={state.runs.length} openChat={(id) => open(id)} canRedeemResetCredits={canRedeemBankedResets(state)} />}
      </FacePage>
    );
    if (memberHost && deferredPage === "Tasks") return (
      <FacePage title={deferredPage}><div className="face-parts"><TeamWork key={host + ":" + member?.me.memberId + ":" + taskTarget.n} tab={deferredPage} state={state} projectId={taskTarget.projectId} openChat={(id) => open(id)} /></div></FacePage>
    );
    return <FacePage title="Tasks" wide><div className="face-parts"><TasksPage state={state} target={taskTarget} openChat={(id) => open(id)} fail={fail} /></div></FacePage>;
  };
  const menu = (splitMenu || faceMenu) && (
    <FaceMenu key={selection} folded={sidebarFolds} setFolded={setSidebarFolds} actions={actions} editOrder={() => nav("Bots", true)} openChannel={openChannel}
      channelForm={channel => setSidebarChannel({ session: inboxSession(state), channel })}
      places={{
        ...(canViewAgents && { Bots: () => (listHome ? faceGoHome() : goPlace("Bots")) }),
        ...(placeAllowed("Channels") && { Channels: () => goPlace("Channels") }),
        ...(placeAllowed("Routines") && { Flows: () => goPlace("Routines") }),
        ...(placeAllowed("Market") && { Marketplace: () => goPlace("Market") }),
        Settings: () => settings("Overview"),
      } satisfies Partial<Record<FacePlace, () => void>>}
      notes={settingsBadge ? { Settings: settingsBadge } : undefined}
      search={() => setPalette(true)}
      home={listHome || atHome ? undefined : () => nav("Home")}
      pair={facePairable ? () => settings("phone:pair") : undefined}
      state={state}
      inline={splitMenu}
      roster={roster}
      waiting={id => attention?.attentionFor(id).length ?? 0}
      selected={deferredChat}
      openBot={faceMain}
      create={canCreateBot ? actions.addBot : undefined}
      apps={placeAllowed("Market") && teamCan(state, "mcp") ? () => settings("Connect apps") : undefined}
      close={splitMenu ? () => setSidebarHidden(true) : () => setFaceMenu(null)}
      returnFocus={faceMenu?.trigger}
    />
  );
  return (
    <AvatarAnimations enabled={state.settings.appearance.avatarAnimations !== false}>
    <ModelPickerState.Provider value={state}>
    <ThinkingAppearance.Provider value={state.settings.appearance}>
    <OpenWorkerChat.Provider value={workerOpen}>
    <BackdropLayer backdrop={backdropOf(state.settings.appearance.backdrop)} />
    <div data-page={deferredProfileBot ? "Profile" : deferredChat ? "Chat" : deferredPage} className="shell" inert={modal === "settings"}>
      {splitMenu && menu}
      <main>
        {!hostDown && <HostBanner state={state} pairAgain={() => settings("Computers")} />}
        {modal !== "settings" && <LocalDevice state={state} openProfile={() => settings("Profile")} />}
        {(hostRequests.length > 0 || hostDismissed.length > 0) && (
          <div className="shell-request">
            {hostRequests.length > 0 && <div className="shell-ask">
              <RequestPanel
                key={hostRequests[0].id}
                req={hostRequests[0]}
                count={hostRequests.length}
                bot={hostRequests[0].sourceBotName || state.bots.find((b) => b.id === hostRequests[0].botId)?.name || state.nodeHost?.name || "Node host"}
              />
              {hostAsk && <DismissButton item={hostAsk} title="this request" by={dismissals} />}
            </div>}
            <Dismissed items={hostDismissed} by={dismissals} undoOnly={deferredPage !== "Home" || !!deferredChat || !!deferredProfileBot} />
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
        <FaceFrame.Provider value={faceFrame}>
        <ScreenGuard place={[host, deferredPage, deferredChat?.id, openWorkerRow?.id, deferredProfileBot?.id].join(":")} home={faceGoHome}>
        {hostDown ? (
          <FacePage title={using.name} back={false} fill quiet>
            <HostUnreachable state={state} pairAgain={() => settings("Computers")} />
          </FacePage>
        ) : mainPending ? (
          <div className="content">
            <LoadingGrid label="Loading" />
          </div>
        ) : deferredChat && deferredBot && openWorkerRow?.chatId === deferredChat.id ? (
          <div className="chat-with-list face-chat" style={faceVars(faceColorsOf(state.bots.find((b) => b.id === openWorkerRow.workerBotId) ?? deferredBot))}>
            <WorkerChat key={openWorkerRow.threadId ?? openWorkerRow.id} state={state} row={openWorkerRow} menu={menuButton} back={() => setWorker(undefined)} open={openWorker} />
          </div>
        ) : deferredChat && deferredBot ? (
          <div className="chat-with-list face-chat" data-home={!!landing && deferredChat.id === landing.chatId || undefined} style={faceVars(chatColors(deferredChat, deferredBot))}>
            <FaceEscape home={deferredChat.main ? faceGoHome : goBack} />
            {chatView(deferredChat, deferredBot)}
          </div>
        ) : deferredProfileBot ? (
          <BotProfile
            key={deferredProfileBot.id}
            state={state}
            bot={deferredProfileBot}
            actions={actions}
            removed={() => nav("Bots")}
            proactiveSetup={setupId === deferredProfileBot.id}
            place={botTarget?.botId === deferredProfileBot.id ? botTarget : undefined}
            moved={(at) => { botSpot.current = { botId: deferredProfileBot.id, ...at }; }}
            routines={routines}
            status={faceEntry(deferredProfileBot, Date.now()).status}
            waiting={{ count: attention?.attentionFor(deferredProfileBot.id).length ?? 0, aside: !!attention?.dismissedFor(deferredProfileBot.id).length, list: faceWaiting(deferredProfileBot) }}
            openSpace={openSpace}
            openNew={(id) => void openNew(id).catch(fail)}
            openWorker={openWorker}
            openCard={(id) => openOld({ kind: "card", id })}
            boardChat={boardChat}
            requestPanel={async (botId, text) => {
              const id = await newChat(botId);
              await api.send(id, "/today-panel " + text);
            }}
          />
        ) : pageView()}
        </ScreenGuard>
        </FaceFrame.Provider>
      </main>
      {!hostDown && canViewAgents && <PrimaryNotice key={primaryKey(state)} storageKey={primaryKey(state)} state={state} show={!deferredChat && !deferredProfileBot && (deferredPage === "Home" || deferredPage === "Bots")} fail={fail} />}
      {/* An open app is a modal dialog, so the menu it opens is drawn inside it. */}
      {faceMenu && createPortal(menu, faceMenu.trigger?.closest("dialog[open]") ?? document.body)}
      {sidebarChannel && sidebarChannel.session === selection && <ChannelForm state={state} channel={sidebarChannel.channel}
        active={deferredChat?.botId} close={() => setSidebarChannel(undefined)} created={id => openNew(id, "Channels")} />}
      {faceProfile && (() => {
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
            todos={roster[0]?.id === b.id ? () => { close(); setTodoSheet(true); } : undefined}
            edit={canViewAgents ? () => { close(); botPage(b.id, { view: "edit" }); } : undefined}
            space={canViewAgents ? () => { close(); botPage(b.id); } : undefined}
            defaults={teamCan(state, "agents", "manage") ? () => { close(); settings("Bot", b.id); } : undefined}
            activity={placeAllowed("Activity") ? () => { close(); botPage(b.id, { view: "activity" }); } : undefined}
          />
        );
      })()}
      {todoSheet && <TodoSheet state={state} close={() => setTodoSheet(false)} />}
      {paletteSource && (
        <CommandPalette open={palette} close={() => setPalette(false)} source={paletteSource} chats={state.chats} bots={state.bots} pick={pickFromPalette} startThread={canChat ? paletteThread : undefined} />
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
        {modal !== "settings" && modal !== "model" && <div className="sectionhead">
          <h2>
            {modal === "bot"
              ? "New bot"
              : modal === "group" ? "New group chat"
              : modal === "chat"
                ? chatProject
                  ? "New chat in " + (state.projects?.find((p) => p.id === chatProject)?.name ?? "project")
                  : "New chat"
                : ""}
          </h2>
          <button aria-label="Close dialog" onClick={requestDialogClose}>
            <X size={19} />
          </button>
        </div>}
        {modal === "model" && modelSheet()}
        {(modal === "chat" || modal === "group") && canStart && (
          <NewChat
            key={inboxSession(state)}
            state={state}
            groupOnly={modal === "group"}
            project={chatProject}
            fail={fail}
            open={(id) => openNew(id)}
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
              else await mainChat(id);
            }}
          />
        )}
      </dialog>
    </div>
    <PdfStudioHost using={host} />
    <MarkdownFileHost key={JSON.stringify([host, state.remote?.selection])} state={state} />
    {/* Settings: a page over the whole window, with its own list of sections.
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
} else if (windowMode === "dock") {
  document.documentElement.dataset.window = "dock";
  void window.botkins.installedFaces?.().then(setFaces).catch(console.warn);
  createRoot(document.getElementById("root")!).render(<ScreenGuard><Dock /></ScreenGuard>);
} else if (windowMode === "quick-chat") {
  void window.botkins.installedFaces?.().then(setFaces).catch(console.warn);
  createRoot(document.getElementById("root")!).render(<ScreenGuard><QuickChat /></ScreenGuard>);
} else {
  // Read local artwork at boot. The catalog is opened explicitly from Bot Studio.
  void window.botkins.installedFaces?.().then(setFaces).catch(console.warn);
  createRoot(document.getElementById("root")!).render(<ScreenGuard><App /></ScreenGuard>);
}
