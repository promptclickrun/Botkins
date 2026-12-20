// The pane beside a chat (docs/SIDE_PANE.md). The thread's own views come first; then one tab
// for each panel a bot opened there: a page it wrote (in the sandboxed frame of an html block), a
// table, a website in the app's own viewer, or the Screen panel. The tabs live in the chat's state,
// so a phone sees the same ones; what the person does with them goes back through sidePane().
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ChevronDown, ArrowLeft, ArrowRight, ExternalLink, GitFork, File, FileAudio, FileImage, FileText, FileVideo, Folder, Globe, Info, Maximize2, Monitor, MonitorUp, Pin, Pencil, RotateCw, Smartphone, Table2, TriangleAlert, Users, WrapText, X } from "lucide-react";
import { useMenu } from "./Pages";
import A2uiSurface from "./A2uiSurface";
import { panelSurface } from "./shared/legacyCard";
import { BotAvatar, type AvatarState } from "./Avatar";
import { PullRequestPanel } from "./PullRequestPanel";
import ChatSide, { type CardComputer, type ChatDetails } from "./ChatSide";
import { TodoItems } from "./ChatActivity";
import { memberTeam } from "./teamAccess";
import ComputerPanel from "./ComputerPanel";
import DeviceSimulatorPanel from "./DeviceSimulatorPanel";
import { talk } from "./ComposerVoice";
import { useLive } from "./voice";
import OpenedPanel from "./SpacePanelOpen";
import { isPanelFullscreenShortcut } from "./panelOpen";
import { MOD } from "./places";
import HtmlFrame from "./HtmlFrame";
import LoadingGrid from "./LoadingGrid";
import { type ArtifactPick, isHtmlFile, isMarkdownFile, isPdfFile, openRoute, pickArtifact, readWholePage } from "./shared/htmlFile";
import { openMarkdown } from "./markdownSession";
import { openPdf, registerPdfSlot, pdfHost, pdfStore } from "./pdfSession";
import { loadPictureUrl, loadThumbnailUrl, mediaKey } from "./artifactUrls";
import { INLINE_PICTURE_MAX } from "./mediaParts";
import { ScreenPanel } from "./ScreenSettings";
import { BrowserButton, ComputerScreenGate } from "./ComputerScreen";
import { AddToProjectDialog, canAddToProject } from "./ProjectExtras";
import { placeMenu } from "./menuPlacement";
import { ActivityPanel, CrewPanel, canStopHelpers, type InspectTarget } from "./ActivityInspector";
import { showsWorkers, WorkerInspectorPanel } from "./ChildWork";
import { useMarkPaneShown, usePublishRailChat } from "./ContextRail";
import { filterRunForWorkerLedger, workersOf, type ChildWorkRow } from "./shared/childWork";
import type { ChatFiles } from "./ChatFileLink";
import { crewOf, storySteps, type StoryUpdate } from "./activityStory";
import { hasDispatches } from "./agentRailModel";
import { isVoiceTranscriptInterim } from "./chatTimeline";
import { RoutePanel } from "./TurnRoute";
// The Files tab: a chat's workspace files, read-only ("workspace-files-v1"), and the code view its previews use.
import FilesPanel, { filesOffered } from "./FilesPanel";
import { CodeView } from "./CodeView";
import { codeLanguage, cutNote, prefetchable } from "./shared/fileTree";
import { cacheKey, createPrefetcher, FolderCache } from "./shared/folderCache";
import { modelLabel, useDefaultProvider } from "./ModelPicker";
import { listHost, useModelCatalog } from "./providers";
import type { Artifact, Bot, Chat, PanePanel, State } from "./types";
import "./blocks.css";
import "./sidepane.css";
import "./spaces.css";

// The website viewer is Electron's <webview>. The main process lets one in only with this partition
// and an http(s) address, and sets everything else about it (desktop/webviewer.mjs).
const VIEWER_PARTITION = "side-pane-web";
type Viewer = HTMLWebViewElement & {
  src: string;
  getURL(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
};

type Action = "select" | "remove" | "pin" | "unpin" | "closed" | "opened";
/** Tells the app what the person did. Looked up at the call, so a test can watch it. */
export const paneAction = (chatId: string, action: Action, panelId?: string | null) => void window.botkins.sidePane(chatId, action, panelId).catch(() => {});

// ---- When a bot's ask opens or closes the pane.
// The `seq` of each chat's latest ask this window has dealt with. A chat that isn't on screen has
// its asks dealt with by doing nothing, so opening it later doesn't open the pane.
const handled = new Map<string, number>();
let onScreen: string | null = null;
let watching = false;
function watchOffScreen() {
  if (watching) return;
  watching = true;
  window.botkins.subscribe((state) => {
    for (const chat of state.chats) {
      const last = handled.get(chat.id);
      if (chat.id !== onScreen && last !== undefined) handled.set(chat.id, Math.max(last, chat.pane?.ask?.seq ?? 0));
    }
  });
}

/**
 * Calls `react(close)` for an ask of the pane of the chat on screen: true when a bot closes it,
 * false when the person pressed a button that opens it (`byPerson`) or the rail opens it. A bot
 * never opens the pane: its new tab waits with a dot on the header's Studio button. Only a rise of
 * `seq` counts. A chat seen for the first time takes the `seq` it has as dealt with, unless the
 * turn that asked is still running.
 */
export function usePaneAsk(state: State, chat: Chat, react: (close: boolean) => void, visible: boolean) {
  const seq = chat.pane?.ask?.seq ?? 0;
  const latest = useRef(react);
  latest.current = react;
  // The rail over the message box reads the chat and opens the pane through this (ContextRail.tsx).
  usePublishRailChat(state, chat, (panelId) => {
    if (panelId) paneAction(chat.id, "select", panelId);
    paneAction(chat.id, "opened");
    latest.current(false);
  });
  useEffect(() => {
    watchOffScreen();
    if (!visible) return;
    onScreen = chat.id;
    return () => {
      if (onScreen === chat.id) onScreen = null;
    };
  }, [chat.id, visible]);
  useEffect(() => {
    if (!visible) return;
    const ask = chat.pane?.ask;
    const last = handled.get(chat.id);
    handled.set(chat.id, Math.max(last ?? 0, seq));
    if (!ask || (!ask.close && !ask.byPerson)) return;
    // Opening a chat never opens its pane: only a close is honored from before it was on screen.
    const fresh = last === undefined ? !!ask.close && state.runs.some((r) => r.id === ask.runId && r.status === "Working") : seq > last;
    // A show and a removal can arrive in the same snapshot. Ignore a stale target.
    if (fresh && (ask.close || !ask.panelId || chat.pane?.panels.some(p => p.id === ask.panelId))) latest.current(!!ask.close);
  }, [chat.id, seq, visible]);
}

/**
 * True while the window is too narrow for the pane beside the chat: it opens as a drawer instead.
 * Folding the sidebar as Studio opens must not change the breakpoint.
 */
export function useNarrow() {
  const query = "(max-width: 1079px)";
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const change = () => setNarrow(list.matches);
    change();
    list.addEventListener("change", change);
    return () => list.removeEventListener("change", change);
  }, [query]);
  return narrow;
}

const KIND_ICONS = { rich_ui: AppWindow, table: Table2, web: Globe, screen: MonitorUp, device: Smartphone } as const;
const KIND_NAMES = { rich_ui: "View", table: "Table", web: "Website", screen: "Screen", device: "Simulator" } as const;
const DETAILS = "details";
const PLAN = "plan";
const ARTIFACTS = "artifacts";
const PDF = "pdf";
const MCP_APP = "mcp-app";
// A chat's workspace files (FilesPanel.tsx): a tab of the pane's own, there when the computer has them.
const FILES = "files";
// The turn's work (ActivityInspector.tsx): local tabs, like Artifacts, for the chat's latest turn or the one clicked in the chat.
const ACTIVITY = "activity";
const CREW = "crew";
// A turn's route (TurnRoute.tsx): the tab a turn's tag opens, on that turn.
const ROUTE = "route";
const WORKER = "worker";
// The computer the bots work on (ComputerPanel.tsx): a local tab the card's Computer control button opens.
const COMPUTER = "computer";
/** What the chat asked the pane to show: a tab, a turn and what to select in it. A new `seq` asks again. */
export type Inspect = InspectTarget & { tab: typeof ACTIVITY | typeof CREW | typeof ROUTE };
/** One worker selected from the chat's top Workers ledger, shown in the side pane. */
export type InspectWorker = { workerId: string; seq: number };
const tabId = (chatId: string, id: string) => "pane-tab-" + chatId + "-" + id;
const bodyId = (chatId: string, id: string) => "pane-body-" + chatId + "-" + id;

