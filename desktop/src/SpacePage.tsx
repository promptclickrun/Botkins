// Spaces in the window ("spaces-v1"): the side menu's Spaces, a space's page and All spaces. The
// pure parts (names, tags, lines, lists) are in spaces.ts; the Share popover is in SpaceShare.tsx.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "glisse";
import {
  ArrowDown,
  ArrowUp,
  Download,
  Ellipsis,
  History,
  LayoutGrid,
  LayoutList,
  Lightbulb,
  Lock,
  MailOpen,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Rss,
  Share,
  Sun,
  Target,
  Trash2,
  Users,
  X,
} from "lucide-react";
import BoardPanel from "./Board";
import { MarkdownField } from "./MarkdownField";
import { useAsk, useMenu, type MenuItem } from "./Pages";
import { HostChip } from "./RemoteHosts";
import { Block, PanelCard, usePanelManager } from "./Today";
import SharePopover, { isOwner } from "./SpaceShare";
import NotesSheet from "./SpaceNotes";
import VersionsSheet, { exportPanelSnapshot } from "./SpaceVersions";
import OpenedPanel from "./SpacePanelOpen";
import { AppShortcuts, Gallery, useAppPins, useAppShare } from "./SpaceApps";
import { usePanelDrag, usePanelResize, useSpaceDrag } from "./SpaceArrange";
import { CadencePicker, ZoneInput, cronFromCadence } from "./Routines";
import { memberTeam, teamCan } from "./teamAccess";
import { SPACE_FULLSCREEN, spaceFullscreenKeyAction } from "./panelOpen";
import { MOD } from "./places";
import { changedSpaces } from "./unread";
import {
  accessTag,
  arrangePin,
  arrangeStep,
  askBot,
  changedLine,
  changedPanels,
  deleteQuestion,
  hasPanelSqlite,
  initial,
  lastLine,
  moveTargets,
  offlineComputersNote,
  panelChanged,
  panelProject,
  spaceIcon,
  spaceLine,
  spaceName,
  spaceReadSignature,
  spaceSections,
  spaceWhen,
  type SpaceContent,
  type SpaceStart,
  type SpaceSummary,
} from "./spaces";
import type { BoardItem, Cadence, State } from "./types";
import "./spaces.css";
import "./workspaces.css";

const api = window.botkins;
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
export { isOwner };

const ICONS = { today: Sun, feed: Rss, ideas: Lightbulb, goals: Target, shared: Users, grid: LayoutGrid };
export function SpaceIcon({ space, size = 20 }: { space: SpaceSummary; size?: number }) {
  const Icon = ICONS[spaceIcon(space)];
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" />;
}

/** Sets the person's pins: the order and pinned list with one space pinned or unpinned. */
export const setPinned = (spaces: SpaceSummary[], id: string, pin: boolean) => api["link.spaces.arrange"](arrangePin(spaces, id, pin));

/** The person: "owner", or their member id. */
export const personOf = (state: State) => memberTeam(state)?.me.memberId ?? "owner";

/** Move up and Move down for a pinned space, in its menu. `send` sends the new order. */
function moveItems(spaces: SpaceSummary[], id: string, send: (next: ReturnType<typeof arrangeStep>) => void): MenuItem[] {
  const up = arrangeStep(spaces, id, -1);
  const down = arrangeStep(spaces, id, 1);
  return [
    { label: "Move up", icon: ArrowUp, disabled: !up, run: () => send(up) },
    { label: "Move down", icon: ArrowDown, disabled: !down, run: () => send(down) },
  ];
}

/**
 * The side menu's Spaces: the heading and its +, the person's pinned spaces in their order, and
 * All spaces. Collapsed, each is its icon, as the places are.
 */
