// The work pane beside a chat (docs/SIDE_PANE.md; Face spec pages 15, 23 to 25). It holds one thing
// to look at: a panel a bot opened (a page it wrote, a table, a website, the live screen, a
// simulator), a file, a PDF, a pull request, an app. A detail (the bot's profile, the model, a
// turn's activity) lies over that for a while, and closing it gives the same thing back, with its
// zoom, selection and scroll. Panels live in the chat's state, so a phone sees the same ones; what
// the person does with them goes back through sidePane(). The rules are in desk/workPane.ts.
import { revealWord } from "./revealWord";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { Activity, AppWindow, ArrowLeft, ArrowRight, AtSign, ChevronDown, Copy, Ellipsis, ExternalLink, File, FileAudio, FileImage, FileText, FileVideo, Folder, GitFork, GitPullRequest, Globe, Info, Layers, ListChecks, Maximize2, Monitor, MonitorUp, Pin, PinOff, Pencil, RotateCw, Share, Smartphone, Table2, Trash2, TriangleAlert, Users, WrapText, X, type LucideIcon } from "lucide-react";
import { useMenu } from "./Pages";
import { usePanelRows, useRunDetail } from "./windowHistory";
import A2uiSurface from "./A2uiSurface";
import { panelSurface } from "./shared/legacyCard";
import { BotAvatar } from "./Avatar";
import { colorOf, lookOf, type AvatarState } from "./botkins";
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
import HtmlFrame, { type FrameAuthors } from "./HtmlFrame";
import LoadingGrid from "./LoadingGrid";
import { PageView, type OlderPage } from "./PageView";
import { PAGE_PREVIEW, pageTitle } from "./shared/pagePreview";
import { artifactSlot } from "./shared/artifactVersion";
import { type ArtifactPick, isHtmlFile, isMarkdownFile, isPdfFile, openRoute, pickArtifact } from "./shared/htmlFile";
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
import { usePublishRailChat } from "./ContextRail";
import { filterRunForWorkerLedger, withCommands, workOf, workersOf, type ChildWorkRow } from "./shared/childWork";
import type { ChatFiles } from "./ChatFileLink";
import { crewOf, storySteps, type StoryUpdate } from "./activityStory";
import { hasDispatches } from "./agentRailModel";
import { isVoiceTranscriptInterim } from "./chatTimeline";
import { RoutePanel } from "./TurnRoute";
// The Files view: a chat's workspace files, read-only ("workspace-files-v1"), and the code view its previews use.
import FilesPanel, { filesOffered } from "./FilesPanel";
import { CodeView } from "./CodeView";
import { codeLanguage, cutNote, prefetchable } from "./shared/fileTree";
import { cacheKey, createPrefetcher, FolderCache } from "./shared/folderCache";
import { modelLabel, useDefaultProvider } from "./ModelPicker";
import { listHost, useModelCatalog } from "./providers";
import { DetailSlot, type HostedDetail } from "./desk/WorkDetail";
import { useKeptSelection } from "./desk/useWorkPane";
import { onFreeEscape } from "./face/escape";
import { useFaceMotion } from "./face/useFaceMotion";
import { faceVars } from "./face/FaceChat";
import { authorIn, backDetail, enterDetail, frontPanel, openItem, workFront, type WorkDetailId, type WorkItem, type WorkLayout, type WorkState } from "./desk/workPane";
import { faceColors } from "./shared/face";
import type { Artifact, Bot, Chat, PanePanel, State } from "./types";
import "./blocks.css";
import "./sidepane.css";
import "./spaces.css";
import "./desk/workpane.css";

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
 * Calls `react(close, panelId)` for an ask of the pane of the chat on screen: `close` when a bot
 * closes it, else the panel to open, when the person pressed a button that opens it (`byPerson`) or
 * the rail opens it. A bot never opens the pane: its new panel waits with a dot on the header's work
 * button. Only a rise of `seq` counts. A chat seen for the first time takes the `seq` it has as
 * dealt with, unless the turn that asked is still running.
 */
export function usePaneAsk(state: State, chat: Chat, react: (close: boolean, panelId?: string | null) => void, visible: boolean) {
  const seq = chat.pane?.ask?.seq ?? 0;
  const latest = useRef(react);
  latest.current = react;
  // The rail over the message box reads the chat and opens the pane through this (ContextRail.tsx).
  usePublishRailChat(state, chat, (panelId) => latest.current(false, panelId));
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
    if (fresh && (ask.close || !ask.panelId || chat.pane?.panels.some(p => p.id === ask.panelId))) latest.current(!!ask.close, ask.panelId);
  }, [chat.id, seq, visible]);
}

const KIND_ICONS = { rich_ui: AppWindow, table: Table2, web: Globe, screen: MonitorUp, device: Smartphone } as const;
const KIND_NAMES = { rich_ui: "View", table: "Table", web: "Website", screen: "Screen", device: "Simulator" } as const;
/** The app's own views, by the names the pane's menu gives them. */
const VIEWS: Record<WorkItem | WorkDetailId, { title: string; icon: LucideIcon }> = {
  file: { title: "File", icon: File },
  files: { title: "Files", icon: Folder },
  artifacts: { title: "Artifacts", icon: Layers },
  pdf: { title: "PDF", icon: FileText },
  pull: { title: "Pull request", icon: GitPullRequest },
  app: { title: "App", icon: AppWindow },
  computer: { title: "Computer", icon: Monitor },
  chat: { title: "Chat details", icon: Info },
  plan: { title: "Plan", icon: ListChecks },
  activity: { title: "Activity", icon: Activity },
  crew: { title: "Agents in this turn", icon: Users },
  route: { title: "Route", icon: GitFork },
  agents: { title: "Agents", icon: Users },
  hosted: { title: "Details", icon: Info },
};
/** What the chat asked the pane to show of a turn's work, and what to select in it. A new `seq` asks again. */
export type Inspect = InspectTarget & { tab: "activity" | "crew" | "route" };
/** One worker selected from the chat's top Workers ledger. */
export type InspectWorker = { workerId: string; seq: number };
export type ShownFile = { item: Artifact; local: boolean };
const fileTitle = (item?: Artifact) => (!item ? VIEWS.file.title : isHtmlFile(item) ? pageTitle(item.name) : item.name);
const bodyId = (chatId: string, id: string) => "work-body-" + chatId + "-" + id;