export default function Studio({
  state,
  chat,
  bot,
  face,
  group,
  drawer,
  close,
  empty,
  remove,
  suggest,
  openComputer,
  openRoutines,
  openBot,
  openChat,
  preview,
  pull,
  app,
  inspect,
  inspectWorker,
  latestRunId,
  details,
  files,
  newThread,
  canTalk,
  watching,
}: {
  state: State;
  chat: Chat;
  /** The chat's bot, for Details. */
  bot: Bot;
  face: AvatarState;
  /** A group chat has no Details: only the panels. */
  group: boolean;
  /** Shown over the conversation, in a narrow window. */
  drawer: boolean;
  /** The person closes the pane. */
  close: () => void;
  /** The last displayed item disappeared. Keep the person's veto separate. */
  empty: () => void;
  remove: (panel: PanePanel) => void;
  suggest?: (panel: PanePanel) => void;
  openComputer: () => void;
  openRoutines?: (target: { id?: string; botId?: string }) => void;
  openBot?: () => void;
  openChat?: (id: string, messageIndex?: number) => void;
  preview?: { item: Artifact; local: boolean };
  pull?: { url: string };
  app?: { title: string; cardId: string; view: ReactNode };
  /** A click in the chat on a turn's work: the Activity or Crew tab, on that turn. */
  inspect?: Inspect;
  /** A click on a worker in the top Workers ledger: opens its Worker inspector tab. */
  inspectWorker?: InspectWorker;
  /** The chat's latest turn: what Activity and Crew show until something in the chat is clicked. */
  latestRunId?: string;
  /** What Details shows about the chat itself (ChatSide.tsx). */
  details?: ChatDetails;
  /** Chat artifact resolution context so interim updates in Activity render MEDIA: attachments. */
  files?: ChatFiles;
  /** Starts a new thread with the chat's bot: the card's Thread button. */
  newThread?: () => void;
  /** The person may message this chat, so the card offers Talk. */
  canTalk?: boolean;
  /** The computer's screen is open as a dialog over the chat. */
  watching?: boolean;
}) {
  const panels = chat.pane?.panels ?? [];
  const active = chat.pane?.active ?? null;
  // The tab the person just chose shows at once, until the app's answer says the same.
  const [picked, setPicked] = useState<string | null>();
  const askSeq = chat.pane?.ask?.seq ?? 0;
  // Leave a local inspector alone when a background tab goes away. A new
  // show request, or a real tab selection, still brings that item forward.
  const previousActive = useRef(active);
  useLayoutEffect(() => {
    const removed = previousActive.current && !panels.some(p => p.id === previousActive.current);
    previousActive.current = active;
    if (!removed || picked == null || picked === active || !tabs.some(t => t.id === picked && !t.panel)) setPicked(undefined);
  }, [active]);
  useLayoutEffect(() => setPicked(undefined), [askSeq]);
  useMarkPaneShown(chat.id);
  useEffect(() => { if (pull) setPicked("pull"); }, [pull]);
  useLayoutEffect(() => { if (app) setPicked(MCP_APP); }, [app?.cardId]);
  // Which turn each of Activity and Crew shows, and what was clicked to open it.
  const [targets, setTargets] = useState<{ activity?: InspectTarget; crew?: InspectTarget; route?: InspectTarget }>(() => (inspect ? { [inspect.tab]: inspect } : {}));
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | undefined>(() => inspectWorker?.workerId);
  useEffect(() => {
    if (!inspect) return;
    setTargets((old) => ({ ...old, [inspect.tab]: inspect }));
    setPicked(inspect.tab);
  }, [inspect?.seq]);
  useEffect(() => {
    if (!inspectWorker) return;
    setSelectedWorkerId(inspectWorker.workerId);
    setPicked(WORKER);
  }, [inspectWorker?.seq]);
  const chatWorkers = useMemo(() => (showsWorkers(state) ? workersOf(state.childWork, chat.id, chat) : []), [state.childWork, state.remote?.using, chat.id, chat.main, chat.activeFork]);
  const chatWorkerIds = useMemo(() => new Set(chatWorkers.map((w) => w.id)), [chatWorkers]);
  const workerRow: ChildWorkRow | undefined = (selectedWorkerId ? chatWorkers.find((w) => w.id === selectedWorkerId) : undefined) ?? chatWorkers[0];
  const runOf = (id?: string) => (id ? state.runs.find((r) => r.id === id && r.chatId === chat.id) : undefined);
  const latestRun = runOf(latestRunId);
  const awaitingRun = targets.activity?.runId === "" && Object.hasOwn(state.streams, chat.id);
  const activityRun = awaitingRun && latestRun?.status !== "Working" ? undefined : runOf(targets.activity?.runId) ?? latestRun;
  useEffect(() => {
    if (!awaitingRun || !activityRun) return;
    setTargets(old => old.activity?.runId === "" ? { ...old, activity: { ...old.activity, runId: activityRun.id } } : old);
  }, [awaitingRun, activityRun?.id]);
  const crewRun = runOf(targets.crew?.runId) ?? latestRun;
  // The Route tab is there only once a turn's tag opened it, and shows that turn.
  const routeRun = runOf(targets.route?.runId);
  const chatHost = listHost(state, chat.hostId);
  const scopedScreen = state.remote?.unifiedHosts?.find(h => h.id === chatHost);
  const { models } = useModelCatalog(chatHost);
  const defaultProvider = useDefaultProvider(chatHost);
  const filteredActivityRun = useMemo(() => (activityRun ? filterRunForWorkerLedger(activityRun, chatWorkerIds) : undefined), [activityRun, chatWorkerIds]);
  const filteredCrewRun = useMemo(() => (crewRun ? filterRunForWorkerLedger(crewRun, chatWorkerIds) : undefined), [crewRun, chatWorkerIds]);
  const crew = useMemo(() => (filteredCrewRun ? crewOf(filteredCrewRun) : null), [filteredCrewRun]);
  // The turn's updates: what the bot wrote before it moved on, keyed as the chat keys them.
  const updates = useMemo<StoryUpdate[]>(
    () => (activityRun ? chat.messages.flatMap((m, i) => (m.interim && !isVoiceTranscriptInterim(m) && m.runId === activityRun.id && m.text.trim() ? [{ key: "interim-" + i, at: m.time ?? activityRun.time, text: m.text }] : [])) : []),
    [chat.messages, activityRun?.id],
  );
  const hasActivity = !!filteredActivityRun && (filteredActivityRun.status === "Working" || storySteps(filteredActivityRun.steps, filteredActivityRun).length > 0 || !!filteredActivityRun.reasoning?.some((t) => t.text.trim()) || updates.length > 0 || hasDispatches(filteredActivityRun));
  // The Computer tab is there once the card's Computer control button opened it.
  const [computerTab, setComputerTab] = useState(false);
  // An artifact picked on the card, shown in the Artifacts tab as a click in the chat shows one.
  const [made, setMade] = useState<Artifact>();
  const live = useLive();
  const pdfRequest = (item: Artifact, local: boolean) => ({ item, local, host: pdfHost(state), chatId: chat.id });
  const pdf = useSyncExternalStore(pdfStore.subscribe, () => {
    const request = pdfStore.get().current;
    return request?.chatId === chat.id && request.host === pdfHost(state) ? request : null;
  });
  const previousTab = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (pdf) {
      if (picked !== PDF) previousTab.current = picked;
      setPicked(PDF);
    } else if (picked === PDF) setPicked(previousTab.current);
  }, [pdf]);
  const wanted = picked !== undefined ? picked : active;
  // A chat-path preview is an explicit navigation request from ChatView. Keep this
  // local to the pane so it does not mutate the bot's persisted pane selection.
  useEffect(() => {
    if (!preview) return;
    // A PDF opens in the editor over this Studio, not in the Artifacts list.
    if (isPdfFile(preview.item)) return openPdf(pdfRequest(preview.item, preview.local));
    setMade(undefined);
    setPicked(ARTIFACTS);
  }, [preview]);
  const showFiles = filesOffered(state);
  const tabs: { id: string; title: string; icon?: typeof File; panel?: PanePanel }[] = [
    ...(group ? [] : [{ id: DETAILS, title: "Thread" }]),
    { id: PLAN, title: "Plan" },
    ...(showFiles ? [{ id: FILES, title: "Files" }] : []),
    { id: ACTIVITY, title: "Activity" },
    { id: ARTIFACTS, title: "Artifacts", icon: File },
    ...(pdf ? [{ id: PDF, title: "PDF", icon: FileText }] : []),
    ...(workerRow ? [{ id: WORKER, title: "Agents", icon: Users }] : []),
    ...(crew ? [{ id: CREW, title: "Crew", icon: Users }] : []),
    ...(routeRun ? [{ id: ROUTE, title: "Route", icon: GitFork }] : []),
    ...(computerTab ? [{ id: COMPUTER, title: "Computer", icon: Monitor }] : []),
    ...(pull ? [{ id: "pull", title: "Pull request", icon: Info }] : []),
    ...(app ? [{ id: MCP_APP, title: app.title, icon: AppWindow }] : []),
    ...panels.map((panel) => ({ id: panel.id, title: panel.title, icon: KIND_ICONS[panel.kind], panel })),
  ];
  const selectedTab = tabs.find((t) => t.id === wanted) ?? (group ? tabs.filter((t) => t.panel && t.panel.kind !== "screen" && t.panel.kind !== "device").at(-1) : undefined);
  const front = selectedTab?.id ?? (group ? ARTIFACTS : DETAILS);
  useLayoutEffect(() => {
    if (pdf) return registerPdfSlot(chat.id, front === PDF);
  }, [chat.id, !!pdf, front === PDF]);
  const shownPanel = selectedTab?.panel;
  // A new tab that comes to the front of the open pane is seen: the header's dot goes.
  useEffect(() => {
    if (shownPanel?.unseen) paneAction(chat.id, "select", shownPanel.id);
  }, [chat.id, shownPanel?.id, shownPanel?.unseen]);
  const inspecting = front === ACTIVITY || front === CREW || front === ROUTE || front === WORKER;
  const project = front === PLAN && chat.projectId && !memberTeam(state) && !state.remote?.using?.member
    ? state.projects?.find((p) => p.id === chat.projectId)
    : undefined;
  const botOf = (id: string) => state.bots.find((b) => b.id === id);

  const select = (id: string) => {
    if (id !== DETAILS && !panels.some((panel) => panel.id === id)) { setPicked(id); return; }
    const panelId = id === DETAILS ? null : id;
    setPicked(panelId);
    if (active !== panelId) paneAction(chat.id, "select", panelId);
  };
  const lastFront = useRef<{ id?: string; seq: number }>({ seq: askSeq });
  useLayoutEffect(() => {
    const before = lastFront.current;
    lastFront.current = { id: shownPanel?.id, seq: askSeq };
    if (before.id && !panels.length && (before.seq === askSeq || chat.pane?.ask?.panelId)) empty();
  }, [shownPanel?.id, panels.length, askSeq, chat.pane?.ask?.panelId, empty]);
  const [compactId, setCompactId] = useState<string>();
  const compact = !!shownPanel && compactId === shownPanel.id;
  const chooser = useMenu();
  useEffect(() => {
    if (!details?.onRequested) return;
    select(DETAILS);
    details.onRequested();
  }, [details?.onRequested]);
  const pin = (panel: PanePanel) => paneAction(chat.id, panel.pinned ? "unpin" : "pin", panel.id);

  // The tab in front stays in view in a strip that scrolls.
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [front, panels.length]);
  // Arrow keys, Home and End move between tabs and show the one they land on; Delete closes a panel's tab.
  const onKeys = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.id === front);
    let next = -1;
    if (e.key === "ArrowRight") next = (at + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (at - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else if (e.key === "Delete" && shownPanel && shownPanel.id === front) {
      e.preventDefault();
      remove(shownPanel);
      return;
    } else return;
    e.preventDefault();
    select(tabs[next].id);
    requestAnimationFrame(() => document.getElementById(tabId(chat.id, tabs[next].id))?.focus());
  };

  // The card's Computer control button: the computer the bots work on, shown in this pane. A team
  // member is not shown another person's computer.
  const using = state.remote?.using;
  const cardComputer: CardComputer | undefined = using?.member
    ? undefined
    : {
        name: using ? using.name : "This computer",
        state: using ? (using.state === "online" ? "Online" : "Offline") : "Ready",
        ok: !using || using.state === "online",
        shown: front === COMPUTER,
        open: () => {
          setComputerTab(true);
          setPicked(COMPUTER);
        },
      };
  const opener = shownPanel ? botOf(shownPanel.botId) : undefined;
  // A bot's panel opened to fill the window (the opened panel of a space, SpacePanelOpen.tsx). While
  // it is open the pane shows a note in its place, so a website or page isn't loaded twice.
  const [full, setFull] = useState<string | null>(null);
  const fullPanel = full ? panels.find((p) => p.id === full) : undefined;
  useEffect(() => {
    if (full && !fullPanel) setFull(null);
  }, [full, fullPanel]);
  const panelBody = (panel: PanePanel, large: boolean) =>
    panel.kind === "device" ? (
      <DeviceSimulatorPanel
        state={state}
        chatId={chat.id}
        panel={panel}
        fullscreen={large}
        onPin={large ? undefined : () => pin(panel)}
        onFullscreen={large ? undefined : () => setFull(panel.id)}
        onClose={large ? undefined : () => remove(panel)}
      />
    ) : panel.kind === "web" ? (
      <WebPanel panel={panel} />
    ) : panel.kind === "table" ? (
      <TablePanel panel={panel} />
    ) : panel.kind === "rich_ui" ? (
      panel.frame ? (
        <div className="pane-rich">
          <HtmlFrame key={panel.frame} frame={panel.frame} height={large ? 720 : 480} title={panel.title} />
        </div>
      ) : null
    ) : state.remote?.using ? (
      <ComputerScreenGate host={state.remote.using} open={openComputer} />
    ) : state.remote?.unified && chatHost !== "local" ? (
      !scopedScreen || scopedScreen.state !== "online" ? <p className="pane-empty">Reconnect to this computer first.</p>
        : scopedScreen.member ? <p className="pane-empty">Only an owner device can view this computer.</p>
        : <div className="int-section pane-screen"><BrowserButton key={scopedScreen.id} host={{ id: scopedScreen.id, name: scopedScreen.name,
            state: scopedScreen.state, route: scopedScreen.route ?? null, version: null, capabilities: scopedScreen.capabilities ?? [] }} /></div>
    ) : (
      <ScreenPanel state={state} localTab={chatHost === "local"} />
    );
  const deviceFull = shownPanel?.kind === "device" && front === shownPanel.id;
  return (
    <aside
      className={"side-pane" + (shownPanel || inspecting || front === COMPUTER || front === PDF || front === MCP_APP ? " wide" : "") + (deviceFull ? " device-full" : "") + (inspecting ? " inspector" : "") + (drawer ? " drawer" : "")}
      aria-label="Studio"
      data-compact={compact}
      data-view={shownPanel?.kind ?? front}
      onKeyDown={(e) => {
        // ⇧⌘F on a panel in front opens it full screen; the opened panel takes the key from there.
        if (shownPanel && front === shownPanel.id && !full && isPanelFullscreenShortcut(e.nativeEvent)) {
          e.preventDefault();
          setFull(shownPanel.id);
          return;
        }
        // Esc in the full-screen panel is that dialog's own.
        if (e.key === "Escape" && !e.defaultPrevented && !(e.target instanceof Element && e.target.closest("dialog, input, textarea, [role=menu]"))) {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className="pane-head">
        <button type="button" className="studio-chooser" aria-haspopup="menu" aria-label="All Studio views"
          title="All Studio views" onClick={e => chooser.show(e, "Studio views", tabs.map(t => ({
            label: t.title, icon: t.icon, checked: t.id === front, run: () => select(t.id),
          })))}>
          Studio <ChevronDown size={14} />
        </button>
        {chooser.node}
        <div
          className="pane-tabs"
          role="tablist"
          aria-label="Studio tabs"
          ref={strip}
          onKeyDown={onKeys}
          // A mouse wheel scrolls a crowded strip sideways.
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {tabs.map(({ id, title, icon: Icon, panel }) => {
            const selected = id === front;
            const who = panel ? botOf(panel.botId) : undefined;
            const name = title + (panel ? ", " + KIND_NAMES[panel.kind].toLowerCase() + " from " + (who?.name ?? "a removed bot") : "") + (panel?.pinned ? ", pinned" : "") + (panel?.unseen && !selected ? ", new" : "");
            return (
              <div key={id} className={"pane-tab" + (selected ? " selected" : "") + (panel?.pinned ? " pinned" : "")}>
                <button
                  type="button"
                  role="tab"
                  id={tabId(chat.id, id)}
                  aria-selected={selected}
                  aria-controls={bodyId(chat.id, id)}
                  aria-label={name}
                  title={title}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => select(id)}
                >
                  {Icon && <Icon size={14} aria-hidden="true" className="pane-kind" />}
                  <span className="pane-tab-title">{title}</span>
                  {id === CREW && crew && <span className="pane-count" aria-hidden="true">{crew.members.length}</span>}
                  {who && <BotAvatar bot={who} size={16} badge={false} />}
                  {panel?.pinned && <Pin size={11} aria-hidden="true" className="pane-pinned" />}
                  {panel?.unseen && !selected && <i className="pane-dot" aria-hidden="true" />}
                </button>
                {panel && (
                  <button type="button" className="pane-tab-close" tabIndex={-1} aria-label={"Close tab " + title} title="Close tab" onClick={() => remove(panel)}>
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button type="button" className="chathead-icon pane-close" aria-label="Close Studio" title="Close Studio" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {shownPanel && front === shownPanel.id && shownPanel.kind !== "device" && (
        <div className="pane-meta">
          {opener && <BotAvatar bot={opener} size={18} badge={false} />}
          <span className="pane-opener">
            Opened by <strong>{opener?.name ?? "a removed bot"}</strong>
          </span>
          {(shownPanel.kind === "rich_ui" || shownPanel.kind === "web" || shownPanel.kind === "table") &&
            <div className="studio-previews" role="group" aria-label="Preview size">
              <button type="button" aria-label="Desktop preview" title="Desktop preview" aria-pressed={!compact} onClick={() => setCompactId(undefined)}><Monitor size={16} /></button>
              <button type="button" aria-label="Phone preview" title="Phone preview" aria-pressed={compact} onClick={() => setCompactId(shownPanel.id)}><Smartphone size={16} /></button>
            </div>}
          {suggest && (shownPanel.kind === "rich_ui" || shownPanel.kind === "table") && (
            <button type="button" className="studio-suggest" aria-label="Suggest edits" title="Suggest edits to this item"
              onClick={() => suggest(shownPanel)}>
              <Pencil size={15} /><span>Suggest edits</span>
            </button>
          )}
          <button
            type="button"
            className={"pane-tool" + (shownPanel.pinned ? " on" : "")}
            aria-pressed={!!shownPanel.pinned}
            aria-label={"Pin " + shownPanel.title}
            title={shownPanel.pinned ? "Unpin: a bot's new panel may take its place in front" : "Pin: keeps this tab in front and never drops it"}
            onClick={() => pin(shownPanel)}
          >
            <Pin size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pane-tool"
            aria-label={"Full screen: " + shownPanel.title}
            title={"Full screen (" + (MOD === "⌘" ? "⇧⌘F" : "Ctrl+Shift+F") + ")"}
            onClick={() => setFull(shownPanel.id)}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
          <button type="button" className="pane-tool" aria-label={"Close " + shownPanel.title} title="Close tab" onClick={() => remove(shownPanel)}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="pane-bodies">
        {front === MCP_APP && app && <Body chatId={chat.id} id={MCP_APP} className="pane-mcp">{app.view}</Body>}
        {front === PDF && <Body chatId={chat.id} id={PDF} className="pdf-slot">{null}</Body>}
        {front === PLAN && (
          <Body chatId={chat.id} id={PLAN} className="plan chat-side-todos">
            {details?.todos.length ? (
              <section aria-label="Thread plan">
                <h3 className="group-label">Thread plan</h3>
                <TodoItems todos={details.todos} />
              </section>
            ) : !project && <p className="muted">No plan in this thread yet.</p>}
            {project && (
              <section aria-label="Project plan">
                <h3 className="group-label">{project.name}</h3>
                {project.description && <p>{project.description}</p>}
                {project.todos.length ? (
                  <TodoItems todos={project.todos.map((t) => ({ id: t.id, title: t.text, status: t.done ? "done" : "pending" }))} />
                ) : <p className="muted">No project to-dos yet.</p>}
              </section>
            )}
          </Body>
        )}
        {!group && front === DETAILS && (
          <Body chatId={chat.id} id={DETAILS}>
            <ChatSide
              state={state}
              chatId={chat.id}
              bot={bot}
              face={face}
              openRoutines={openRoutines}
              openBot={openBot}
              details={details}
              talk={canTalk ? { start: () => talk(chat.id), on: !!live && live.status !== "error" } : undefined}
              thread={newThread}
              computer={cardComputer}
              simulator={
                !using?.member && (state.settings.deviceSimulators === true || state.remote?.unified === true)
                  ? {
                      open: () => {
                        void window.botkins["simulators.open"]?.({ chatId: chat.id }).catch(() => {});
                      },
                    }
                  : undefined
              }
              openMade={(item) => {
                if (item && isMarkdownFile(item)) return openMarkdown(item, false);
                if (item && isPdfFile(item)) return openPdf(pdfRequest(item, false));
                setMade(item);
                setPicked(ARTIFACTS);
              }}
            />
          </Body>
        )}
        {front === "pull" && pull && <Body chatId={chat.id} id="pull"><PullRequestPanel key={pull.url} url={pull.url} /></Body>}
        {front === WORKER && workerRow && (
          <Body chatId={chat.id} id={WORKER} className="inspect">
            <WorkerInspectorPanel state={state} rows={chatWorkers} selectedId={selectedWorkerId} select={setSelectedWorkerId} />
          </Body>
        )}
        {front === ACTIVITY && !hasActivity && (
          <Body chatId={chat.id} id={ACTIVITY} className="plan"><p className="muted">No activity to show for this turn.</p></Body>
        )}
        {front === ACTIVITY && hasActivity && filteredActivityRun && (
          <Body chatId={chat.id} id={ACTIVITY} className="inspect">
            <ActivityPanel
              key={filteredActivityRun.id}
              run={filteredActivityRun}
              botName={bot.name}
              workers={chatWorkers}
              onWorker={(id) => {
                setSelectedWorkerId(id);
                setPicked(WORKER);
              }}
              updates={updates}
              files={files}
              bots={state.bots}
              tasks={state.tasks}
              openChat={openChat}
              target={targets.activity?.runId === filteredActivityRun.id ? targets.activity : undefined}
              onCrew={crew && filteredCrewRun?.id === filteredActivityRun.id ? (id) => {
                if (id) setTargets((old) => ({ ...old, crew: { runId: filteredActivityRun.id, select: id, seq: (old.crew?.seq ?? 0) + 1 } }));
                setPicked(CREW);
              } : undefined}
            />
          </Body>
        )}
        {front === CREW && filteredCrewRun && (
          <Body chatId={chat.id} id={CREW} className="inspect">
            <CrewPanel
              key={filteredCrewRun.id}
              run={filteredCrewRun}
              chatId={chat.id}
              botName={bot.name}
              botFace={<BotAvatar bot={bot} size={16} badge={false} />}
              target={targets.crew?.runId === filteredCrewRun.id ? targets.crew : undefined}
              canStop={canStopHelpers(state.remote?.using)}
            />
          </Body>
        )}
        {front === ROUTE && routeRun && (
          <Body chatId={chat.id} id={ROUTE} className="inspect">
            <RoutePanel
              key={routeRun.id}
              run={group ? { ...routeRun, model: undefined } : routeRun}
              name={(id) => modelLabel({ model: id }, models, defaultProvider)}
              openAgent={crewOf(routeRun) ? (id) => {
                if (chatWorkers.some(row => row.runId === routeRun.id && row.id === id)) {
                  setSelectedWorkerId(id);
                  setPicked(WORKER);
                  return;
                }
                setTargets((old) => ({ ...old, crew: { runId: routeRun.id, select: id, seq: (old.crew?.seq ?? 0) + 1 } }));
                setPicked(CREW);
              } : undefined}
            />
          </Body>
        )}
        {front === ARTIFACTS && <Body chatId={chat.id} id={ARTIFACTS}><ArtifactsPanel bot={bot} chat={chat} state={state} openChat={openChat} preview={made ? { item: made, local: false } : preview && isPdfFile(preview.item) ? undefined : preview} openPdf={(item, local) => openPdf(pdfRequest(item, local))} /></Body>}
        {front === FILES && (
          <Body chatId={chat.id} id={FILES} className="files">
            <FilesPanel state={state} chat={chat} preview={(item) => <ArtifactPreview item={item} host={state.remote?.using?.id ?? ""} local={false} />} />
          </Body>
        )}
        {front === COMPUTER && (
          <Body chatId={chat.id} id={COMPUTER} className="computer">
            <ComputerPanel state={state} full={openComputer} watching={!!watching} />
          </Body>
        )}
        {/* A website stays loaded while its tab is behind another, so switching back doesn't reload it. */}
        {panels.map((panel) =>
          panel.id === front || panel.kind === "web" ? (
            <Body key={panel.id} chatId={chat.id} id={panel.id} away={panel.id !== front} kind={panel.kind}>
              {panel.id === full ? (
                <p className="pane-empty pane-full-note">Shown full screen.</p>
              ) : (
                panelBody(panel, false)
              )}
            </Body>
          ) : null,
        )}
      </div>
      {fullPanel && (
        <OpenedPanel
          key={fullPanel.id}
          title={fullPanel.title}
          frameIds={fullPanel.kind === "rich_ui" && fullPanel.frame ? [fullPanel.frame] : []}
          close={() => setFull(null)}
        >
          <div className={"pane-opened " + fullPanel.kind}>
            {fullPanel.kind !== "device" && (
              <div className="pane-opened-head">
                {botOf(fullPanel.botId) && <BotAvatar bot={botOf(fullPanel.botId)!} size={22} badge={false} />}
                <strong>{fullPanel.title}</strong>
              </div>
            )}
            {panelBody(fullPanel, true)}
          </div>
        </OpenedPanel>
      )}
    </aside>
  );
}

const artifactIcon = (item: Artifact) => item.kind === "folder" ? Folder : item.kind === "image" ? FileImage : item.kind === "video" ? FileVideo : item.kind === "audio" ? FileAudio : item.mime === "application/pdf" || item.mime.startsWith("text/") ? FileText : File;
const artifactSourceLabel: Record<Artifact["source"], string> = { tool: "Written", media: "Sent", upload: "Uploaded", export: "Exported", claude: "Claude artifact" };
const readableSize = (size: number | null) => size == null ? "" : size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 102.4) / 10} KB` : `${Math.round(size / 104857.6) / 10} MB`;
const readableTime = (time: number) => Number.isFinite(time) && time > 0 ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(time) : "";
const artifactApi = () => window.botkins;
const artifactList = (input: Parameters<typeof window.botkins["artifacts.list"]>[0]) => window.botkins["artifacts.list"](input);
const artifactRead = (id: string, options?: { offset?: number; length?: number }) => window.botkins["artifacts.read"](id, options);
/** The first page of each artifact view opened (the top, or a folder), so going back or in again shows at once. */
const artifactPages = new FolderCache<{ items: Artifact[]; cursors: Record<string, string | null> }>(100);
let artifactPagesFor = "";
/** Empties the pages when the index moved (its file watcher), or the computer in use changed or came back. */
function freshArtifactPages(state: State) {
  const using = state.remote?.using;
  const key = (using ? using.id + ":" + using.state : "here") + ":" + (state.artifacts?.revision ?? 0);
  if (key !== artifactPagesFor) {
    artifactPagesFor = key;
    artifactPages.clear();
  }
}

function ArtifactsPanel({ bot, chat, state, openChat, preview, openPdf: editPdf }: { bot: Bot; chat: Chat; state: State; openChat?: (id: string, messageIndex?: number) => void; preview?: { item: Artifact; local: boolean }; openPdf: (item: Artifact, local: boolean) => void }) {
  const [scope, setScope] = useState<"chat" | "bot">("chat");
  const [kind, setKind] = useState<"all" | "files" | "media">("all");
  const [items, setItems] = useState<Artifact[]>([]);
  const [folder, setFolder] = useState<Artifact | null>(null);
  // The previewed artifact and whether it is read by its path on this computer (shared/htmlFile.ts pickArtifact).
  const [pick, setPick] = useState<ArtifactPick<Artifact>>({ item: null, local: false, localIds: new Set() });
  const selected = pick.item;
  const selectedLocal = pick.local;
  const setSelected = (item: Artifact | null, local?: boolean) => setPick((now) => pickArtifact(now, item, local));
  const host = state.remote?.using?.id ?? "";
  const [error, setError] = useState("");
  const [nextCursors, setNextCursors] = useState<Record<string, string | null>>({});
  const [contextMenu, setContextMenu] = useState<{ item: Artifact; x: number; y: number } | null>(null);
  /** The artifact "Add to a project…" was chosen for. A file inside a shared folder can be added too. */
  const [toProject, setToProject] = useState<Artifact | null>(null);
  const projectsOffered = canAddToProject(state);
  const request = useRef(0);
  const botIds = chat.botIds?.length ? chat.botIds : [bot.id];
  // What the list shows now; a page for another view (a folder opened) shows the loading grid until it comes.
  const [loading, setLoading] = useState(true);
  const shown = useRef("");
  freshArtifactPages(state);
  const viewKey = (folderId?: string) => cacheKey(botIds.join(","), scope === "chat" ? chat.id : "", kind, folderId ?? "");
  const query = (botId: string, folderId?: string, cursor?: string | null) => artifactList({
    botId,
    ...(scope === "chat" && { chatId: chat.id }),
    ...(kind !== "all" && { kind }),
    ...(folderId && { folder: folderId }),
    ...(cursor && { cursor }),
  });
  /** The first page of a view (the top or one folder), all of the chat's bots merged; one request for a key at a time. */
  const firstPageOf = async (folderId?: string) => {
    const pages = await Promise.all(botIds.map(async (botId) => ({ botId, page: await query(botId, folderId) })));
    return { items: pages.flatMap(({ page }) => page.items).sort(folderId ? () => 0 : (a, b) => b.time - a.time || a.id.localeCompare(b.id)), cursors: Object.fromEntries(pages.map(({ botId, page }) => [botId, page.nextCursor])) };
  };
  const firstPage = (folderId?: string) => artifactPages.load(viewKey(folderId), () => firstPageOf(folderId));
  const reload = async (reset = true, again = false) => {
    const sequence = ++request.current;
    const key = viewKey(folder?.id);
    try {
      if (reset) {
        if (again) artifactPages.drop(key);
        const held = artifactPages.peek(key);
        if (shown.current !== key) {
          // Another view: what is kept for it shows at once (then is read again), else the loading grid in its place.
          shown.current = key;
          setItems(held?.value.items ?? []);
          setNextCursors(held?.value.cursors ?? {});
          setLoading(!held);
          setError("");
        }
        // A page read a moment ago (a prefetch on hover) is fresh enough: no second read.
        if (held && Date.now() - held.at < 5000) return;
        if (held) artifactPages.drop(key);
        const page = await firstPage(folder?.id);
        if (sequence !== request.current) return;
        setItems(page.items);
        // Keep an open preview in step with a refreshed list, even when its ID didn't change.
        setPick((current) => {
          const picked = current.item;
          if (!picked) return current;
          const updated = page.items.find((item) => item.id === picked.id)
            ?? page.items.find((item) => item.botId === picked.botId && item.path === picked.path);
          return updated ? pickArtifact(current, updated) : current;
        });
        setNextCursors(page.cursors);
      } else {
        const pageBotIds = botIds.filter((botId) => !!nextCursors[botId]);
        if (!pageBotIds.length) return;
        const pages = await Promise.all(pageBotIds.map(async (botId) => ({ botId, page: await query(botId, folder?.id, nextCursors[botId]) })));
        if (sequence !== request.current) return;
        const merged = pages.flatMap(({ page }) => page.items);
        setItems((old) => [...old, ...(folder ? merged : merged.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id)))]);
        setNextCursors((old) => ({ ...old, ...Object.fromEntries(pages.map(({ botId, page }) => [botId, page.nextCursor])) }));
      }
      setError("");
    } catch (e) {
      if (sequence === request.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (sequence === request.current) setLoading(false);
    }
  };
  const prefetcher = useMemo(() => createPrefetcher(), [bot.id, chat.id, scope, kind]);
  useEffect(() => () => prefetcher.stop(), [prefetcher]);
  /** A folder's first page, read a moment after the pointer rests on it. */
  // Never a folder a Mac guards with a question (Desktop, Documents…, a disk): reading it ahead of a click
  // would show the question with no click. One read ahead at a time, and none for a folder kept or being read.
  const prefetch = (item: Artifact) => {
    if (item.kind !== "folder" || artifactPages.has(viewKey(item.id)) || (item.path && !prefetchable(item.path))) return;
    prefetcher.hover(item.id, () => void artifactPages.prefetch(viewKey(item.id), () => firstPageOf(item.id)));
  };
  useEffect(() => { setFolder(null); setPick({ item: null, local: false, localIds: new Set() }); setNextCursors({}); }, [bot.id, chat.id, scope, kind]);
  useEffect(() => { void reload(); }, [bot.id, chat.id, scope, kind, folder?.id, host, state.artifacts?.revision]);
  useEffect(() => {
    if (!preview) return;
    setSelected(preview.item, preview.local);
    setItems((old) => old.some((item) => item.id === preview.item.id)
      ? old.map((item) => item.id === preview.item.id ? preview.item : item)
      : [preview.item, ...old]);
    setFolder(null);
  }, [preview?.item, preview?.local]);
  const enterFolder = (item: Artifact) => { setSelected(item); setFolder(item); };
  // A file on another computer is copied here to open or save; its path means nothing on this one.
  const elsewhere = (item: Artifact) => !!state.remote?.using || item.id.startsWith("rh~");
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const open = (item: Artifact) => {
    const route = openRoute(item, elsewhere(item));
    // An HTML file opens as its rendered page here, with its source a toggle away.
    if (route === "preview") return void setSelected(item);
    // A PDF opens in the editor, over this Studio, from its list the same as from the chat.
    if (route === "pdf") return editPdf(item, pick.localIds.has(item.id));
    if (route === "markdown") return openMarkdown(item, pick.localIds.has(item.id));
    void (route === "link" ? artifactApi().openLink(item.url!) : route === "copy" ? artifactApi().artifactCopy(item.id, "open") : artifactApi().openChatPath(item.path, "open")).catch(fail);
  };
  const reveal = (item: Artifact) => void artifactApi().openChatPath(item.path, "reveal").catch(fail);
  const save = (item: Artifact) => void artifactApi().artifactCopy(item.id, "save").catch(fail);
  const hasMore = botIds.some((botId) => !!nextCursors[botId]);
  const rows = items.map((item) => (
    <ArtifactRow
      key={mediaKey(item, host, pick.localIds.has(item.id))}
      item={item}
      selected={selected?.id === item.id}
      host={host}
      local={pick.localIds.has(item.id)}
      onSelect={() => item.kind === "folder" ? enterFolder(item) : isPdfFile(item) || isMarkdownFile(item) ? open(item) : setSelected(item)}
      onHover={item.kind === "folder" ? (on) => (on ? prefetch(item) : prefetcher.leave(item.id)) : undefined}
      onOpen={() => open(item)}
      onReveal={elsewhere(item) ? undefined : () => reveal(item)}
      onSave={item.url ? undefined : () => save(item)}
      onChat={item.chatId && openChat ? () => openChat(item.chatId!, item.messageIndex) : undefined}
      onProject={projectsOffered ? () => setToProject(item) : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        setSelected(item);
        setContextMenu({ item, x: event.clientX, y: event.clientY });
      }}
    />
  ));
  return (
    <section className="artifacts-panel" aria-label="Artifacts">
      <div className="artifacts-head">
        <h3>Artifacts</h3>
        <button type="button" className="pane-tool" onClick={() => { artifactPages.clear(); void reload(true, true); }} aria-label="Refresh artifacts">↻</button>
      </div>
      <div className="artifacts-controls">
        <label>
          <span className="visually-hidden">Scope</span>
          <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
            <option value="chat">This chat</option>
            <option value="bot">All of this bot’s chats</option>
          </select>
        </label>
        <div className="artifacts-filters" role="group" aria-label="Filter artifacts">
          {(["all", "files", "media"] as const).map((value) => (
            <button key={value} type="button" className={kind === value ? "selected" : ""} onClick={() => setKind(value)}>
              {value[0].toUpperCase() + value.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {folder && <button type="button" className="artifact-back" onClick={() => setFolder(null)}>‹ All artifacts <span>{folder.name}</span></button>}
      {error ? <p className="pane-empty">{error}</p> : loading && !items.length ? <LoadingGrid compact label={folder ? "Opening " + folder.name : "Loading artifacts"} /> : !items.length ? <p className="pane-empty">{folder ? "Nothing in this folder." : "No artifacts yet."}</p> : <ul className="artifact-list">{rows}</ul>}
      {hasMore && <button type="button" className="artifact-more" onClick={() => void reload(false)}>Load more</button>}
      {selected && selected.kind !== "folder" && !isMarkdownFile(selected) && <ArtifactPreview item={selected} host={host} local={selectedLocal} />}
      {contextMenu && (
        <ArtifactMenu
          menu={contextMenu}
          onClose={() => setContextMenu(null)}
          onOpen={() => { open(contextMenu.item); setContextMenu(null); }}
          onPreview={isMarkdownFile(contextMenu.item) ? () => { open(contextMenu.item); setContextMenu(null); } : undefined}
          onReveal={elsewhere(contextMenu.item) ? undefined : () => { reveal(contextMenu.item); setContextMenu(null); }}
          onSave={contextMenu.item.url ? undefined : () => { save(contextMenu.item); setContextMenu(null); }}
          onProject={projectsOffered ? () => { setToProject(contextMenu.item); setContextMenu(null); } : undefined}
        />
      )}
      {toProject && <AddToProjectDialog state={state} artifact={toProject} close={() => setToProject(null)} />}
    </section>
  );
}

function ArtifactRow({ item, selected, host, local, onSelect, onHover, onOpen, onReveal, onSave, onChat, onProject, onContextMenu }: { item: Artifact; selected: boolean; host: string; local: boolean; onSelect: () => void; onHover?: (on: boolean) => void; onOpen: () => void; onReveal?: () => void; onSave?: () => void; onChat?: () => void; onProject?: () => void; onContextMenu: (event: React.MouseEvent<HTMLLIElement>) => void }) {
  const Icon = artifactIcon(item);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  useEffect(() => {
    if (item.kind !== "image" && item.kind !== "video" && item.mime !== "application/pdf") return;
    let live = true;
    void loadThumbnailUrl(item, host, local, 160).then((url) => { if (live) setThumbnail(url); });
    return () => { live = false; };
  }, [item, host, local]);
  return <li className={selected ? "selected" : ""} onDoubleClick={onOpen} onContextMenu={onContextMenu}>
    <button type="button" className="artifact-row" onClick={onSelect} onPointerEnter={onHover && (() => onHover(true))} onPointerLeave={onHover && (() => onHover(false))} onFocus={onHover && (() => onHover(true))} onBlur={onHover && (() => onHover(false))}>
      {thumbnail ? <img src={thumbnail} alt="" className="artifact-thumb" /> : <Icon size={22} aria-hidden="true" className="artifact-icon" />}
      <span className="artifact-copy">
        <strong>{item.name}</strong>
        <small>{[artifactSourceLabel[item.source], readableSize(item.size), readableTime(item.time), item.chatTitle].filter(Boolean).join(" · ")}</small>
      </span>
    </button>
    {selected && <div className="artifact-actions"><button type="button" onClick={onOpen}>{item.url ? "Open on claude.ai" : "Open"}</button>{onSave && item.kind !== "folder" && <button type="button" onClick={onSave}>Save a copy…</button>}{onReveal && <button type="button" onClick={onReveal}>Show in folder</button>}{onChat && <button type="button" onClick={onChat}>Go to message</button>}{onProject && <button type="button" onClick={onProject}>Add to a project…</button>}</div>}
  </li>;
}

/** `onPreview`: for a file whose preview isn't drawn in the list (Markdown opens its reader); otherwise the selected row is the preview. */
function ArtifactMenu({ menu, onClose, onOpen, onPreview, onReveal, onSave, onProject }: { menu: { item: Artifact; x: number; y: number }; onClose: () => void; onOpen: () => void; onPreview?: () => void; onReveal?: () => void; onSave?: () => void; onProject?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  // On the body, so the side pane's own scroll and glass can't clip it; flipped to stay in the window.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    setPos(placeMenu(menu, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }));
    el.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [menu]);
  useEffect(() => {
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) onClose(); };
    const key = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  return createPortal(<div ref={box} className="artifact-menu" role="menu" aria-label={menu.item.name} style={pos ?? { left: menu.x, top: menu.y }} onContextMenu={(event) => event.preventDefault()}>
    <button type="button" role="menuitem" onClick={onOpen}>Open</button>
    <button type="button" role="menuitem" onClick={() => { void navigator.clipboard?.writeText(menu.item.path); onClose(); }}>Copy path</button>
    {onSave && menu.item.kind !== "folder" && <button type="button" role="menuitem" onClick={onSave}>Save a copy…</button>}
    {onReveal && <button type="button" role="menuitem" onClick={onReveal}>Show in folder</button>}
    <button type="button" role="menuitem" onClick={onPreview ?? onClose}>Preview in Artifacts</button>
    {onProject && <button type="button" role="menuitem" onClick={onProject}>Add to a project…</button>}
  </div>, document.body);
}

async function readPreviewBytes(item: Artifact, local: boolean, limit = item.size ?? 64 * 1024 * 1024) {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  do {
    const length = Math.min(512 * 1024, Math.max(1, limit - total));
    const reply = local
      ? await window.botkins.previewChatPath(item.path, { offset, length })
      : await artifactRead(item.id, { offset, length });
    if (item.version && reply.artifact.version !== item.version) throw new Error("The file changed. Open it again.");
    const binary = atob(reply.data);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    chunks.push(bytes);
    total += bytes.byteLength;
    if (!bytes.byteLength || reply.nextOffset == null || total >= limit || reply.nextOffset <= offset) break;
    offset = reply.nextOffset;
  } while (true);
  const output = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { output.set(chunk, at); at += chunk.byteLength; }
  return output;
}

/** An HTML file: the page rendered in a view's sandbox (the same as a bot's view), or its source. */
function PagePreview({ item, local }: { item: Artifact; local: boolean }) {
  const [shown, setShown] = useState<"page" | "source">("page");
  const [read, setRead] = useState<{ text: string; frame?: string; whole: boolean } | { error: string }>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let disposed = false;
    let frame: string | undefined;
    setRead(undefined);
    void readWholePage(async (offset, length) => {
      const reply = local ? await window.botkins.previewChatPath(item.path, { offset, length }) : await artifactRead(item.id, { offset, length });
      if (item.version && reply.artifact.version !== item.version) throw new Error("The file changed. Open it again.");
      return { data: Uint8Array.from(atob(reply.data), (character) => character.charCodeAt(0)), nextOffset: reply.nextOffset };
    })
      .then(async ({ bytes, whole }) => {
        const text = new TextDecoder().decode(bytes);
        // A page is drawn only from its whole file: a longer one shows its start as source.
        frame = whole ? await window.botkins.openFilePage(text).catch(() => undefined) : undefined;
        if (disposed) return;
        setRead({ text, frame, whole });
      })
      .catch((e: unknown) => {
        if (!disposed) setRead({ error: e instanceof Error ? e.message : "Couldn't read this file." });
      });
    return () => {
      disposed = true;
      if (frame) void window.botkins.closeFilePage(frame).catch(() => {});
    };
  }, [item.id, item.path, local, tries]);
  return (
    <div className="artifact-page">
      {read && "whole" in read && !read.whole && <p className="artifact-page-note">This page is larger than 2 MB, so it isn't drawn here. Its start is below; open or save it to see the whole page.</p>}
      {(!read || "error" in read || read.whole) && <div className="artifact-page-toggle" role="tablist" aria-label="Show">
        {([["page", "Page"], ["source", "View source"]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={shown === id} className={shown === id ? "selected" : ""} onClick={() => setShown(id)}>
            {label}
          </button>
        ))}
      </div>}
      {!read ? (
        <LoadingGrid compact label={"Loading " + item.name} />
      ) : "error" in read ? (
        <div className="html-frame failed" role="status">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>{read.error}</span>
          <button type="button" className="secondary" onClick={() => setTries((n) => n + 1)}>
            <RotateCw size={13} aria-hidden="true" />
            Try again
          </button>
        </div>
      ) : shown === "page" && read.frame ? (
        <HtmlFrame key={read.frame} frame={read.frame} height={420} title={item.name} />
      ) : (
        <div className="artifact-preview artifact-source"><CodeView text={read.text} language="xml" wrap={false} label={item.name + " source"} /></div>
      )}
    </div>
  );
}

function ArtifactPreview({ item, host, local }: { item: Artifact; host: string; local: boolean }) {
  const key = mediaKey(item, host, local);
  if (isHtmlFile(item)) return <PagePreview key={key} item={item} local={local} />;
  return <FilePreview key={key} item={item} host={host} local={local} />;
}

/** How much of a text file a preview reads: one piece. More is cut, and the preview says so. */
const TEXT_PREVIEW = 512 * 1024;
/** Whether a file is shown as text: a text type, or a name a code language is known for. */
const isTextFile = (item: Artifact) => item.mime.startsWith("text/") || item.mime === "application/json" || item.mime === "application/xml" || !!codeLanguage(item.name);

/** A text file's start, as code (numbered, colored by its language) with a wrap switch, and a note when it is cut. */
function TextPreview({ item, text, shown }: { item: Artifact; text: string; shown: number }) {
  const language = codeLanguage(item.name);
  const [wrap, setWrap] = useState(!language);
  const note = cutNote(shown, item.size);
  return (
    <div className="artifact-preview artifact-code">
      <div className="code-tools">
        <span>{note ?? ""}</span>
        <button type="button" aria-pressed={wrap} onClick={() => setWrap((on) => !on)} title="Wrap long lines">
          <WrapText size={13} aria-hidden="true" /> Wrap
        </button>
      </div>
      <CodeView text={text} language={language} wrap={wrap} label={item.name} />
    </div>
  );
}

function FilePreview({ item, host, local }: { item: Artifact; host: string; local: boolean }) {
  const [text, setText] = useState<{ text: string; shown: number }>();
  const [mediaData, setMediaData] = useState<string>();
  const [imageData, setImageData] = useState<string>();
  const [previewError, setPreviewError] = useState(false);
  useEffect(() => {
    let disposed = false;
    let mediaUrl: string | undefined;
    setText(undefined);
    setMediaData(undefined);
    setImageData(undefined);
    setPreviewError(false);
    const textLike = isTextFile(item);
    if (item.kind === "image" || item.mime === "application/pdf") {
      void loadThumbnailUrl(item, host, local, 160).then(async (thumbnail) => {
        if (disposed) return;
        // Headless hosts may not provide thumbnails. Reuse the bounded chat picture in that case.
        const fallback = item.kind === "image" && item.size != null && item.size <= INLINE_PICTURE_MAX;
        const image = thumbnail ?? (fallback ? await loadPictureUrl(item, host, local) : null);
        if (disposed) return;
        if (image) setImageData(image);
        else setPreviewError(true);
      });
    } else if (item.kind === "video" || item.kind === "audio") {
      void window.botkins.artifactMedia(item.id, local ? item.path : undefined).then((url) => {
        if (disposed) {
          void window.botkins.closeArtifactMedia(url).catch(() => {});
          return;
        }
        mediaUrl = url;
        setMediaData(url);
      }, () => { if (!disposed) setPreviewError(true); });
    } else if (textLike) {
      void readPreviewBytes(item, local, TEXT_PREVIEW).then((bytes) => {
        if (!disposed) setText({ text: new TextDecoder().decode(bytes), shown: bytes.byteLength });
      }, () => { if (!disposed) setText({ text: "Preview unavailable.", shown: 0 }); });
    }
    return () => {
      disposed = true;
      if (mediaUrl) void window.botkins.closeArtifactMedia(mediaUrl).catch(() => {});
    };
  }, [item.id, item.path, item.mime, item.kind, item.name, local, host]);
  if (item.kind === "image" || item.mime === "application/pdf") return <div className="artifact-preview">{imageData ? <img src={imageData} alt={item.name} className="artifact-preview-image" /> : <p>{previewError ? "Preview unavailable." : "Loading preview…"}</p>}</div>;
  if (item.kind === "video") return <div className="artifact-preview">{mediaData ? <video controls preload="metadata" src={mediaData} className="artifact-preview-media" /> : <p>{previewError ? "Preview unavailable." : "Loading video preview…"}</p>}</div>;
  if (item.kind === "audio") return <div className="artifact-preview">{mediaData ? <audio controls preload="metadata" src={mediaData} /> : <p>{previewError ? "Preview unavailable." : "Loading audio preview…"}</p>}</div>;
  if (!isTextFile(item)) return <div className="artifact-preview"><p>Preview opens in the default app.</p></div>;
  if (!text) return <pre className="artifact-preview artifact-text">Loading preview…</pre>;
  if (!text.shown) return <pre className="artifact-preview artifact-text">{text.text}</pre>;
  return <TextPreview item={item} text={text.text} shown={text.shown} />;
}

function Body({ chatId, id, away, kind, className, children }: { chatId: string; id: string; away?: boolean; kind?: PanePanel["kind"]; className?: string; children: ReactNode }) {
  return (
    <div
      className={"pane-body" + (className ? " " + className : kind ? " " + kind : " details") + (away ? " away" : "")}
      id={bodyId(chatId, id)}
      role="tabpanel"
      aria-labelledby={tabId(chatId, id)}
      inert={away || undefined}
    >
      {children}
    </div>
  );
}

function TablePanel({ panel }: { panel: PanePanel }) {
  const columns = panel.columns ?? [];
  const rows = panel.rows ?? [];
  return (
    <div className="pane-table" tabIndex={0} aria-label={panel.title}>
      <A2uiSurface chatId="" readOnly panel="table" surface={panelSurface({ type: "table", columns, rows })} />
    </div>
  );
}

/** A website in the app's viewer, with a small bar: back, forward, reload, the address, and Open in browser. */
function WebPanel({ panel }: { panel: PanePanel }) {
  const ref = useRef<Viewer>(null);
  const [address, setAddress] = useState(panel.url ?? "");
  const [loading, setLoading] = useState(true);
  const [shown, setShown] = useState(false);
  const [failed, setFailed] = useState(false);
  const [history, setHistory] = useState({ back: false, forward: false });
  // The bot sent this panel to another address: the viewer goes there.
  useEffect(() => {
    setAddress(panel.url ?? "");
    setFailed(false);
  }, [panel.url]);
  useEffect(() => {
    const view = ref.current;
    if (!view) return;
    const moved = (e: Event) => {
      const event = e as Event & { url: string; isMainFrame?: boolean };
      if (event.type === "did-navigate-in-page" && event.isMainFrame === false) return;
      setAddress(event.url);
      try {
        setHistory({ back: view.canGoBack(), forward: view.canGoForward() });
      } catch {
        // Not ready yet; the next navigation says.
      }
    };
    const start = () => {
      setLoading(true);
      setFailed(false);
    };
    const stop = () => {
      setLoading(false);
      setShown(true);
    };
    const fail = (e: Event) => {
      const event = e as Event & { errorCode: number; isMainFrame: boolean };
      // -3 is a load that was replaced by another one (a redirect, a new address): not a failure.
      if (event.isMainFrame && event.errorCode !== -3) setFailed(true);
    };
    view.addEventListener("did-navigate", moved);
    view.addEventListener("did-navigate-in-page", moved);
    view.addEventListener("did-start-loading", start);
    view.addEventListener("did-stop-loading", stop);
    view.addEventListener("did-fail-load", fail);
    return () => {
      view.removeEventListener("did-navigate", moved);
      view.removeEventListener("did-navigate-in-page", moved);
      view.removeEventListener("did-start-loading", start);
      view.removeEventListener("did-stop-loading", stop);
      view.removeEventListener("did-fail-load", fail);
    };
  }, []);
  const call = (fn: (view: Viewer) => void) => {
    try {
      if (ref.current) fn(ref.current);
    } catch {
      // The viewer isn't ready yet.
    }
  };
  const openOutside = () => void window.botkins.openLink(address || panel.url || "").catch(() => {});
  if (!panel.url) return null;
  return (
    <div className="pane-web">
      <div className="pane-webbar" role="toolbar" aria-label="Website">
        <button type="button" className="pane-tool" aria-label="Back" title="Back" disabled={!history.back} onClick={() => call((v) => v.goBack())}>
          <ArrowLeft size={15} aria-hidden="true" />
        </button>
        <button type="button" className="pane-tool" aria-label="Forward" title="Forward" disabled={!history.forward} onClick={() => call((v) => v.goForward())}>
          <ArrowRight size={15} aria-hidden="true" />
        </button>
        <button type="button" className="pane-tool" aria-label="Reload" title="Reload" onClick={() => call((v) => v.reload())}>
          <RotateCw size={14} aria-hidden="true" />
        </button>
        <span className="pane-address" title={address} aria-label="Address">
          {address}
        </span>
        <button type="button" className="pane-tool" aria-label="Open in browser" title="Open in browser" onClick={openOutside}>
          <ExternalLink size={14} aria-hidden="true" />
        </button>
        {loading && <i className="pane-loading-line" aria-hidden="true" />}
      </div>
      <div className="pane-web-page">
        <webview ref={ref as Ref<HTMLWebViewElement>} partition={VIEWER_PARTITION} src={panel.url} title={panel.title} />
        {failed ? (
          <div className="pane-web-state failed" role="alert">
            <TriangleAlert size={18} aria-hidden="true" />
            <p>This page couldn't be shown.</p>
            <button type="button" className="secondary" onClick={openOutside}>
              <ExternalLink size={13} aria-hidden="true" />
              Open in browser
            </button>
          </div>
        ) : (
          !shown && (
            <div className="pane-web-state" role="status">
              Loading the page…
            </div>
          )
        )}
      </div>
    </div>
  );
}