export function SidebarSpaces({
  state,
  collapsed,
  selected,
  openSpace,
  openAll,
  fail,
  fold,
}: {
  state: State;
  collapsed: boolean;
  /** The side column's fold button (src/SideColumn.tsx): with it, the label row is the column's head. */
  fold?: ReactNode;
  /** The open space's id, "all" for All spaces, or "". */
  selected: string;
  openSpace: (id: string) => void;
  openAll: () => void;
  fail: (e: unknown) => void;
}) {
  const dialogs = useAsk();
  const menu = useMenu();
  const spaces = state.spaces ?? [];
  const unreadSpaces = changedSpaces(spaces);
  // Pinned spaces are dragged up and down; a line shows where one lands.
  const drag = useSpaceDrag(spaces, fail);
  if (spaces.some(s => s.apps)) return <div className="app-shortcuts">
    <button className="side-row" aria-current={selected === "all" ? "page" : undefined} onClick={openAll}><LayoutGrid size={18} />Spaces</button>
    {spaces.filter(s => s.mine && s.builtin && s.builtin !== "today").map(s => <button className="side-row" key={s.id} aria-current={selected === s.id ? "page" : undefined} onClick={() => openSpace(s.id)}><SpaceIcon space={s} size={18} />{s.name}</button>)}
  </div>;
  async function create() {
    const name = await dialogs.ask({ title: "New space", confirm: "Create", field: { label: "Name", value: "", max: 40 } });
    if (!name) return;
    openSpace(await api["spaces.create"]({ name }));
  }
  function markAllSpacesRead() {
    if (unreadSpaces.length === 0) return;
    void Promise.all(unreadSpaces.map((s) => api["link.spaces.seen"](s.id))).catch(fail);
  }
  return (
    <>
      <div className={"sidebarlabel" + (fold ? " side-head" : "")}>
        {fold ? <h2 className="board-title">Spaces</h2> : <span className="nav-label">Spaces</span>}
        <span className="sidebarlabel-actions">
          {!collapsed && unreadSpaces.length > 0 && (
            <button aria-label="Mark all spaces as read" title="Mark all as read" onClick={markAllSpacesRead}>
              <MailOpen size={15} />
            </button>
          )}
          {teamCan(state, "today", "create") && (
            <button aria-label="New space…" title={collapsed ? "New space…" : undefined} onClick={() => void create().catch(fail)}>
              <Plus size={15} />
            </button>
          )}
          {fold}
        </span>
      </div>
      <nav aria-label="Spaces" className="spacenav">
        {drag.shown.map((s) => {
          const on = selected === s.id;
          const name = spaceName(s);
          return (
            <button
              key={s.id}
              className={on ? "selected" : ""}
              aria-current={on ? "page" : undefined}
              aria-description={s.changed > 0 ? "Changed" : undefined}
              onClick={() => openSpace(s.id)}
              onContextMenu={(e) =>
                menu.show(e, name, [
                  ...(s.changed > 0
                    ? [{ label: "Mark as read", icon: MailOpen, run: () => void api["link.spaces.seen"](s.id).catch(fail) }, "separator" as const]
                    : []),
                  ...moveItems(spaces, s.id, drag.send),
                  "separator",
                  { label: "Unpin", icon: PinOff, run: () => void setPinned(spaces, s.id, false).catch(fail) },
                ])
              }
              {...drag.row(s.id)}
            >
              <SpaceIcon space={s} size={collapsed ? 24 : 20} />
              <span className="nav-label">{name}</span>
              {s.changed > 0 && <i />}
            </button>
          );
        })}
        <button className={"spacenav-all" + (selected === "all" ? " selected" : "")} aria-current={selected === "all" ? "page" : undefined} onClick={openAll}>
          <LayoutList size={collapsed ? 24 : 20} className="spacenav-all-icon" aria-hidden="true" />
          <span className="nav-label">All spaces</span>
        </button>
      </nav>
      {menu.node}
      {dialogs.node}
    </>
  );
}