export default function WorkPane({
  state,
  chat,
  bot,
  face,
  group,
  layout,
  work,
  change,
  close,
  remove,
  hosted,
  suggest,
  address,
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
  chatUpdates,
}: {
  /** The chat's updates, the seen ones too (ChatUpdates.tsx), listed in Activity. */
  chatUpdates?: ReactNode;
  state: State;
  chat: Chat;
  /** The chat's bot, for its details. In a channel, the Lead. */
  bot: Bot;
  face: AvatarState;
  /** A group chat has no details of one bot, and its work has several authors. */
  group: boolean;
  /** Beside the chat, or over it as a sheet or a whole page when there is no room for both. */
  layout: WorkLayout;
  /** What shows (desk/workPane.ts). The chat holds it, so nothing here is lost when the pane closes. */
  work: WorkState;
  change: (next: (work: WorkState) => WorkState) => void;
  /** The person closes what is in front: the details first, then the pane. */
  close: () => void;
  remove: (panel: PanePanel) => void;
  /** A detail that belongs to the window (desk/WorkDetail.tsx). */
  hosted?: HostedDetail;
  suggest?: (panel: PanePanel, author?: Bot) => void;
  /** Starts a message to one author of a channel's work. */
  address?: (author: Bot) => void;
  openComputer: () => void;
  openRoutines?: (target: { id?: string; botId?: string }) => void;
  openBot?: () => void;
  openChat?: (id: string, messageIndex?: number) => void;
  preview?: ShownFile;
  pull?: { url: string };
  app?: { title: string; cardId: string; view: ReactNode };
  /** A click in the chat on a turn's work: Activity, Crew or Route, on that turn. */
  inspect?: Inspect;
  /** A click on a worker in the top Workers ledger: opens it in Agents. */
  inspectWorker?: InspectWorker;
  /** The chat's latest turn: what Activity and Crew show until something in the chat is clicked. */
  latestRunId?: string;
  /** What the details show about the chat itself (ChatSide.tsx). */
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
  const front = workFront(work);
  const covered = work.details.length > 0;
  const root = useRef<HTMLElement>(null);
  const moving = useFaceMotion(root);
  const enter = (detail: WorkDetailId) => change((now) => enterDetail(now, detail));

  // ---- Panels: the one in front follows the app's state, unless the person is looking at something else.
  const asked = useRef<{ id: string; at: number } | undefined>(undefined);
  const show = (item: string) => {
    change((now) => openItem(now, item));
    // An earlier choice may still be on its way to the app, so `active` alone doesn't say what it knows.
    if (panels.some((p) => p.id === item) && (active !== item || (asked.current && asked.current.id !== item))) {
      asked.current = { id: item, at: Date.now() };
      paneAction(chat.id, "select", item);
    }
  };
  const shownPanel = panels.find((p) => p.id === work.item);
  const seenActive = useRef(active);
  useLayoutEffect(() => {
    if (seenActive.current === active) return;
    seenActive.current = active;
    // The app's answer to the person's own choice, or an older one still on its way.
    if (asked.current && Date.now() - asked.current.at < 2000) {
      if (asked.current.id === active) asked.current = undefined;
      return;
    }
    asked.current = undefined;
    // A detail gives back the item it covered, so a bot's new panel waits with its dot.
    const replaced = work.item !== undefined && !(work.item in VIEWS);
    if (active && !covered && replaced && work.item !== active && panels.some((p) => p.id === active)) change((now) => openItem(now, active));
  }, [active]);
  // The item is gone (its panel was removed, the app or the PDF closed): the next one, or nothing.
  const pdf = useSyncExternalStore(pdfStore.subscribe, () => {
    const request = pdfStore.get().current;
    return request?.chatId === chat.id && request.host === pdfHost(state) ? request : null;
  });
  const has: Record<WorkItem, boolean> = { file: !!preview, files: filesOffered(state), artifacts: true, pdf: !!pdf, pull: !!pull, app: !!app, computer: true };
  const present = (item: string | undefined) => item !== undefined && (panels.some((p) => p.id === item) || has[item as WorkItem] === true);
  const lost = work.item !== undefined && !present(work.item);
  const before = useRef<string | undefined>(undefined);
  const lastItem = useRef(work.item);
  if (lastItem.current !== work.item) {
    before.current = lastItem.current;
    lastItem.current = work.item;
  }
  useLayoutEffect(() => {
    if (!lost) return;
    const next = present(before.current) ? before.current : frontPanel(panels, active)?.id;
    change((now) => (now.item === work.item ? { ...now, item: next } : now));
  }, [lost, work.item]);
  // A PDF asked for from inside the pane (Files, Artifacts) comes to the front.
  const seenPdf = useRef(pdf);
  useLayoutEffect(() => {
    if (pdf && pdf !== seenPdf.current) change((now) => openItem(now, "pdf"));
    seenPdf.current = pdf;
  }, [pdf]);
  useLayoutEffect(() => {
    if (pdf) return registerPdfSlot(chat.id, front === "pdf");
  }, [chat.id, !!pdf, front === "pdf"]);
  // What comes to the front of the open pane is seen: its dot goes.
  useEffect(() => {
    if (shownPanel?.unseen && !covered) paneAction(chat.id, "select", shownPanel.id);
  }, [chat.id, shownPanel?.id, shownPanel?.unseen, covered]);

  // ---- A turn's work: which turn each of Activity, Crew and Route shows, and what was clicked to open it.
  const [targets, setTargets] = useState<{ activity?: InspectTarget; crew?: InspectTarget; route?: InspectTarget }>(() => (inspect ? { [inspect.tab]: inspect } : {}));
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | undefined>(() => inspectWorker?.workerId);
  useEffect(() => { if (inspect) setTargets((old) => ({ ...old, [inspect.tab]: inspect })); }, [inspect?.seq]);
  useEffect(() => { if (inspectWorker) setSelectedWorkerId(inspectWorker.workerId); }, [inspectWorker?.seq]);
  const chatWork = useMemo(() => (showsWorkers(state) ? workOf(state.childWork, chat.id, chat) : []), [state.childWork, state.remote?.using, chat.id, chat.main, chat.activeFork]);
  const chatWorkers = useMemo(() => workersOf(chatWork, chat.id), [chatWork, chat.id]);
  const chatWorkerIds = useMemo(() => new Set(chatWorkers.map((w) => w.id)), [chatWorkers]);
  const workerRow: ChildWorkRow | undefined = (selectedWorkerId ? chatWorkers.find((w) => w.id === selectedWorkerId) : undefined) ?? chatWorkers[0];
  const runOf = (id?: string) => (id ? state.runs.find((r) => r.id === id && r.chatId === chat.id) : undefined);
  const latestRun = runOf(latestRunId);
  const awaitingRun = targets.activity?.runId === "" && Object.hasOwn(state.streams, chat.id);
  const activityRun = useRunDetail(awaitingRun && latestRun?.status !== "Working" ? undefined : runOf(targets.activity?.runId) ?? latestRun);
  useEffect(() => {
    if (!awaitingRun || !activityRun) return;
    setTargets(old => old.activity?.runId === "" ? { ...old, activity: { ...old.activity, runId: activityRun.id } } : old);
  }, [awaitingRun, activityRun?.id]);
  const crewRun = runOf(targets.crew?.runId) ?? latestRun;
  // Route is there only once a turn's tag opened it, and shows that turn.
  const routeRun = runOf(targets.route?.runId);
  const chatHost = listHost(state, chat.hostId);
  const scopedScreen = state.remote?.unifiedHosts?.find(h => h.id === chatHost);
  const { models } = useModelCatalog(chatHost);
  const defaultProvider = useDefaultProvider(chatHost);
  const filteredActivityRun = useMemo(() => (activityRun ? filterRunForWorkerLedger(withCommands(activityRun, chatWork), chatWorkerIds) : undefined), [activityRun, chatWork, chatWorkerIds]);
  const filteredCrewRun = useMemo(() => (crewRun ? filterRunForWorkerLedger(withCommands(crewRun, chatWork), chatWorkerIds) : undefined), [crewRun, chatWork, chatWorkerIds]);
  const crew = useMemo(() => (filteredCrewRun ? crewOf(filteredCrewRun) : null), [filteredCrewRun]);
  // The turn's updates: what the bot wrote before it moved on, keyed as the chat keys them. The window holds
  // the end of a long chat only, so an older turn's are read when its Activity is in front.
  const interim = usePanelRows(chat, "updates", front === "activity" ? activityRun?.id : undefined);
  const updates = useMemo<StoryUpdate[]>(
    () => (activityRun ? interim.filter((m) => !isVoiceTranscriptInterim(m)).map((m) => ({ key: "interim-" + m.at, at: m.time ?? activityRun.time, text: m.text })) : []),
    [interim, activityRun?.time],
  );
  const wrote = useMemo(() => !!activityRun && chat.messages.some((m) => m.interim && !isVoiceTranscriptInterim(m) && m.runId === activityRun.id && !!m.text.trim()), [chat.messages, activityRun?.id]);
  const hasActivity = !!filteredActivityRun && (filteredActivityRun.status === "Working" || storySteps(filteredActivityRun.steps, filteredActivityRun).length > 0 || !!filteredActivityRun.reasoning?.some((t) => t.text.trim()) || wrote || updates.length > 0 || hasDispatches(filteredActivityRun));

  // ---- The other views.
  const live = useLive();
  /** The header's place for the controls of a page in front. */
  const [pageTools, setPageTools] = useState<HTMLElement | null>(null);
  // The files here are on the chat's computer: this one, the one in use, or one of several shown together.
  const versioned = !!(state.remote?.using ? state.remote.using.capabilities?.includes(PAGE_PREVIEW) : !chatHost || chatHost === "local" || scopedScreen?.capabilities?.includes(PAGE_PREVIEW));
  /** The file opened from a list in the pane, over that list. */
  const [viewed, setViewed] = useState<ShownFile>();
  const pdfRequest = (item: Artifact, local: boolean) => ({ item, local, host: pdfHost(state), chatId: chat.id });
  const viewFile = (item: Artifact, local: boolean) => {
    if (isMarkdownFile(item)) return openMarkdown(item, local);
    if (isPdfFile(item)) return openPdf(pdfRequest(item, local));
    setViewed({ item, local });
    enter("file");
  };
  // The computer stays in the menu once it was opened.
  const [computerSeen, setComputerSeen] = useState(work.item === "computer");
  const project = chat.projectId && !memberTeam(state) && !state.remote?.using?.member ? state.projects?.find((p) => p.id === chat.projectId) : undefined;
  const botOf = (id: string) => state.bots.find((b) => b.id === id);
  // The chat's Computer control button: the computer the bots work on, shown in this pane. A team
  // member is not shown another person's computer.
  const using = state.remote?.using;
  const cardComputer: CardComputer | undefined = using?.member
    ? undefined
    : {
        name: using ? using.name : "This computer",
        state: using ? (using.state === "online" ? "Online" : "Offline") : "Ready",
        ok: !using || using.state === "online",
        shown: work.item === "computer",
        open: () => {
          setComputerSeen(true);
          show("computer");
        },
      };

  // ---- Everything there is to open, for the menu under the title.
  const titleOf = (id: string | undefined): string => {
    const panel = panels.find((p) => p.id === id);
    if (panel) return panel.title;
    if (id === "app" && app) return app.title;
    if (id === "pdf" && pdf) return pdf.item.name;
    if (id === "file") return fileTitle((work.details.includes("file") ? viewed : preview)?.item);
    if (id === "hosted" && hosted) return hosted.title;
    return VIEWS[id as WorkItem]?.title ?? "Work";
  };
  const items: { id: string; title: string; icon: LucideIcon; panel?: PanePanel }[] = [
    ...panels.map((panel) => ({ id: panel.id, title: panel.title, icon: KIND_ICONS[panel.kind], panel })),
    ...(["file", "pdf", "pull", "app"] as const).filter((id) => has[id]).map((id) => ({ id, icon: VIEWS[id].icon, title: id === "file" ? fileTitle(preview!.item) : titleOf(id) })),
    ...(computerSeen ? [{ id: "computer", ...VIEWS.computer }] : []),
  ];
  const lists = [...(has.files ? ["files" as const] : []), "artifacts" as const].map((id) => ({ id, ...VIEWS[id] }));
  const about = ([
    ...(group ? [] : ["chat"]),
    ...(details?.todos.length || project?.todos.length ? ["plan"] : []),
    ...(hasActivity || chatUpdates ? ["activity"] : []),
    ...(workerRow ? ["agents"] : []),
    ...(crew ? ["crew"] : []),
    ...(routeRun ? ["route"] : []),
  ] as WorkDetailId[]).map((id) => ({ id, ...VIEWS[id] }));
  const unseen = items.filter((i) => i.panel?.unseen && i.id !== front).length;
  const chooser = useMenu();
  const choose = (e: React.MouseEvent<HTMLElement>) => chooser.show(e, "Open in this pane", [
    ...items.map((t) => ({
      label: t.title + (t.panel?.unseen && t.id !== front ? " · New" : ""), icon: t.icon, checked: t.id === front, run: () => show(t.id),
    })),
    ...(items.length ? ["separator" as const] : []),
    ...lists.map((t) => ({ label: t.title, icon: t.icon, checked: t.id === front, run: () => show(t.id) })),
    ...(about.length ? ["separator" as const] : []),
    ...about.map((t) => ({ label: t.title, icon: t.icon, checked: t.id === front, run: () => enter(t.id) })),
  ]);

  // A bot's panel opened to fill the window (SpacePanelOpen.tsx). While it is open the pane shows a
  // note in its place, so a website or page isn't loaded twice.
  const [full, setFull] = useState<string | null>(null);
  const fullPanel = full ? panels.find((p) => p.id === full) : undefined;
  useEffect(() => {
    if (full && !fullPanel) setFull(null);
  }, [full, fullPanel]);
  const [compactId, setCompactId] = useState<string>();
  const panelInFront = covered ? undefined : shownPanel;
  const compact = !!shownPanel && compactId === shownPanel.id;
  const more = useMenu();
  const pin = (panel: PanePanel) => paneAction(chat.id, panel.pinned ? "unpin" : "pin", panel.id);
  const moreItems = (panel: PanePanel) => [
    ...(panel.kind === "screen" || panel.kind === "device" ? [] : [{ label: compact ? "Desktop width" : "Phone width", icon: compact ? Monitor : Smartphone, run: () => setCompactId(compact ? undefined : panel.id) }]),
    { label: "Full screen (" + (MOD === "⌘" ? "⇧⌘F" : "Ctrl+Shift+F") + ")", icon: Maximize2, run: () => setFull(panel.id) },
    { label: panel.pinned ? "Stop keeping in front" : "Keep in front", icon: panel.pinned ? PinOff : Pin, run: () => pin(panel) },
    "separator" as const,
    { label: "Remove from this chat…", icon: Trash2, danger: true, run: () => remove(panel) },
  ];

  // ---- Authors. Pointing at a part shows who made it; a press keeps them. Neither touches the draft
  // or who it goes to: only "Write to" does, and it puts the name in the message.
  const members = useMemo(() => (group ? (chat.botIds?.length ? chat.botIds : [bot.id]).flatMap((id) => state.bots.find((b) => b.id === id) ?? []) : []), [group, chat.botIds, bot.id, state.bots]);
  const [pointed, setPointed] = useState<string>();
  const [pinned, setPinned] = useState<string>();
  useEffect(() => { setPointed(undefined); setPinned(undefined); }, [work.item, chat.id]);
  const maker = shownPanel ? botOf(shownPanel.botId) : undefined;
  const author = (group && members.find((m) => m.id === (pointed ?? pinned))) || maker;
  const marked = group && !!(pointed ?? pinned);
  const inkOf = (b: Bot) => faceColors(lookOf(b), colorOf(b)).fill;
  const frameAuthors = useMemo<FrameAuthors | undefined>(() => (group ? {
    marked: marked && author ? { names: [author.id, author.name], color: inkOf(author) } : undefined,
    tell: (phase, said) => {
      const who = authorIn(members, said);
      if (phase === "out") return setPointed(undefined);
      if (phase === "clear") return setPinned(undefined);
      if (!who) return;
      if (phase === "over") setPointed(who.id);
      else setPinned((now) => (now === who.id ? undefined : who.id));
    },
  } : undefined), [group, members, marked, author?.id, author?.name]);

  // ---- Keys and focus.
  const cover = layout !== "split";
  const back = () => (front === "hosted" && hosted ? hosted.close() : change(backDetail));
  const escape = () => {
    if (pinned && !covered) setPinned(undefined);
    else close();
  };
  const escapeNow = useRef(escape);
  escapeNow.current = escape;
  useEffect(() => {
    // F6 goes to the next pane: from the chat to its work and back to the message box.
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "F6" || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const inside = e.target instanceof Element && !!root.current?.contains(e.target);
      const to = inside ? !cover && root.current?.parentElement?.querySelector<HTMLElement>(".composer textarea") : root.current?.querySelector<HTMLElement>(".work-name");
      if (to) { e.preventDefault(); to.focus(); }
    };
    document.addEventListener("keydown", key);
    // Escape with nothing nearer to close unwinds the pane. On the document, so the page's own way
    // back (FaceEscape, on the window) sees that the press is taken.
    const stop = onFreeEscape(() => escapeNow.current(), document as unknown as Window, document, () => root.current);
    return () => {
      document.removeEventListener("keydown", key);
      stop();
    };
  }, [cover]);
  const onKeyDown = (e: KeyboardEvent) => {
    // ⇧⌘F on a panel in front opens it full screen; the opened panel takes the key from there.
    if (panelInFront && !full && isPanelFullscreenShortcut(e.nativeEvent)) {
      e.preventDefault();
      setFull(panelInFront.id);
    }
  };
  // A sheet, and a detail in either place, starts at its title; beside the chat an item leaves focus where it was.
  useLayoutEffect(() => {
    if (cover || covered) root.current?.querySelector<HTMLElement>(".work-name")?.focus({ preventScroll: true });
  }, [cover, front]);
  const itemBox = useRef<HTMLDivElement>(null);
  useKeptSelection(itemBox, covered);

  const panelBody = (panel: PanePanel, large: boolean) =>
    panel.kind === "device" ? (
      <DeviceSimulatorPanel
        state={state}
        chatId={chat.id}
        panel={panel}
        fullscreen={large}
        onPin={large ? undefined : () => pin(panel)}
        onFullscreen={large ? undefined : () => setFull(panel.id)}
      />
    ) : panel.kind === "web" ? (
      <WebPanel panel={panel} />
    ) : panel.kind === "table" ? (
      <TablePanel panel={panel} />
    ) : panel.kind === "rich_ui" ? (
      panel.frame ? (
        <div className="pane-rich">
          <HtmlFrame key={panel.frame} frame={panel.frame} height={large ? 720 : 480} title={panel.title} authors={large ? undefined : frameAuthors} />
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

  const itemBody = (id: string): ReactNode => {
    switch (id as WorkItem) {
      case "file": return preview && <FileView state={state} file={preview} openChat={openChat} versioned={versioned} slot={covered ? null : pageTools} />;
      case "files": return <FilesPanel state={state} chat={chat} preview={(item) => <ArtifactPreview item={item} host={state.remote?.using?.id ?? ""} local={false} versioned={versioned} />} />;
      case "artifacts": return <ArtifactsPanel bot={bot} chat={chat} state={state} openChat={openChat} view={viewFile} />;
      case "pull": return pull && <PullRequestPanel key={pull.url} url={pull.url} />;
      case "app": return app?.view;
      case "computer": return <ComputerPanel state={state} full={openComputer} watching={!!watching} />;
      default: return null;
    }
  };
  const detailBody = (id: WorkDetailId): ReactNode => {
    if (id === "hosted") return hosted && <DetailSlot />;
    if (id === "file") return viewed && <FileView state={state} file={viewed} openChat={openChat} versioned={versioned} slot={front === "file" ? pageTools : null} />;
    if (id === "chat") return !group && (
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
            ? { open: () => void window.botkins["simulators.open"]?.({ chatId: chat.id }).catch(() => {}) }
            : undefined
        }
        openMade={(item) => (item ? viewFile(item, false) : show("artifacts"))}
      />
    );
    if (id === "plan") return (
      <>
        {details?.todos.length ? (
          <section aria-label="Thread plan">
            <h3 className="group-label">This chat</h3>
            <TodoItems todos={details.todos} />
          </section>
        ) : !project && <p className="muted">No plan in this chat yet.</p>}
        {project && (
          <section aria-label="Project plan">
            <h3 className="group-label">{project.name}</h3>
            {project.description && <p>{project.description}</p>}
            {project.todos.length ? (
              <TodoItems todos={project.todos.map((t) => ({ id: t.id, title: t.text, status: t.done ? "done" : "pending" }))} />
            ) : <p className="muted">No project to-dos yet.</p>}
          </section>
        )}
      </>
    );
    if (id === "agents") return workerRow
      ? <WorkerInspectorPanel state={state} rows={chatWorkers} selectedId={selectedWorkerId} select={setSelectedWorkerId} />
      : <p className="pane-empty">No agents are working in this chat.</p>;
    const updatesList = chatUpdates && (
      <section className="pane-updates">
        <h4>Updates</h4>
        {chatUpdates}
      </section>
    );
    if (id === "activity") return !hasActivity || !filteredActivityRun ? (updatesList || <p className="pane-empty">No activity to show for this turn.</p>) : (
      <>
      <ActivityPanel
        key={filteredActivityRun.id}
        run={filteredActivityRun}
        botName={bot.name}
        workers={chatWorkers}
        onWorker={(worker) => {
          setSelectedWorkerId(worker);
          enter("agents");
        }}
        updates={updates}
        files={files}
        bots={state.bots}
        tasks={state.tasks}
        openChat={openChat}
        target={targets.activity?.runId === filteredActivityRun.id ? targets.activity : undefined}
        onCrew={crew && filteredCrewRun?.id === filteredActivityRun.id ? (member) => {
          if (member) setTargets((old) => ({ ...old, crew: { runId: filteredActivityRun.id, select: member, seq: (old.crew?.seq ?? 0) + 1 } }));
          enter("crew");
        } : undefined}
      />
        {updatesList}
      </>
    );
    if (id === "crew") return !filteredCrewRun || !crew ? <p className="pane-empty">Nobody else worked on this turn.</p> : (
      <CrewPanel
        key={filteredCrewRun.id}
        run={filteredCrewRun}
        chatId={chat.id}
        botName={bot.name}
        botFace={<BotAvatar bot={bot} size={16} badge={false} />}
        target={targets.crew?.runId === filteredCrewRun.id ? targets.crew : undefined}
        canStop={canStopHelpers(state.remote?.using)}
      />
    );
    return routeRun && (
      <RoutePanel
        key={routeRun.id}
        run={group ? { ...routeRun, model: undefined } : routeRun}
        name={(model) => modelLabel({ model }, models, defaultProvider)}
        openAgent={crewOf(routeRun) ? (agent) => {
          if (chatWorkers.some(row => row.runId === routeRun.id && row.id === agent)) {
            setSelectedWorkerId(agent);
            return enter("agents");
          }
          setTargets((old) => ({ ...old, crew: { runId: routeRun.id, select: agent, seq: (old.crew?.seq ?? 0) + 1 } }));
          enter("crew");
        } : undefined}
      />
    );
  };
  const DETAIL_CLASS: Partial<Record<WorkDetailId, string>> = { plan: "plan chat-side-todos", activity: "inspect", crew: "inspect", route: "inspect", agents: "inspect", chat: "details", file: "file", hosted: "hosted" };

  const title = titleOf(front);
  const shownFile = front === "file" ? (covered ? viewed : preview)?.item : undefined;
  // The simulator has a bar of its own, a PDF has its Share and Save, and the live screen has no author.
  const panelBy = author && shownPanel && shownPanel.kind !== "device" && shownPanel.kind !== "screen" && (
    <footer className="work-by">
      {group ? (
        <button type="button" className="work-author" aria-pressed={pinned === author.id} title={pinned === author.id ? "Stop marking " + author.name + "’s work" : "Mark " + author.name + "’s work"}
          onPointerEnter={() => setPointed(author.id)} onPointerLeave={() => setPointed(undefined)}
          onFocus={() => setPointed(author.id)} onBlur={() => setPointed(undefined)}
          onClick={() => setPinned((now) => (now === author.id ? undefined : author.id))}>
          <AuthorLine author={author} lead={author.id === bot.id} />
        </button>
      ) : <div className="work-author"><AuthorLine author={author} /></div>}
      <div className="work-actions">
        {group && address && pinned === author.id && (
          <button type="button" className="work-action" onClick={() => address(author)}><AtSign size={15} aria-hidden="true" /><span>Write to {author.name}</span></button>
        )}
        {suggest && (shownPanel.kind === "rich_ui" || shownPanel.kind === "table") && (
          <button type="button" className="work-action" title="Suggest edits to this item" onClick={() => suggest(shownPanel, group && pinned === author.id ? author : undefined)}>
            <Pencil size={15} aria-hidden="true" /><span>Suggest edits</span>
          </button>
        )}
      </div>
    </footer>
  );
  // A page has the pane to itself: what this holds is in the header (PageActions).
  const fileBy = (file: ShownFile) => {
    if (isHtmlFile(file.item)) return null;
    const from = botOf(file.item.botId);
    return (
      <footer className="work-by">
        <div className="work-author">{from && <AuthorLine author={from} />}</div>
        <div className="work-actions"><FileActions state={state} file={file} openChat={openChat} /></div>
      </footer>
    );
  };
  return (
    <aside
      ref={root}
      className="work-pane face-roles"
      style={faceVars(faceColors(lookOf(bot), colorOf(bot)))}
      role={cover ? "dialog" : undefined}
      aria-modal={cover || undefined}
      aria-label={cover ? title : "Work"}
      data-layout={layout}
      data-moving={moving}
      data-view={panelInFront?.kind ?? front}
      data-page={(shownFile && isHtmlFile(shownFile)) || undefined}
      onKeyDown={onKeyDown}
    >
      <header className="work-head">
        {work.details.length > 1 && (
          <button type="button" className="work-round" aria-label={"Back to " + titleOf(work.details.at(-2))} title="Back" onClick={back}><ArrowLeft size={18} aria-hidden="true" /></button>
        )}
        {front === "hosted" || work.details.length > 1
          ? <h2 className="work-name" tabIndex={-1}>{title}</h2>
          : <h2>
              <button type="button" className="work-name" aria-haspopup="menu" aria-label={title + ". Open something else" + (unseen ? ", " + unseen + " new" : "")} title={title} onClick={choose}>
                <span>{title}</span><ChevronDown size={17} aria-hidden="true" />{unseen > 0 && <i className="pane-dot" aria-hidden="true" />}
              </button>
            </h2>}
        {chooser.node}
        {panelInFront && (
          <button type="button" className="work-round" aria-haspopup="menu" aria-label={"Options for " + title} title="Options" onClick={(e) => more.show(e, title, moreItems(panelInFront))}><Ellipsis size={18} aria-hidden="true" /></button>
        )}
        {more.node}
        <div className="page-tools" ref={setPageTools} />
        <button type="button" className="work-round work-close" aria-label={covered ? "Close " + title : "Close work"} title="Close" onClick={close}><X size={19} aria-hidden="true" /></button>
      </header>
      <div className="work-stage">
        {/* The item stays as it is under a detail: laid out, scrolled and loaded, only not painted. */}
        <div className="work-under" data-covered={covered} inert={covered || undefined}>
          <div className="work-item" ref={itemBox} data-compact={compact}
            style={marked && author && shownPanel?.kind !== "rich_ui" ? { "--author": inkOf(author) } as CSSProperties : undefined}
            data-author-shown={marked && !!shownPanel && shownPanel.kind !== "rich_ui"}>
            {/* A website stays loaded while another item is in front, so switching back doesn't reload it. */}
            {panels.map((panel) =>
              panel.id === work.item || panel.kind === "web" ? (
                <Body key={panel.id} chatId={chat.id} id={panel.id} title={panel.title} away={panel.id !== work.item} className={panel.kind}>
                  {panel.id === full ? <p className="pane-empty pane-full-note">Shown full screen.</p> : panelBody(panel, false)}
                </Body>
              ) : null,
            )}
            {pdf && <Body chatId={chat.id} id="pdf" title={pdf.item.name} away={work.item !== "pdf"} className="pdf-slot">{null}</Body>}
            {work.item && work.item !== "pdf" && !shownPanel && (
              <Body key={work.item} chatId={chat.id} id={work.item} title={titleOf(work.item)} className={work.item === "app" ? "pane-mcp" : work.item}>{itemBody(work.item)}</Body>
            )}
          </div>
          {panelBy}
          {work.item === "file" && preview && fileBy(preview)}
        </div>
        {work.details.map((id) => (
          <div key={id} className="work-detail" data-covered={id !== front} inert={id !== front || undefined}>
            <Body chatId={chat.id} id={"detail-" + id} title={titleOf(id)} className={DETAIL_CLASS[id]}>{detailBody(id)}</Body>
            {id === "file" && viewed && fileBy(viewed)}
          </div>
        ))}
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

function AuthorLine({ author, lead }: { author: Bot; lead?: boolean }) {
  return <>
    <BotAvatar bot={author} size={38} badge={false} animated={false} />
    <span><strong>{author.name}</strong>{(lead || author.role) && <small>{lead ? "Lead" : author.role}</small>}</span>
  </>;
}

/** One file, filling the pane. A file that changed on its computer is read again by its new version. */
function FileView({ file, versioned, slot, ...rest }: FileActionsProps & { versioned: boolean; /** The header's place for a page's controls (PageView.tsx), null while this file isn't in front. */ slot: HTMLElement | null }) {
  const { state } = rest;
  const [now, setNow] = useState(file.item);
  useEffect(() => setNow(file.item), [file.item]);
  const revision = state.artifacts?.revision;
  const first = useRef(revision);
  useEffect(() => {
    if (first.current === revision || file.local || !file.item.chatId) return;
    first.current = revision;
    let live = true;
    void window.botkins["artifacts.resolve"]({ chatId: file.item.chatId, paths: [file.item.path] })
      .then((r) => { if (live && r.items[0]?.path === file.item.path) setNow(r.items[0]); }, () => {});
    return () => { live = false; };
  }, [revision, file]);
  return <ArtifactPreview item={now} host={state.remote?.using?.id ?? ""} local={file.local} versioned={versioned} slot={slot}
    actions={(fail, older) => <PageActions {...rest} file={{ ...file, item: now }} fail={fail} older={older} />} />;
}

/** A file on another computer is copied here to open or save; its path means nothing on this one. */
const elsewhereIn = (state: State, item: Artifact) => !!state.remote?.using || item.id.startsWith("rh~");

type FileActionsProps = { state: State; file: ShownFile; openChat?: (id: string, messageIndex?: number) => void };

/** What a person can do with a file: `open` it in its own app, `keep` a copy or find it, and `more` in Botkins. */
function useFileActions({ state, file: { item, local }, openChat }: FileActionsProps, fail: (problem: string) => void) {
  const [adding, setAdding] = useState(false);
  const away = elsewhereIn(state, item);
  const run = (work: Promise<unknown>) => {
    fail("");
    void work.catch((e) => fail(e instanceof Error ? e.message : String(e)));
  };
  return {
    open: () => run(item.url ? artifactApi().openLink(item.url) : away ? artifactApi().artifactCopy(item.id, "open") : artifactApi().openChatPath(item.path, "open")),
    keep: [
      ...(item.url || local ? [] : [{ label: "Save a copy…", icon: FileText, run: () => run(artifactApi().artifactCopy(item.id, "save")) }]),
      ...(away || item.url ? [] : [{ label: revealWord(), icon: Folder, run: () => run(artifactApi().openChatPath(item.path, "reveal")) }]),
    ],
    more: [
      ...(item.chatId && openChat && !local ? [{ label: "Go to message", icon: Info, run: () => openChat(item.chatId!, item.messageIndex) }] : []),
      ...(canAddToProject(state) && !local ? [{ label: "Add to a project…", icon: Layers, run: () => setAdding(true) }] : []),
    ],
    copyPath: { label: "Copy path", icon: Copy, run: () => run(artifactApi().copyText(item.path)) },
    dialog: adding && <AddToProjectDialog state={state} artifact={item} close={() => setAdding(false)} />,
  };
}

function FileActions(props: FileActionsProps) {
  const { item } = props.file;
  const menu = useMenu();
  const [problem, setProblem] = useState("");
  const { open, keep, more, dialog } = useFileActions(props, setProblem);
  return <>
    {problem && <span role="alert" className="work-problem">{problem}</span>}
    <button type="button" className="work-action" onClick={open}><ExternalLink size={15} aria-hidden="true" /><span>{item.url ? "Open on claude.ai" : "Open"}</span></button>
    <button type="button" className="work-action icon" aria-haspopup="menu" aria-label={"More for " + item.name} title="More" onClick={(e) => menu.show(e, item.name, [...keep, ...more])}><Ellipsis size={17} aria-hidden="true" /></button>
    {menu.node}
    {dialog}
  </>;
}

/** The same for a page, in the pane's header: Share takes it out of Botkins, Options has the rest. */
function PageActions({ fail, older, ...props }: FileActionsProps & { fail: (problem: string) => void; older?: OlderPage }) {
  const { item } = props.file;
  const share = useMenu();
  const options = useMenu();
  const { open, keep, more, copyPath, dialog } = useFileActions(props, fail);
  return <>
    <button type="button" className="work-round" aria-haspopup="menu" aria-label="Share" title="Share"
      onClick={(e) => share.show(e, "Share", older
        // Opening or copying the file would hand out the newest page, not the one on screen.
        ? [{ label: "Save a copy of version " + older.version + "…", icon: FileText, run: older.save }]
        : [{ label: item.url ? "Open on claude.ai" : "Open in browser", icon: ExternalLink, run: open }, ...keep])}><Share size={18} aria-hidden="true" /></button>
    <button type="button" className="work-round" aria-haspopup="menu" aria-label={"Options for " + item.name} title="Options"
      onClick={(e) => options.show(e, item.name, [...more, copyPath])}><Ellipsis size={18} aria-hidden="true" /></button>
    {share.node}
    {options.node}
    {dialog}
  </>;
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

function ArtifactsPanel({ bot, chat, state, openChat, view }: { bot: Bot; chat: Chat; state: State; openChat?: (id: string, messageIndex?: number) => void; /** Shows a file over this list. */ view: (item: Artifact, local: boolean) => void }) {
  const [scope, setScope] = useState<"chat" | "bot">("chat");
  const [kind, setKind] = useState<"all" | "files" | "media">("all");
  const [items, setItems] = useState<Artifact[]>([]);
  const [folder, setFolder] = useState<Artifact | null>(null);
  // The previewed artifact and whether it is read by its path on this computer (shared/htmlFile.ts pickArtifact).
  const [pick, setPick] = useState<ArtifactPick<Artifact>>({ item: null, local: false, localIds: new Set() });
  const selected = pick.item;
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
  const enterFolder = (item: Artifact) => { setSelected(item); setFolder(item); };
  const elsewhere = (item: Artifact) => elsewhereIn(state, item);
  const show = (item: Artifact) => { setSelected(item); view(item, pick.localIds.has(item.id)); };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const open = (item: Artifact) => {
    const route = openRoute(item, elsewhere(item));
    // An HTML file opens as its rendered page here, with its code a button away.
    // A PDF opens in the editor and Markdown in its reader, from this list the same as from the chat.
    if (route === "preview" || route === "pdf" || route === "markdown") return show(item);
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
      onSelect={() => item.kind === "folder" ? enterFolder(item) : show(item)}
      onHover={item.kind === "folder" ? (on) => (on ? prefetch(item) : prefetcher.leave(item.id)) : undefined}
      onOpen={() => open(item)}
      onMenu={(x, y) => {
        setSelected(item);
        setContextMenu({ item, x, y });
      }}
    />
  ));
  return (
    <section className="artifacts-panel" aria-label="Artifacts">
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
        {/* The list reads itself again when its computer says something changed; an older one doesn't say. */}
        {(error || state.artifacts?.revision === undefined) && <button type="button" className="pane-tool" onClick={() => { artifactPages.clear(); void reload(true, true); }} aria-label="Refresh artifacts" title="Refresh"><RotateCw size={16} aria-hidden="true" /></button>}
      </div>
      {folder && <button type="button" className="artifact-back" onClick={() => setFolder(null)}>‹ All artifacts <span>{folder.name}</span></button>}
      {error ? <p className="pane-empty">{error}</p> : loading && !items.length ? <LoadingGrid compact label={folder ? "Opening " + folder.name : "Loading artifacts"} /> : !items.length ? <p className="pane-empty">{folder ? "Nothing in this folder." : "No artifacts yet."}</p> : <ul className="artifact-list">{rows}</ul>}
      {hasMore && <button type="button" className="artifact-more" onClick={() => void reload(false)}>Load more</button>}
      {contextMenu && (
        <ArtifactMenu
          menu={contextMenu}
          onClose={() => setContextMenu(null)}
          onOpen={() => { open(contextMenu.item); setContextMenu(null); }}
          onPreview={contextMenu.item.kind === "folder" ? undefined : () => { show(contextMenu.item); setContextMenu(null); }}
          onChat={contextMenu.item.chatId && openChat ? () => { openChat(contextMenu.item.chatId!, contextMenu.item.messageIndex); setContextMenu(null); } : undefined}
          onReveal={elsewhere(contextMenu.item) ? undefined : () => { reveal(contextMenu.item); setContextMenu(null); }}
          onSave={contextMenu.item.url ? undefined : () => { save(contextMenu.item); setContextMenu(null); }}
          onProject={projectsOffered ? () => { setToProject(contextMenu.item); setContextMenu(null); } : undefined}
        />
      )}
      {toProject && <AddToProjectDialog state={state} artifact={toProject} close={() => setToProject(null)} />}
    </section>
  );
}

function ArtifactRow({ item, selected, host, local, onSelect, onHover, onOpen, onMenu }: { item: Artifact; selected: boolean; host: string; local: boolean; onSelect: () => void; onHover?: (on: boolean) => void; onOpen: () => void; /** Everything else to do with it, at a point on screen: a right-click, or the button at the row's end. */ onMenu: (x: number, y: number) => void }) {
  const Icon = artifactIcon(item);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  useEffect(() => {
    if (item.kind !== "image" && item.kind !== "video" && item.mime !== "application/pdf") return;
    let live = true;
    void loadThumbnailUrl(item, host, local, 160).then((url) => { if (live) setThumbnail(url); });
    return () => { live = false; };
  }, [item, host, local]);
  return <li className={selected ? "selected" : ""} onDoubleClick={onOpen} onContextMenu={(event) => { event.preventDefault(); onMenu(event.clientX, event.clientY); }}>
    <button type="button" className="artifact-row" onClick={onSelect} onPointerEnter={onHover && (() => onHover(true))} onPointerLeave={onHover && (() => onHover(false))} onFocus={onHover && (() => onHover(true))} onBlur={onHover && (() => onHover(false))}>
      {thumbnail ? <img src={thumbnail} alt="" className="artifact-thumb" /> : <Icon size={22} aria-hidden="true" className="artifact-icon" />}
      <span className="artifact-copy">
        <strong>{item.name}</strong>
        <small>{[artifactSourceLabel[item.source], readableSize(item.size), readableTime(item.time), item.chatTitle].filter(Boolean).join(" · ")}</small>
      </span>
    </button>
    <button type="button" className="pane-tool artifact-options" aria-haspopup="menu" aria-label={"Options for " + item.name} title="Options"
      onClick={(event) => { const at = event.currentTarget.getBoundingClientRect(); onMenu(at.left, at.bottom); }} onDoubleClick={(event) => event.stopPropagation()}>
      <Ellipsis size={16} aria-hidden="true" />
    </button>
  </li>;
}

function ArtifactMenu({ menu, onClose, onOpen, onPreview, onChat, onReveal, onSave, onProject }: { menu: { item: Artifact; x: number; y: number }; onClose: () => void; onOpen: () => void; onPreview?: () => void; onChat?: () => void; onReveal?: () => void; onSave?: () => void; onProject?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  // What had the focus gets it back: the button at the row's end, for someone on the keyboard.
  const from = useRef(document.activeElement as HTMLElement | null).current;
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
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = [...box.current!.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: (at + 1) % list.length, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
    if (next !== undefined) list.at(next)?.focus();
    else if (event.key === "Escape" || event.key === "Tab") { onClose(); from?.focus(); }
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return createPortal(<div ref={box} className="artifact-menu" role="menu" aria-label={menu.item.name} style={pos ?? { left: menu.x, top: menu.y }} onKeyDown={keys} onContextMenu={(event) => event.preventDefault()}>
    <button type="button" role="menuitem" onClick={onOpen}>{menu.item.url ? "Open on claude.ai" : "Open"}</button>
    {onPreview && <button type="button" role="menuitem" onClick={onPreview}>Preview here</button>}
    {onChat && <button type="button" role="menuitem" onClick={onChat}>Go to message</button>}
    <hr role="separator" />
    {onSave && menu.item.kind !== "folder" && <button type="button" role="menuitem" onClick={onSave}>Save a copy…</button>}
    {onReveal && <button type="button" role="menuitem" onClick={onReveal}>{revealWord()}</button>}
    <button type="button" role="menuitem" onClick={() => { void navigator.clipboard?.writeText(menu.item.path); onClose(); from?.focus(); }}>Copy path</button>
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

/** A page keeps its view when its file changes: only another file is another view. */
function ArtifactPreview({ item, host, local, ...page }: { item: Artifact; host: string; local: boolean } & Omit<Parameters<typeof PageView>[0], "item" | "local">) {
  if (isHtmlFile(item)) return <PageView key={[host, local, artifactSlot(item)].join("\u0000")} item={item} local={local} {...page} />;
  return <FilePreview key={mediaKey(item, host, local)} item={item} host={host} local={local} />;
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

function Body({ chatId, id, title, away, className, children }: { chatId: string; id: string; title: string; away?: boolean; className?: string; children: ReactNode }) {
  return (
    <div className={"pane-body" + (className ? " " + className : "") + (away ? " away" : "")} id={bodyId(chatId, id)} role="group" aria-label={title} inert={away || undefined}>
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