/** All spaces: Pinned, More and, for the owner, From members. */
export function AllSpaces({ state, openSpace, openNew, fail }: { state: State; openSpace: (id: string, panel?: string) => void; openNew: (id: string) => void; fail: (e: unknown) => void }) {
  const menu = useMenu();
  const spaces = state.spaces ?? [];
  const [adding, setAdding] = useState(false);
  const source = spaces.find(s => s.mine && s.builtin === "today" && s.apps);
  if (spaces.some(s => s.apps)) return <>
    <Gallery state={state} open={openSpace} fail={fail} create={source && teamCan(state, "agents", "chat") ? () => setAdding(true) : undefined} />
    {adding && source && <NewPanel standalone state={state} space={source} botId={state.bots[0]?.id ?? ""} close={() => setAdding(false)} opened={openNew} />}
  </>;
  // "From members" is what Admin mode shows the owner. A computer without Admin mode shows the owner everything, as before it.
  const { pinned, more, fromMembers } = spaceSections(spaces, isOwner(state) && state.adminMode !== false);
  const list = (title: string, items: SpaceSummary[]) =>
    items.length > 0 && (
      <section className="page-section space-group" aria-label={title} key={title}>
        <h2 className="group-label">{title}</h2>
        <ul className="group">
          {items.map((s) => {
            const name = spaceName(s);
            const items = (): MenuItem[] => [
              ...(s.changed > 0
                ? [{ label: "Mark as read", icon: MailOpen, run: () => void api["link.spaces.seen"](s.id).catch(fail) }, "separator" as const]
                : []),
              ...(s.pinned
                ? [...moveItems(spaces, s.id, (next) => next && void api["link.spaces.arrange"](next).catch(fail)), "separator" as const]
                : []),
              { label: s.pinned ? "Unpin" : "Pin", icon: s.pinned ? PinOff : Pin, run: () => void setPinned(spaces, s.id, !s.pinned).catch(fail) },
            ];
            return (
              <li key={s.id} className="group-row space-item" onContextMenu={(e) => menu.show(e, name, items())}>
                <button className="space-row" onClick={() => openSpace(s.id)}>
                  <span className="icon-tile space-tile">
                    <SpaceIcon space={s} size={17} />
                  </span>
                  <span className="row-main space-row-text">
                    <strong className="row-title">{name}</strong>
                    <small className="row-sub">{spaceLine(s)}</small>
                  </span>
                  {s.changed > 0 && <i className="space-dot" aria-label="Changed" />}
                </button>
                <button className="icon-btn menu-button" aria-label={"Options for " + name} aria-haspopup="menu" onClick={(e) => menu.show(e, name, items())}>
                  <Ellipsis size={17} />
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    );
  return (
    <div className="page all-spaces">
      <div className="page-head">
        <div className="page-heading">
          <h1 className="page-title">All spaces</h1>
        </div>
      </div>
      {list("Pinned", pinned)}
      {list("More", more)}
      {list("From members", fromMembers)}
      {menu.node}
    </div>
  );
}

const STARTS: { id: SpaceStart; label: string }[] = [
  { id: "checklist", label: "Checklist" },
  { id: "tracker", label: "Tracker" },
  { id: "chart", label: "Chart" },
  { id: "table", label: "Table" },
  { id: "notes", label: "Notes" },
  { id: "app", label: "App" },
];

/**
 * The sheet "New panel": a sentence, a bot, what to start from, the space it goes to and whether a
 * routine refreshes it. The owner also has the row Project (projects are the owner's): it starts on
 * the space's own project when the space has one, else on None, and the computer sets it as the
 * panel's project when the bot first publishes the panel. A member's sheet has no such row.
 */
export function NewPanel({ state, space, botId, close, opened, standalone = false }: { state: State; space: SpaceSummary; botId: string; close: () => void; opened: (chatId: string) => void; standalone?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [prompt, setPrompt] = useState("");
  const [spaceId, setSpaceId] = useState(space.id);
  const [start, setStart] = useState<SpaceStart | undefined>(standalone ? "app" : undefined);
  const [refresh, setRefresh] = useState(false);
  const [cadence, setCadence] = useState<Cadence>({ kind: "weekdays", time: "09:00" });
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  // The spaces a panel may be made in: the open one first, then every other the person can change.
  const choices = [space, ...(state.spaces ?? []).filter((s) => s.id !== space.id && !s.standalone && s.can !== "view")];
  const chosenSpace = choices.find((s) => s.id === spaceId) ?? space;
  const mergedSources = chosenSpace.merged?.sources ?? [];
  const defaultMergedHost =
    (state.remote?.settingsHost && mergedSources.some((s) => s.hostId === state.remote?.settingsHost)
      ? state.remote.settingsHost
      : undefined) ??
    (mergedSources.some((s) => s.hostId === "local") ? "local" : undefined) ??
    (mergedSources.length === 1 ? mergedSources[0].hostId : "");
  const [pickedHost, setPickedHost] = useState(defaultMergedHost);
  const targetHostId = chosenSpace.merged
    ? (pickedHost && mergedSources.some((s) => s.hostId === pickedHost) ? pickedHost : defaultMergedHost)
    : "";
  const hostBots =
    chosenSpace.merged && targetHostId
      ? state.bots.filter((b) => (b.hostId ?? "local") === targetHostId)
      : state.bots;
  const availableBots = hostBots.length > 0 ? hostBots : state.bots;
  const [bot, setBot] = useState(() => (availableBots.some((b) => b.id === botId) ? botId : (availableBots[0]?.id ?? "")));
  const selectedBot = availableBots.some((b) => b.id === bot) ? bot : (availableBots[0]?.id ?? "");
  const needsHostPick = !!chosenSpace.merged && mergedSources.length > 1 && !targetHostId;
  // A routine is a change to the space: a member needs Can manage for it.
  const canRefresh = teamCan(state, "today", "manage");
  // The owner's Project row. Until the person picks, it follows the chosen space's own project.
  const projects = isOwner(state) ? (state.projects ?? []) : [];
  const [pickedProject, setPickedProject] = useState<string | null | undefined>(undefined);
  const projectId = panelProject(pickedProject, chosenSpace, projects);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="space-sheet" aria-label={standalone ? "New space" : "New panel"} onCancel={close} onClose={close}>
      <div className="sectionhead">
        <h2>{standalone ? "New space" : "New panel"}</h2>
        <button type="button" aria-label="Close dialog" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !prompt.trim() || !selectedBot || needsHostPick) return;
          setBusy(true);
          setError("");
          try {
            const { chatId } = await api["spaces.newPanel"]({
              ...(standalone && { standalone: true }),
              spaceId,
              botId: selectedBot,
              prompt,
              ...(targetHostId && { hostId: targetHostId }),
              ...(start && { start }),
              ...(projectId && { projectId }),
              ...(refresh && canRefresh && { refresh: { cron: cronFromCadence(cadence), timezone: zone } }),
            });
            opened(chatId);
          } catch (e) {
            setError(clean(e));
            setBusy(false);
          }
        }}
      >
        <label htmlFor="space-panel-request">What should it show?</label>
        <MarkdownField id="space-panel-request" rows={3} autoFocus required maxLength={4000} value={prompt} change={setPrompt} />
        {mergedSources.length > 1 && (
          <label>
            Computer
            <select
              value={targetHostId}
              onChange={(e) => {
                setPickedHost(e.target.value);
                setBot("");
              }}
            >
              {!targetHostId && <option value="">Choose computer…</option>}
              {mergedSources.map((src) => (
                <option key={src.hostId} value={src.hostId}>
                  {src.hostId === "local" ? src.hostName + " (this computer)" : src.hostName}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Bot
          <select value={selectedBot} onChange={(e) => setBot(e.target.value)}>
            {availableBots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <div className="space-starts" role="group" aria-labelledby="space-start-label">
          <span id="space-start-label">Start from</span>
          <div>
            {STARTS.map((s) => (
              <button type="button" key={s.id} aria-pressed={start === s.id} onClick={() => setStart(start === s.id ? undefined : s.id)}>
                {s.label}
              </button>
            ))}
          </div>
        </div>
        {!standalone && choices.length > 1 && (
          <label>
            Space
            <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
              {choices.map((s) => (
                <option key={s.id} value={s.id}>
                  {spaceName(s)}
                </option>
              ))}
            </select>
          </label>
        )}
        {projects.length > 0 && (
          <label>
            Project
            <select value={projectId ?? ""} onChange={(e) => setPickedProject(e.target.value || null)}>
              <option value="">None</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {canRefresh && (
          <>
            <label>
              Refresh
              <select value={refresh ? "on" : "off"} onChange={(e) => setRefresh(e.target.value === "on")}>
                <option value="off">Off</option>
                <option value="on">On a schedule</option>
              </select>
            </label>
            {refresh && (
              <div className="space-refresh">
                <CadencePicker value={cadence} onChange={setCadence} allowOnce={false} />
                <ZoneInput value={zone} onChange={setZone} />
              </div>
            )}
          </>
        )}
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="ask-actions">
          <Button type="submit" variant="filled" className="lg-compact" disabled={busy || !prompt.trim() || !selectedBot || needsHostPick}>
            Create
          </Button>
        </div>
      </form>
    </dialog>
  );
}

const FULLSCREEN_HINT = MOD === "⌘" ? "⇧⌘F" : "Ctrl+Shift+F";

/**
 * A space in full screen: the space alone fills the window. The root carries
 * `data-fullscreen="space"` (the shell hides the side menu, the banners and its chrome by it), and
 * the window asks the OS for real full screen when it can. Escape, Exit and the OS leaving full
 * screen all end it; so does leaving the page. Nothing is saved: a space opens in the window.
 */
function useSpaceFullscreen(shell: RefObject<HTMLDivElement | null>) {
  const [on, setOn] = useState(false);
  const onRef = useRef(on);
  onRef.current = on;
  // Whether the OS full screen this page asked for is in effect, so its ending ends the space's.
  const os = useRef(false);
  const enter = () => {
    setOn(true);
    const root = document.documentElement;
    if (root.requestFullscreen && !document.fullscreenElement) void root.requestFullscreen().catch(() => {});
  };
  const exit = () => {
    setOn(false);
    if (document.fullscreenElement && document.exitFullscreen) void document.exitFullscreen().catch(() => {});
  };
  const toggle = () => (onRef.current ? exit() : enter());
  useEffect(() => {
    const root = document.documentElement;
    if (on) root.dataset.fullscreen = SPACE_FULLSCREEN;
    else if (root.dataset.fullscreen === SPACE_FULLSCREEN) delete root.dataset.fullscreen;
  }, [on]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = spaceFullscreenKeyAction(e, onRef.current, !!document.querySelector("dialog[open]"));
      if (!action) return;
      e.preventDefault();
      if (action === "toggle") toggle();
      else exit();
    };
    const onChange = () => {
      const inOs = !!document.fullscreenElement;
      if (os.current && !inOs && onRef.current) setOn(false);
      os.current = inOs;
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", onChange);
      const root = document.documentElement;
      if (root.dataset.fullscreen === SPACE_FULLSCREEN) delete root.dataset.fullscreen;
      if (os.current && document.fullscreenElement && document.exitFullscreen) void document.exitFullscreen().catch(() => {});
    };
  }, []);
  // The top row fades once the pointer rests, and comes back when it moves or a key is pressed. The
  // flag is set on the element itself, so a moving pointer costs no render.
  useEffect(() => {
    const el = shell.current;
    if (!on || !el) return;
    let timer = 0;
    const wake = () => {
      delete el.dataset.idle;
      clearTimeout(timer);
      timer = window.setTimeout(() => (el.dataset.idle = ""), 2500);
    };
    wake();
    el.addEventListener("pointermove", wake);
    window.addEventListener("keydown", wake);
    return () => {
      clearTimeout(timer);
      delete el.dataset.idle;
      el.removeEventListener("pointermove", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [on]);
  return { on, toggle, exit };
}

/** A space's page: its header and its panels (and cards). */
export function SpacePage({
  state,
  space,
  openApp,
  backToSpaces,
  focusPanel,
  open,
  openNew,
  openProject,
  boardChat,
  removed,
  fail,
}: {
  state: State;
  space: SpaceSummary;
  /** Panel key to scroll to and highlight once panels are loaded (e.g. from openSpace / botkins://space/<id>?panel=<key>). */
  focusPanel?: { key: string; n: number };
  openApp: (id: string, panel?: string) => void;
  backToSpaces: () => void;
  open: (chatId: string) => void;
  /** Opens a chat the computer just made. */
  openNew: (chatId: string) => void;
  openProject: (projectId: string) => void;
  boardChat: (botId: string, text: string, send: boolean, item?: BoardItem) => Promise<void>;
  /** After Delete space. */
  removed: () => void;
  fail: (e: unknown) => void;
}) {
  const [content, setContent] = useState<SpaceContent>();
  const heldSig = useRef("");
  const readSig = space.id + ":" + spaceReadSignature(space);
  // What changed is told against the visit before this one, so the line and dots stay while the page is open.
  const seenAt = useRef<number | undefined>(undefined);
  const changedAtOpen = useRef(space.changed);
  // The panels opened on their own: before this visit (the read's `seenItems`), and on this page.
  // Opening one clears its dot at once, and tells the computer, so it is not news on the phone either.
  const [openedItems, setOpenedItems] = useState<Record<string, number>>({});
  const [adding, setAdding] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [hidden, showHidden] = useState(false);
  const [highlightedPanelId, setHighlightedPanelId] = useState<string | null>(null);
  const handledFocusRef = useRef<string>("");
  /** The panel currently opened as a full-screen app, or null. */
  const shortcut = space.apps?.find(app => app.id === focusPanel?.key) ?? space.apps?.find(app => app.key === focusPanel?.key || space.standalone);
  const direct = !!space.apps && (!!space.standalone || !!focusPanel?.key);
  const appPins = useAppPins(state, fail);
  const appShare = useAppShare(state, fail);
  const [openedId, setOpenedId] = useState<string | null>(null);
  const openPanel = (id: string) => setOpenedId(id);
  const closePanel = () => direct ? backToSpaces() : setOpenedId(null);
  const menu = useMenu();
  const dialogs = useAsk();
  const name = spaceName(space);
  const panels = content?.id === space.id ? content.panels : [];
  const me = personOf(state);
  const [notesOf, setNotesOf] = useState("");
  const [versionsOf, setVersionsOf] = useState("");
  const view = space.can === "view";
  // Resizing, moving and putting panels in order are changes to the space: Can manage, on a space the person can change.
  const arrange = !view && teamCan(state, "today", "manage");
  const canNote = !view && teamCan(state, "today", "use");
  const reloadSpace = () => {
    void api["spaces.read"](space.id)
      .then((next) => setContent(next))
      .catch(fail);
  };
  const panelCap = (panel: Pick<SpaceContent["panels"][number], "hostId">) => hasPanelSqlite(state, panel.hostId);
  const storeFor = (panel: SpaceContent["panels"][number]) => {
    const dbOn = panelCap(panel) && !!panel.sqlite;
    return {
      state: panel.state ?? {},
      rev: panel.stateRev ?? 0,
      frameRev: panel.frameRev ?? panel.revision,
      ...(canNote && { set: (patch: Record<string, unknown>, label?: string) => api["spaces.patchState"](panel.id, patch, label).then((answer) => answer.rev) }),
      ...(dbOn && { dbQuery: (sql: string, params?: unknown[] | Record<string, unknown>) => api["spaces.dbQuery"](panel.id, sql, params) }),
      ...(dbOn && canNote && { dbExec: (sql: string, params?: unknown[] | Record<string, unknown>) => api["spaces.dbExec"](panel.id, sql, params) }),
    };
  };
  const grid = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const full = useSpaceFullscreen(shell);
  const manager = usePanelManager(panels, open, direct ? "Spaces" : name, (shown, close) => {
    const panel = panels.find((p) => p.id === shown.id);
    if (!panel) return null;
    const targets = arrange && !direct ? moveTargets(state.spaces ?? [], space, panel, me).filter(s => !s.standalone) : [];
    return (
      <>
        {!direct && <button
          onClick={() => {
            close();
            openedPanel(panel);
            openPanel(panel.id);
          }}
        >
          <Maximize2 size={16} />
          Open
        </button>}
        {targets.length > 0 && (
          <label>
            Space
            <select value={space.id} onChange={(e) => void moveTo(panel.id, e.target.value, close).catch(fail)}>
              <option value={space.id}>{name}</option>
              {targets.map((s) => (
                <option key={s.id} value={s.id}>
                  {spaceName(s)}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          onClick={() => {
            close();
            setNotesOf(panel.id);
          }}
        >
          <MessageSquare size={16} />
          Notes
        </button>
        {panelCap(panel) && (panel.blocks.some((b) => b.type === "html") || (panel.versionCount ?? 0) > 0) && (
          <button
            onClick={() => {
              close();
              setVersionsOf(panel.id);
            }}
          >
            <History size={16} />
            Versions
          </button>
        )}
        {panelCap(panel) && (
          <button
            onClick={() => {
              close();
              void exportPanelSnapshot(panel, dialogs, fail);
            }}
          >
            <Download size={16} />
            Share a snapshot
          </button>
        )}
      </>
    );
  }, direct ? {
    ...((!space.standalone || space.can === "own") && teamCan(state, "today", "delete") && { remove: async (id: string) => {
      if (space.standalone) await api["spaces.remove"](space.id);
      else await api.changePanel(id, "delete");
      backToSpaces();
    } }),
  } : undefined);
  const addAllowed = !space.apps && !view && teamCan(state, "today", "create") && teamCan(state, "agents", "chat");
  const bot = askBot(state.bots, panels);

  // The content is asked for, and asked again when the space's rev (or merged sources) changes.
  useEffect(() => {
    if (readSig === heldSig.current) return;
    let live = true;
    api["spaces.read"](space.id)
      .then((next) => {
        if (!live) return;
        if (seenAt.current === undefined) {
          seenAt.current = next.seenAt;
          if (next.seenItems) setOpenedItems((now) => ({ ...next.seenItems, ...now }));
          // Seen once it is read, so the read still says when it was opened before.
          if (!direct) void api["link.spaces.seen"](space.id).catch(fail);
        } else if (!document.hidden) {
          // A change that arrives while the person is here is seen too, so the space is not left
          // marked changed once they leave. The line and dots still tell it until then.
          if (!direct) void api["link.spaces.seen"](space.id).catch(fail);
        }
        heldSig.current = readSig;
        setContent(next);
      })
      .catch(fail);
    return () => {
      live = false;
    };
  }, [space.id, readSig]);
  // Who is here: told when the page comes into view, every 30 seconds while it stays, and on leaving.
  useEffect(() => {
    const id = space.id;
    const tell = () => void api["link.spaces.here"](document.hidden ? null : id).catch(() => {});
    tell();
    const timer = setInterval(() => !document.hidden && tell(), 30_000);
    document.addEventListener("visibilitychange", tell);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tell);
      void api["link.spaces.here"](null).catch(() => {});
    };
  }, [space.id]);

  const project = space.projectId ? state.projects?.find((p) => p.id === space.projectId) : undefined;
  // Once the space is read, the line counts its panels as the dots do, so a person's own tick or
  // note is not news to them. Before that, and for a space never opened, the computer's count.
  const changedSub = content && seenAt.current ? changedLine(changedPanels(panels, seenAt.current, me, openedItems), seenAt.current) : changedLine(Math.max(space.changed, changedAtOpen.current), seenAt.current);
  const offlineNote = offlineComputersNote(content?.offlineCount ?? space.merged?.offlineCount);
  const line = [changedSub, offlineNote].filter(Boolean).join(" · ") || null;
  const shown = panels.filter((p) => p.hidden === hidden);

  // Scroll to and highlight a panel targeted by openSpace({ space, panel }) or botkins://space/<id>?panel=<key>.
  useEffect(() => {
    if (direct || !focusPanel?.key || !content) return;
    const token = `${space.id}:${focusPanel.key}:${focusPanel.n}`;
    if (handledFocusRef.current === token) return;
    const wanted = focusPanel.key.trim();
    const target = panels.find((p) => p.key === wanted) ?? panels.find((p) => p.id === wanted);
    if (!target) return;
    if (target.hidden && !hidden) {
      showHidden(true);
      return;
    }
    handledFocusRef.current = token;
    setHighlightedPanelId(target.id);
    const raf = window.requestAnimationFrame(() => {
      const container = grid.current ?? shell.current;
      const el = container?.querySelector<HTMLElement>(`[data-panel-id="${CSS.escape(target.id)}"]`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    const timer = window.setTimeout(() => {
      setHighlightedPanelId((cur) => (cur === target.id ? null : cur));
    }, 3500);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [focusPanel?.key, focusPanel?.n, content, panels, space.id, hidden]);
  const panelHostCount = new Set(shown.map((p) => p.hostId).filter(Boolean)).size;
  const showPanelHosts = !!space.merged && panelHostCount >= 2;
  /** The person opened this panel (clicked in it): its dot clears, here and on their other devices. */
  function openedPanel(panel: SpaceContent["panels"][number]) {
    if (!panelChanged(panel, seenAt.current, me, openedItems)) return;
    // Up to the change it shows: a newer one brings the dot back.
    setOpenedItems((now) => ({ ...now, [panel.id]: panel.updatedAt }));
    void api["link.spaces.seen"](space.id, panel.id).catch(() => {});
  }
  const drag = usePanelDrag(
    shown.map((p) => p.id),
    space.id,
    grid,
    fail,
  );
  const resize = usePanelResize(grid, fail);
  const noted = panels.find((p) => p.id === notesOf);
  const versioned = panels.find((p) => p.id === versionsOf);
  const hiddenCount = view ? 0 : panels.filter((p) => p.hidden).length;
  const board = space.builtin && space.builtin !== "today" ? ({ feed: "feed", ideas: "idea", goals: "goal" } as const)[space.builtin] : undefined;

  function spaceMenu(): MenuItem[] {
    return [
      {
        label: "Rename",
        icon: Pencil,
        run: () =>
          void (async () => {
            const next = await dialogs.ask({ title: "Rename", confirm: "Rename", field: { label: "Name", value: space.name, max: 40 } });
            if (next && next !== space.name) await api["spaces.rename"](space.id, next);
          })().catch(fail),
      },
      ...(teamCan(state, "today", "delete")
        ? [
            "separator" as const,
            {
              label: "Delete space",
              icon: Trash2,
              danger: true,
              run: () =>
                void (async () => {
                  const ok = await dialogs.ask({ title: deleteQuestion(space.name, content ? panels.length : space.count), confirm: "Delete", danger: true });
                  if (!ok) return;
                  await api["spaces.remove"](space.id);
                  removed();
                })().catch(fail),
            },
          ]
        : []),
    ];
  }

  /** Moves a panel to the end of another space; into a space shared by link, after asking. */
  async function moveTo(panelId: string, spaceId: string, close: () => void) {
    const target = state.spaces?.find((s) => s.id === spaceId);
    if (!target || target.id === space.id) return;
    if (target.access === "link") {
      const ok = await dialogs.ask({ title: "Move to " + spaceName(target) + "?", body: "Anyone with the link will see this panel.", confirm: "Move" });
      if (!ok) return;
    }
    await api["spaces.movePanel"](panelId, { spaceId: target.id, before: null });
    close();
  }

  const opened = panels.find(p => p.id === (direct ? shortcut?.id : openedId));
  useEffect(() => {
    if (direct && opened && !document.hidden) void api["link.spaces.seen"](space.id, opened.id).catch(fail);
  }, [direct, space.id, opened?.id, opened?.updatedAt]);
  const openedNotes = opened?.notes?.length ?? 0;
  const openedBusy = !!opened?.refreshChatId && opened.refreshChatId in state.streams;
  const openedHtmlOnly = !!opened && opened.blocks.length > 0 && opened.blocks.every((b) => b.type === "html");
  const openedStore = opened ? storeFor(opened) : undefined;
  let body: ReactNode = null;
  if (content && !shown.length && !board && !hidden)
    body = addAllowed ? (
      <div className="today-empty today-blank">
        <span className="empty-icon">
          <LayoutGrid size={30} aria-hidden="true" />
        </span>
        <h2>Build your first panel</h2>
        <p>Ask a bot for a briefing, a table or a chart, kept fresh on a schedule.</p>
        <button className="btn primary" onClick={() => setAdding(true)}>
          New panel…
        </button>
      </div>
    ) : null;
  else if (shown.length)
    body = (
      <div ref={grid} className={"panel-grid" + (drag.dragging ? " arranging" : "")} {...(arrange ? drag.grid : {})}>
        {shown.map((p) => {
          const notes = p.notes?.length ?? 0;
          const place = arrange ? drag.panel(p.id) : undefined;
          return (
            <PanelCard
              key={p.id}
              state={state}
              panel={{ ...p, size: resize.sizeOf(p.id, p.size) }}
              outer={{
                ...place,
                ...({ "data-panel-id": p.id, "data-panel-key": p.key } as Record<string, unknown>),
                className:
                  [place?.className, resize.pulling === p.id && "pulling", highlightedPanelId === p.id && "panel-highlighted"]
                    .filter(Boolean)
                    .join(" ") || undefined,
                onClick: () => openedPanel(p),
              }}
              top={arrange ? drag.handle(p.id) : undefined}
              after={arrange && resize.corner(p)}
              fail={fail}
              readOnly={view}
              // An app panel keeps what people change in it. A person who may only look reads it.
              store={storeFor(p)}
              manage={view ? undefined : () => manager.manage(p.id)}
              when={(t) => spaceWhen(t)}
              badges={
                <>
                  {showPanelHosts && p.hostName && <HostChip name={p.hostName} local={p.hostId === "local"} />}
                  {p.blocks.some((b) => b.type === "html") && <span className="space-app">App</span>}
                  {panelChanged(p, seenAt.current, me, openedItems) && <i className="space-dot" aria-label="Changed" />}
                </>
              }
              tools={
                <>
                  {view && panelCap(p) && (p.blocks.some((b) => b.type === "html") || (p.versionCount ?? 0) > 0) && (
                    <button aria-label={"Versions of " + p.title} title="Versions" onClick={() => setVersionsOf(p.id)}>
                      <History size={16} />
                    </button>
                  )}
                  {view && panelCap(p) && (
                    <button aria-label={"Share a snapshot of " + p.title} title="Share a snapshot" onClick={() => void exportPanelSnapshot(p, dialogs, fail)}>
                      <Download size={16} />
                    </button>
                  )}
                  <button aria-label={"Open " + p.title} title="Open" onClick={() => openPanel(p.id)}>
                    <Maximize2 size={16} />
                  </button>
                </>
              }
              foot={p.last && <small className="space-last">{lastLine(p.last)}</small>}
              side={
                notes > 0 && (
                  <button className="space-notes" aria-label={notes === 1 ? "1 note" : notes + " notes"} onClick={() => setNotesOf(p.id)}>
                    <MessageSquare size={14} aria-hidden="true" />
                    {notes}
                  </button>
                )
              }
            />
          );
        })}
      </div>
    );

  const fullLabel = full.on ? "Exit full screen" : "Full screen";
  return (
    <div ref={shell} className={"space-shell" + (full.on ? " fullscreen" : "")}>
      {direct ? !opened && <div className="content space-page"><div className="page">
        <button className="btn soft" onClick={backToSpaces}>Back to Spaces</button>
        <p>{content ? "Space unavailable" : "Opening space…"}</p>
      </div></div> : <div className="content space-page">
        <div className="page wide space-body">
          {full.on ? (
            // In full screen the space is alone: its name and the way out, in a row that fades when idle.
            <div className="space-fullbar">
              <span className="icon-tile">
                <SpaceIcon space={space} size={16} />
              </span>
              <h1 className="space-fullbar-name">{name}</h1>
              {line && <span className="space-changed">{line}</span>}
              <button className="btn small soft space-fullscreen" aria-label="Exit full screen" title={"Exit full screen (" + FULLSCREEN_HINT + ")"} onClick={full.exit}>
                <Minimize2 size={15} aria-hidden="true" />
                Exit full screen
              </button>
            </div>
          ) : (
            <div className="page-head space-head">
              <div className="page-heading">
                <div className="space-title">
                  <h1 className="page-title">{name}</h1>
                  <span className="space-tag">
                    {space.access === "private" ? <Lock size={12} aria-hidden="true" /> : <Users size={12} aria-hidden="true" />}
                    {accessTag(space)}
                  </span>
                  {project && (
                    <button className="space-tag space-project" title="Open project" onClick={() => openProject(project.id)}>
                      <span className={"space-project-dot project-color " + (project.color ?? "")} aria-hidden="true" />
                      <span className="space-project-name">{project.name}</span>
                    </button>
                  )}
                </div>
                {line && <p className="page-sub space-changed">{line}</p>}
              </div>
              <div className="page-actions space-actions">
                {space.here.length > 0 && (
                  <span className="space-here" role="group" aria-label="Here now">
                    {space.here.slice(0, 5).map((p) => (
                      <span key={p.id} className="space-person" title={p.name} aria-label={p.name}>
                        {initial(p.name)}
                      </span>
                    ))}
                  </span>
                )}
                <button
                  className="icon-btn space-pin"
                  aria-label={space.pinned ? "Unpin" : "Pin"}
                  aria-pressed={space.pinned}
                  title={space.pinned ? "Unpin" : "Pin"}
                  onClick={() => void setPinned(state.spaces ?? [], space.id, !space.pinned).catch(fail)}
                >
                  <Pin size={17} fill={space.pinned ? "currentColor" : "none"} />
                </button>
                <button className="icon-btn space-fullscreen" aria-label={fullLabel} aria-pressed={full.on} title={fullLabel + " (" + FULLSCREEN_HINT + ")"} onClick={full.toggle}>
                  <Maximize2 size={17} aria-hidden="true" />
                </button>
                {space.can === "own" && !space.merged && (
                  <span className="space-share-anchor">
                    <button className="btn space-button" aria-expanded={sharing} aria-haspopup="dialog" onClick={() => setSharing(!sharing)}>
                      <Share size={15} />
                      Share
                    </button>
                    {sharing && <SharePopover state={state} space={space} name={name} close={() => setSharing(false)} />}
                  </span>
                )}
                {addAllowed && (
                  <button className="btn primary space-add" onClick={() => setAdding(true)}>
                    <Plus size={16} />
                    Add panel
                  </button>
                )}
                {space.can === "own" && !space.builtin && (
                  <button className="icon-btn menu-button space-menu" aria-label={"Options for " + name} aria-haspopup="menu" onClick={(e) => menu.show(e, name, spaceMenu())}>
                    <Ellipsis size={18} />
                  </button>
                )}
              </div>
            </div>
          )}
          {board && content && (
            <BoardPanel
              state={state}
              cards={content.cards}
              only={board}
              showHost={!!space.merged}
              targetSpace={space}
              fail={fail}
              startChat={boardChat}
            />
          )}
          {hiddenCount > 0 && (
            <div className="chip-row space-filters">
              <button className="chip" aria-pressed={!hidden} onClick={() => showHidden(false)}>
                {name}
              </button>
              <button className="chip" aria-pressed={hidden} onClick={() => showHidden(true)}>
                Hidden · {hiddenCount}
              </button>
            </div>
          )}
          {body}
        </div>
      </div>}
      {opened && (
        <OpenedPanel
          key={opened.id}
          title={opened.title}
          frameIds={opened.blocks.flatMap((b) => (b.type === "html" ? [b.frame] : []))}
          close={closePanel}
          navigation={direct && <>
            <button data-close className="side-row" onClick={backToSpaces}><LayoutGrid size={19} />Spaces</button>
            <AppShortcuts state={state} open={openApp} fail={fail} />
          </>}
          actions={
            <>
              {shortcut && <button title={appPins.ids.includes(opened.id) ? "Unpin from Home" : "Pin to Home"} aria-label={appPins.ids.includes(opened.id) ? "Unpin from Home" : "Pin to Home"} onClick={() => void appPins.toggle(shortcut)}>{appPins.ids.includes(opened.id) ? <PinOff size={16} /> : <Pin size={16} />}</button>}
              {shortcut && space.can === "own" && <button title="Share and invite" aria-label="Share and invite" onClick={() => void appShare.share(space, shortcut)}><Share size={16} /></button>}
              {!view && (
                <button
                  type="button"
                  aria-label={"Refresh " + opened.title}
                  title="Refresh"
                  disabled={openedBusy}
                  onClick={() => void api.refreshPanel(opened.id).catch(fail)}
                >
                  <RefreshCw size={15} className={openedBusy ? "spin" : undefined} aria-hidden="true" />
                </button>
              )}
              {(canNote || openedNotes > 0) && (
                <button
                  type="button"
                  className={openedNotes > 0 ? "space-opened-notes-btn has-count" : "space-opened-notes-btn"}
                  aria-label={openedNotes ? (openedNotes === 1 ? "1 note" : openedNotes + " notes") : "Notes"}
                  title="Notes"
                  onClick={() => setNotesOf(opened.id)}
                >
                  <MessageSquare size={15} aria-hidden="true" />
                  {openedNotes > 0 && <span>{openedNotes}</span>}
                </button>
              )}
              {view && panelCap(opened) && (opened.blocks.some((b) => b.type === "html") || (opened.versionCount ?? 0) > 0) && (
                <button
                  type="button"
                  aria-label={"Versions of " + opened.title}
                  title="Versions"
                  onClick={() => setVersionsOf(opened.id)}
                >
                  <History size={15} aria-hidden="true" />
                </button>
              )}
              {view && panelCap(opened) && (
                <button
                  type="button"
                  aria-label={"Share a snapshot of " + opened.title}
                  title="Share a snapshot"
                  onClick={() => void exportPanelSnapshot(opened, dialogs, fail)}
                >
                  <Download size={15} aria-hidden="true" />
                </button>
              )}
              {!view && (
                <button
                  type="button"
                  aria-label={"Manage " + opened.title}
                  title={opened.title}
                  onClick={() => manager.manage(opened.id)}
                >
                  <Ellipsis size={16} aria-hidden="true" />
                </button>
              )}
            </>
          }
        >
          {appPins.dialogs.node}{appShare.node}
          <div className={"space-app-stage" + (openedHtmlOnly ? " full-bleed" : " doc")}>
            {opened.blocks.map((block, i) => (
              <Block key={i} block={block} title={opened.title} store={openedStore} />
            ))}
          </div>
        </OpenedPanel>
      )}
      {adding && (
        <NewPanel
          state={state}
          space={space}
          botId={bot?.id ?? ""}
          close={() => setAdding(false)}
          opened={(chatId) => {
            setAdding(false);
            openNew(chatId);
          }}
        />
      )}
      {noted && <NotesSheet space={space} panel={noted} me={me} canWrite={canNote} close={() => setNotesOf("")} />}
      {versioned && <VersionsSheet panel={versioned} canRollback={arrange} onRolledBack={reloadSpace} close={() => setVersionsOf("")} />}
      {manager.node}
      {menu.node}
      {dialogs.node}
    </div>
  );
}
