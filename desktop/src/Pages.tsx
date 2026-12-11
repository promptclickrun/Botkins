import { showsWorkers, ThreadWorkers } from "./ChildWork";
import { workersByChat, type ChildWorkRow } from "./shared/childWork";
import { storageKey } from "./storage";
import { HostChip } from "./RemoteHosts";
import { useBotDrag } from "./useBotDrag";
import { useChatDrag } from "./useChatDrag";
import {
  activeChatIds,
  chatChips,
  chatGroups,
  chatsPageUnreadChats,
  chipOrderMoved,
  chipOrderWith,
  hasChatSections,
  isChatsPageUnread,
  isVisibleInChatList,
  movedSection,
  shownChip,
  type ChatChip,
  type ChatFilter,
  type ChatGroup,
} from "./chatSections";
import { useSectionForm } from "./ChatSectionEditor";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { isPrimaryPointerPress } from "./transcriptViewport";
import { placeMenu } from "./menuPlacement";
import { createPortal } from "react-dom";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileDown,
  FolderMinus,
  CircleAlert,
  Copy,
  Ellipsis,
  Eye,
  EyeOff,
  FolderGit2,
  FolderKanban,
  FolderInput,
  FolderPlus,
  Mail,
  MailOpen,
  MessageSquarePlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCw,
  Search,
  Star,
  Trash2,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { Button, Input, SearchField } from "glisse";
import { BotAvatar, activityLabel, botActivity, chatActivity, type AvatarState } from "./Avatar";
import { defaultRangeExtractor, useVirtualizer, type Range, type VirtualItem } from "@tanstack/react-virtual";
import { cardRuns, estimateSize, flattenChatList, previewOf, previewOfMessage, sameSetOr, shortTimeFrom, startOfDay, withKept, type ListGroup } from "./chatListItems";
import { useStableFunctions } from "./stable";
import "./chatlist.css";
import Skeleton from "./Skeleton";
import type { Bot, Chat, ChatSection, Section, State } from "./types";
import { memberTeam, teamCan } from "./teamAccess";
import { CHAT_EXPORT_FORMATS, canExportChat, exportChat } from "./chatExport";
import { skipReason, skippedLine, splitBulkSelection, toggleSelected, type SkipReason } from "./chatSelection";
import { botUnreadChats, unreadBotIds } from "./unread";
import { benchCount } from "./benchCount";
import "./agents.css";
import "./groups.css";
import "./home.css";
import { upcomingRuns, whenLabel } from "./Routines";

const api = () => window.botkins;

export const dateLabel = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** A list's time: the hour today, "Yesterday", the weekday this week, else the date. */
export function shortTime(time: number) {
  if (!time) return "";
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  if (time >= today) return new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (time >= today - 86400000) return "Yesterday";
  if (time >= today - 6 * 86400000) return new Date(time).toLocaleDateString(undefined, { weekday: "long" });
  return dateLabel(time);
}


/** Actions the list pages ask the shell to perform. */
/** How Threads opens a worker, and which one is open. */
export type WorkerLinks = { open: (row: ChildWorkRow) => void; selected?: string };

export type PageActions = {
  open: (chatId: string, messageIndex?: number) => void;
  botChat: (bot: Bot) => void;
  /** Marks every unread chat that counts toward this bot's side-menu dot as read. */
  markBotRead: (botId: string) => void;
  /** Marks every non-archived, non-panel unread chat across all bots as read. */
  markAllRead: () => void;
  mainChat: (botId: string) => void;
  addBot: () => void;
  newChat: () => void;
  /** Opens New chat with this project picked. */
  newChatIn?: (projectId: string) => void;
  showChats: () => void;
  /** Starts a new chat with this bot, even when it has older chats. */
  newChatWith: (botId: string) => void;
  /** Opens the bot page. */
  botPage: (botId: string) => void;
  /** Opens the bot page on the setup steps of its Proactive agent ("Who should <Bot> look out for?"), for right after a bot is made. */
  proactiveSetup: (botId: string) => void;
  /** Opens Settings on its Capabilities tab for this bot. */
  capabilities: (botId: string) => void;
  fail: (e: unknown) => void;
};

/* ------------------------------------------------------------------ menus */

export type MenuItem =
  | {
      label: string;
      icon?: LucideIcon;
      run?: () => void;
      danger?: boolean;
      disabled?: boolean;
      checked?: boolean;
      submenu?: MenuItem[];
    }
  | "separator";

type MenuRequest = {
  x: number;
  y: number;
  items: MenuItem[];
  label: string;
  from: HTMLElement | null;
  /** The opening button's top edge; the menu flips above it when it does not fit below. */
  above?: number;
};

/** A small context menu. Arrow keys move, Escape closes, ArrowRight/Enter opens a submenu. */
function Menu({ request, close }: { request: MenuRequest; close: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [stack, setStack] = useState<{ label: string; items: MenuItem[] }[]>([]);
  const [pos, setPos] = useState({ left: request.x, top: request.y });
  const level = stack.at(-1);
  const items = level?.items ?? request.items;
  useLayoutEffect(() => {
    // Its layout size: the enter animation scales the drawn box for its first frames.
    const el = box.current!;
    setPos(placeMenu(request, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }));
    box.current!.querySelector<HTMLButtonElement>("[role^=menuitem]:not(:disabled)")?.focus();
  }, [request, stack.length]);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) close();
    };
    const dismiss = () => close();
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [close]);
  function key(e: ReactKeyboardEvent<HTMLDivElement>) {
    const list = [...box.current!.querySelectorAll<HTMLButtonElement>("[role^=menuitem]:not(:disabled)")];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const move = (i: number) => list[(i + list.length) % list.length]?.focus();
    if (e.key === "ArrowDown") move(at + 1);
    else if (e.key === "ArrowUp") move(at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(list.length - 1);
    else if (e.key === "ArrowLeft" && stack.length) setStack((s) => s.slice(0, -1));
    else if (e.key === "ArrowRight") (document.activeElement as HTMLElement)?.dataset.submenu && (document.activeElement as HTMLElement).click();
    else if (e.key === "Escape") {
      if (stack.length) setStack((s) => s.slice(0, -1));
      else {
        close();
        request.from?.focus();
      }
    } else if (e.key === "Tab") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  return createPortal(
    <div
      ref={box}
      className="agent-menu context-menu"
      role="menu"
      aria-label={level?.label ?? request.label}
      style={pos}
      onKeyDown={key}
      onContextMenu={(e) => e.preventDefault()}
    >
      {level && (
        <button role="menuitem" className="menu-back" onClick={() => setStack((s) => s.slice(0, -1))}>
          <ChevronLeft size={15} />
          {level.label}
        </button>
      )}
      {items.map((item, i) =>
        item === "separator" ? (
          <hr key={i} />
        ) : (
          <button
            key={i}
            role={item.checked !== undefined ? "menuitemradio" : "menuitem"}
            aria-checked={item.checked}
            aria-haspopup={item.submenu ? "menu" : undefined}
            data-submenu={item.submenu ? "1" : undefined}
            disabled={item.disabled}
            className={item.danger ? "danger" : undefined}
            onClick={() => {
              if (item.submenu) setStack((s) => [...s, { label: item.label, items: item.submenu! }]);
              else {
                close();
                request.from?.focus();
                item.run?.();
              }
            }}
          >
            {item.checked !== undefined ? (
              <Check size={15} style={{ visibility: item.checked ? "visible" : "hidden" }} />
            ) : (
              item.icon && <item.icon size={15} />
            )}
            <span>{item.label}</span>
            {item.submenu && <ChevronRight size={14} className="menu-more" />}
          </button>
        ),
      )}
    </div>,
    request.from?.closest("dialog") ?? document.body,
  );
}

/** Opens a context menu from a ⋯ button pointerdown/click or a right-click. */
export function useMenu() {
  const [request, setRequest] = useState<MenuRequest>();
  const openedByPointerDown = useRef(0);
  const close = useRef(() => setRequest(undefined)).current;
  function show(e: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>, label: string, items: MenuItem[]) {
    if (e.type === "click" && e.detail > 0 && performance.now() - openedByPointerDown.current < 400) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.type === "pointerdown") {
      const pe = e as ReactPointerEvent<HTMLElement>;
      if (!isPrimaryPointerPress(pe)) return;
      openedByPointerDown.current = performance.now();
    }
    e.preventDefault();
    e.stopPropagation();
    const button = (e.target as HTMLElement).closest<HTMLElement>('.menu-button, button[aria-haspopup="menu"]');
    if (e.type === "contextmenu" || !button) {
      setRequest({ x: e.clientX, y: e.clientY, items, label, from: e.currentTarget.querySelector(".menu-button") });
    } else {
      const r = button.getBoundingClientRect();
      setRequest({ x: r.right - 210, y: r.bottom + 4, above: r.top, items, label, from: button });
    }
  }
  return { show, node: request && <Menu request={request} close={close} /> };
}

/* --------------------------------------------------------------- dialogs */

type Ask = {
  title: string;
  body?: string;
  confirm: string;
  danger?: boolean;
  /** Set to ask for text; the answer is the trimmed text. */
  field?: { label: string; value: string; max: number; emoji?: boolean };
};

function AskDialog({ ask, done }: { ask: Ask; done: (answer: string | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(ask.field?.value ?? "");
  useEffect(() => {
    ref.current?.showModal();
    if (ask.field?.emoji) void window.botkins.showEmojiPanel();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className="ask-dialog"
      aria-label={ask.title}
      onCancel={(e) => {
        e.preventDefault();
        done(null);
      }}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          done(ask.field ? value.trim() : "ok");
        }}
      >
        <h2>{ask.title}</h2>
        {ask.body && <p>{ask.body}</p>}
        {ask.field && (
          <label>
            {ask.field.label}
            <Input
              autoFocus
              required
              maxLength={ask.field.max}
              value={value}
              onValueChange={setValue}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
        )}
        <div className="ask-actions">
          <Button variant="glass" className="lg-compact" onClick={() => done(null)}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="filled"
            destructive={ask.danger}
            className="lg-compact"
            autoFocus={!ask.field}
            disabled={!!ask.field && !value.trim()}
          >
            {ask.confirm}
          </Button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}

/** Promise-based confirm and text prompts drawn as Botkins dialogs. */
export function useAsk() {
  const [current, setCurrent] = useState<{ ask: Ask; resolve: (v: string | null) => void }>();
  const ask = (a: Ask) =>
    new Promise<string | null>((resolve) => setCurrent({ ask: a, resolve }));
  const node = current && (
    <AskDialog
      ask={current.ask}
      done={(v) => {
        setCurrent(undefined);
        current.resolve(v);
      }}
    />
  );
  return { ask, node };
}
type AskFn = ReturnType<typeof useAsk>["ask"];

/* ------------------------------------------------------------ bot order */

/** The bot list in Bighelp's order: primary, pinned, each section, then the rest. Hidden bots are left out. */
export function arrangeBots(state: State) {
  const [primary, ...others] = state.bots;
  const visible = others.filter((b) => !b.hidden);
  const pinned = visible.filter((b) => b.pinned);
  const sections = (state.sections ?? []).map((section) => ({
    section,
    bots: visible.filter((b) => !b.pinned && b.sectionId === section.id),
  }));
  const known = new Set(sections.map((s) => s.section.id));
  const rest = visible.filter((b) => !b.pinned && !(b.sectionId && known.has(b.sectionId)));
  return { primary, pinned, sections, rest, hidden: others.filter((b) => b.hidden) };
}

const run = (actions: PageActions, p: Promise<unknown>) => void p.catch(actions.fail);
/** A call about chat sections: the computer's sentence is shown as it comes, without the window's wrapping. */
const runSection = (actions: PageActions, p: Promise<unknown>) =>
  void p.catch((e: unknown) => actions.fail((e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "")));
/** The computer's sentence for a failed section call, without the window's wrapping. */
const sectionFail = (actions: PageActions | undefined) => (e: unknown) =>
  actions?.fail((e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));

/** Whether the computer in use keeps a Main chat for each bot (every current one does). */
export const keepsMainChats = (state: State) => !state.remote?.using || state.remote.using.capabilities.includes("main-chat-v1");

/** The bot ⋯ menu, shared by bot cards, the sidebar and the bot page. */
export function botMenuItems(state: State, b: Bot, actions: PageActions, ask: AskFn): MenuItem[] {
  const primary = state.bots[0]?.id === b.id;
  const sections = state.sections ?? [];
  const hasUnread = botUnreadChats(state.chats, b.id).length > 0;
  const items: MenuItem[] = [
    ...(keepsMainChats(state) ? [{ label: "Main chat", icon: MessageSquarePlus, run: () => actions.mainChat(b.id) }] : []),
    { label: "New chat", icon: MessageSquarePlus, run: () => actions.newChatWith(b.id) },
    { label: "Bot page", icon: UserRound, run: () => actions.botPage(b.id) },
    ...(hasUnread ? [{ label: "Mark as read", icon: MailOpen, run: () => actions.markBotRead(b.id) }] : []),
    "separator",
    {
      label: b.pinned ? "Unpin" : "Pin",
      icon: b.pinned ? PinOff : Pin,
      run: () => run(actions, api().setBotFlags(b.id, { pinned: !b.pinned })),
    },
    {
      label: "Move to section",
      icon: FolderInput,
      submenu: [
        ...sections.map((s) => ({
          label: s.name,
          checked: b.sectionId === s.id,
          run: () => run(actions, api().setBotFlags(b.id, { sectionId: s.id })),
        })),
        {
          label: "None",
          checked: !b.sectionId || !sections.some((s) => s.id === b.sectionId),
          run: () => run(actions, api().setBotFlags(b.id, { sectionId: null })),
        },
        "separator",
        {
          label: "New section…",
          icon: FolderPlus,
          run: () =>
            run(
              actions,
              (async () => {
                const name = await ask({
                  title: "New section",
                  body: b.name + " moves into it.",
                  confirm: "Create section",
                  field: { label: "Section name", value: "", max: 40 },
                });
                if (!name) return;
                const id = await api().addSection(name);
                await api().setBotFlags(b.id, { sectionId: id });
              })(),
            ),
        },
      ],
    },
    {
      label: "Make primary",
      icon: Star,
      disabled: primary,
      run: () => run(actions, api().makePrimary(b.id)),
    },
    {
      label: "Duplicate",
      icon: Copy,
      run: () => run(actions, api().duplicateBot(b.id)),
    },
    {
      label: b.hidden ? "Show" : "Hide",
      icon: b.hidden ? Eye : EyeOff,
      // The backend refuses to hide the primary bot.
      disabled: primary && !b.hidden,
      run: () => run(actions, api().setBotFlags(b.id, { hidden: !b.hidden })),
    },
    "separator",
    {
      label: "Delete…",
      icon: Trash2,
      danger: true,
      disabled: state.bots.length < 2,
      run: () => run(actions, deleteBot(b, ask)),
    },
  ];
  const kept = items.filter((item) => {
    if (item === "separator") return true;
    if (item.label === "New chat") return teamCan(state, "agents", "chat");
    if (item.label === "Bot page" || item.label === "Mark as read") return teamCan(state, "agents");
    if (item.label === "Duplicate") return teamCan(state, "agents", "create");
    if (item.label.startsWith("Delete")) return teamCan(state, "agents", "delete");
    return teamCan(state, "agents", "manage");
  });
  return kept.filter((item, index) => item !== "separator" || (index > 0 && index < kept.length - 1 && kept[index - 1] !== "separator"));
}

export async function deleteBot(b: Bot, ask: AskFn) {
  const ok = await ask({
    title: "Delete " + b.name + "?",
    body:
      "This removes " +
      b.name +
      " and all of its chats, Today panels and history. You can't undo this.",
    confirm: "Delete bot",
    danger: true,
  });
  if (ok) await api().deleteBot(b.id);
  return !!ok;
}

function sectionMenuItems(sections: Section[], section: Section, actions: PageActions, ask: AskFn): MenuItem[] {
  const order = (by: -1 | 1) => movedSection(sections, section.id, by);
  const move = (by: -1 | 1) => {
    const ids = order(by);
    if (ids) run(actions, api().orderSections(ids));
  };
  return [
    {
      label: "Rename…",
      icon: Pencil,
      run: () =>
        run(
          actions,
          (async () => {
            const name = await ask({
              title: "Rename section",
              confirm: "Rename",
              field: { label: "Section name", value: section.name, max: 40 },
            });
            if (name && name !== section.name) await api().renameSection(section.id, name);
          })(),
        ),
    },
    { label: "Move up", icon: ArrowUp, disabled: !order(-1), run: () => move(-1) },
    { label: "Move down", icon: ArrowDown, disabled: !order(1), run: () => move(1) },
    "separator",
    {
      label: "Delete section…",
      icon: Trash2,
      danger: true,
      run: () =>
        run(
          actions,
          (async () => {
            const ok = await ask({
              title: "Delete “" + section.name + "”?",
              body: "Its bots stay. They move out of the section.",
              confirm: "Delete section",
              danger: true,
            });
            if (ok) await api().deleteSection(section.id);
          })(),
        ),
    },
  ];
}

/* ------------------------------------------------------------- bot cards */

/**
 * Each bot's latest conversation and the bots with an unread chat, in one walk over the chats: the
 * conversation the default bot selection opens (its Main chat, when that is the choice), as in the
 * side menu, so a bot's row says the same thing in both places.
 */
function botLatest(state: State) {
  const showMain = keepsMainChats(state) && (state.settings.botTap ?? "main") === "main";
  const creator = memberTeam(state)?.me.memberId;
  const latest = new Map<string, Chat>();
  for (const c of state.chats) {
    if (c.panelId || c.archived) continue;
    if (showMain && (!c.main || c.createdBy !== creator)) continue;
    const seen = latest.get(c.botId);
    if (!seen || c.time > seen.time) latest.set(c.botId, c);
  }
  return { latest, unread: unreadBotIds(state.chats) };
}

/** A bot as a row of a card, as on the phone: its avatar, its name, one quiet line, the time and the unread dot. */
function BotCard({
  state,
  bot: b,
  actions,
  menu,
  drag,
  chat,
  unread,
  selected,
}: {
  state: State;
  bot: Bot;
  actions: PageActions;
  menu: (e: ReactMouseEvent<HTMLElement>, b: Bot) => void;
  drag: ReturnType<ReturnType<typeof useBotDrag>["row"]>;
  /** The bot's latest conversation, for the quiet line and the time. */
  chat?: Chat;
  unread?: boolean;
  /** The bot whose chat is open beside the list (Main): drawn larger, with what it is for and how it stands. */
  selected?: boolean;
}) {
  const activity = botActivity(state, b.id);
  const status = activityLabel(activity);
  const primary = state.bots[0]?.id === b.id;
  const hostChip = state.remote?.unified && b.hostName ? <HostChip name={b.hostName} local={b.hostId === "local"} /> : null;
  const last = chat?.messages.at(-1)?.text;
  // What it is doing, else what was said last, else what it is for.
  const line = status || (last ? previewOf(last) : b.role);
  const hasMeta = primary || !!hostChip;
  return (
    <div
      {...drag}
      className={"botcard-wrap group-row" + (b.hidden ? " is-hidden" : "") + (selected ? " selected" : "")}
      onContextMenu={(e) => menu(e, b)}
    >
      <button className="botcard" aria-current={selected ? "true" : undefined} onClick={() => actions.botChat(b)}>
        {selected ? (
          <>
            <span className="botcard-hero-top">
              <BotAvatar bot={b} state={activity} size={52} />
              <span className="botcard-text">
                <span className="botcard-top">
                  <strong>{b.name}</strong>
                  {!primary && b.pinned && <Pin size={12} className="botcard-flag" aria-label="Pinned" />}
                  {b.hidden && <EyeOff size={12} className="botcard-flag" aria-label="Hidden" />}
                  {chat && <time className={unread ? "unread" : undefined}>{shortTime(chat.time)}</time>}
                </span>
                {b.role && <small className="botcard-role">{b.role}</small>}
              </span>
            </span>
            <span className="botcard-hero-foot">
              <small className={"botcard-state " + (status ? activity : "ready")}>
                <i aria-hidden="true" />
                {status || "Ready"}
              </small>
              {hasMeta && (
                <span className="botcard-hero-badges">
                  {primary && <span className="botbadge">Primary</span>}
                  {hostChip}
                </span>
              )}
            </span>
          </>
        ) : (
          <>
            <BotAvatar bot={b} state={activity} size={44} />
            <span className="botcard-text">
              <span className="botcard-top">
                <strong>{b.name}</strong>
                {!primary && b.pinned && <Pin size={12} className="botcard-flag" aria-label="Pinned" />}
                {b.hidden && <EyeOff size={12} className="botcard-flag" aria-label="Hidden" />}
                {chat && <time className={unread ? "unread" : undefined}>{shortTime(chat.time)}</time>}
              </span>
              <span className="botcard-line">
                <small className={status ? "botcard-status " + activity : undefined}>{line}</small>
                {unread && <i className="unread-dot" aria-label="Unread" />}
              </span>
              {hasMeta && (
                <span className="botcard-meta">
                  {primary && <span className="botbadge">Primary</span>}
                  {hostChip}
                </span>
              )}
            </span>
          </>
        )}
      </button>
      <button
        className="menu-button icon-btn"
        aria-label={"Options for " + b.name}
        aria-haspopup="menu"
        onPointerDown={(e) => menu(e, b)}
        onClick={(e) => menu(e, b)}
      >
        <Ellipsis size={16} />
      </button>
    </div>
  );
}

const collapsedKey = storageKey("collapsedSections");
function readCollapsed(): string[] {
  try {
    return JSON.parse(localStorage.getItem(collapsedKey) || "[]");
  } catch {
    return [];
  }
}

/**
 * The bots as the phone lists them: the primary bot and the pinned ones in the first card, then each
 * section as an uppercase label (it folds, and has its ⋯) over a card of its bots. A search or a
 * filter shows one card of the matches. Rows drag between sections.
 */
export function BotCards({
  state,
  actions,
  query = "",
  filter = "All",
  selected,
}: {
  state: State;
  actions: PageActions;
  query?: string;
  filter?: string;
  /** The bot whose chat is open beside the list. */
  selected?: string;
}) {
  const menu = useMenu();
  const dialogs = useAsk();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const botMenu = (e: ReactMouseEvent<HTMLElement>, b: Bot) =>
    menu.show(e, b.name, botMenuItems(state, b, actions, dialogs.ask));
  const drag = useBotDrag(state.bots, actions.fail);
  const { latest, unread } = botLatest(state);
  const card = (b: Bot) => (
    <BotCard
      key={b.id}
      state={state}
      bot={b}
      actions={actions}
      menu={botMenu}
      drag={drag.row(b)}
      chat={latest.get(b.id)}
      unread={unread.has(b.id)}
      selected={selected === b.id}
    />
  );
  function toggle(id: string) {
    const next = collapsed.includes(id) ? collapsed.filter((x) => x !== id) : [...collapsed, id];
    setCollapsed(next);
    try {
      localStorage.setItem(collapsedKey, JSON.stringify(next));
    } catch {
      /* per-viewer convenience only */
    }
  }
  const q = query.trim().toLowerCase();
  let body: ReactNode;
  if (q || filter !== "All") {
    const matches = state.bots.filter(
      (b) =>
        (filter === "Hidden" ? b.hidden : filter === "Pinned" ? b.pinned && !b.hidden : !b.hidden) &&
        (!q || (b.name + " " + b.role + " " + (b.summary ?? "") + " " + (b.hostName ?? "")).toLowerCase().includes(q)),
    );
    body = matches.length ? (
      <div className="group bots">{matches.map(card)}</div>
    ) : (
      <p className="group-foot bots-none">
        {filter === "Hidden" ? "No hidden bots." : filter === "Pinned" ? "No pinned bots. Pin one from its ⋯ menu." : "No matching bots."}
      </p>
    );
  } else {
    const { primary, pinned, sections, rest } = arrangeBots(state);
    // In unified mode, two computers can have sections with the same name (e.g. "Engineering").
    // Show a quiet computer name beside duplicates so each section's origin is clear at a glance.
    const sectionNameCounts = new Map<string, number>();
    if (state.remote?.unified) {
      for (const { section } of sections) {
        const key = section.name.trim().toLowerCase();
        sectionNameCounts.set(key, (sectionNameCounts.get(key) ?? 0) + 1);
      }
    }
    body = (
      <>
        <div className="group bots">
          {primary && card(primary)}
          {pinned.map(card)}
          {!sections.length && rest.map(card)}
        </div>
        {sections.map(({ section, bots }) => {
          const open = !collapsed.includes(section.id);
          const sectionMenu = (e: ReactMouseEvent<HTMLElement>) =>
            menu.show(e, section.name, sectionMenuItems(state.sections, section, actions, dialogs.ask));
          const isDuplicateName = (sectionNameCounts.get(section.name.trim().toLowerCase()) ?? 0) > 1;
          const sectionHost =
            isDuplicateName
              ? (bots.find((b) => b.hostName)?.hostName ??
                  state.bots.find((b) => b.sectionId === section.id && b.hostName)?.hostName)
              : undefined;
          return (
            <div {...drag.place({ pinned: false, sectionId: section.id })} className="botgroup" key={section.id} onContextMenu={sectionMenu}>
              <div className="botgroup-head group-label">
                <button className="botgroup-toggle" aria-expanded={open} onClick={() => toggle(section.id)}>
                  <span>{section.name}</span>
                  <small>· {bots.length}</small>
                  <ChevronDown size={14} className="botgroup-chevron" />
                </button>
                <span className="spacer" />
                {sectionHost && <span className="botgroup-host">{sectionHost}</span>}
                <button
                  className="menu-button icon-btn"
                  aria-label={"Options for section " + section.name}
                  aria-haspopup="menu"
                  onPointerDown={sectionMenu}
                  onClick={sectionMenu}
                >
                  <Ellipsis size={16} />
                </button>
              </div>
              {open &&
                (bots.length ? (
                  <div className="group bots">{bots.map(card)}</div>
                ) : (
                  <p className="group-foot bots-none">
                    {state.bots.some((b) => b.sectionId === section.id && !b.hidden)
                      ? "Its bots are pinned above."
                      : "No bots here yet. Use “Move to section” in a bot’s ⋯ menu."}
                  </p>
                ))}
            </div>
          );
        })}
        {sections.length > 0 && rest.length > 0 && (
          <div className="botgroup">
            <div {...drag.place({ pinned: false, sectionId: null })} className="botgroup-head group-label plain">
              <span>Other bots · {rest.length}</span>
            </div>
            <div className="group bots">{rest.map(card)}</div>
          </div>
        )}
      </>
    );
  }
  return (
    <>
      {body}
      {drag.zones(state.sections ?? [])}
      {menu.node}
      {dialogs.node}
    </>
  );
}

/**
 * Home's "Your bots" board: the All / Pinned / Hidden chips, search (behind one button, and kept open
 * while a search is typed), New section, and the bots. Add bot is in the page header.
 */
export function BotsSection({
  state,
  actions,
  className,
  selected,
  column,
}: {
  state: State;
  actions: PageActions;
  className?: string;
  /** The bot whose chat is open beside the list. */
  selected?: string;
  /** The list as Main's side column: its head holds the column's own buttons, and the chips show only when they would do something. */
  column?: { collapse: ReactNode; canAdd: boolean };
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const [searching, setSearching] = useState(false);
  const dialogs = useAsk();
  const hidden = state.bots.filter((b) => b.hidden).length;
  const pinned = state.bots.filter((b) => b.pinned && !b.hidden).length;
  const search = searching || !!query;
  const chips = !column || hidden > 0 || pinned > 0 || filter !== "All";
  const chipBar = chips ? (
    <div className="chip-row" role="group" aria-label="Show bots">
      {[
        ["All", "All"],
        ["Pinned", pinned ? "Pinned · " + pinned : "Pinned"],
        ["Hidden", "Hidden · " + hidden],
      ].map(([f, label]) => (
        <button key={f} className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
          {label}
        </button>
      ))}
    </div>
  ) : null;
  const searchBar = search ? (
    <SearchField
      className="lg-search-compact bots-search"
      aria-label="Search bots"
      placeholder="Search bots"
      autoFocus
      value={query}
      onValueChange={setQuery}
    />
  ) : null;
  const headActions = (
    <>
      <span className="spacer" />
      <button
        className="icon-btn"
        aria-label="Bot tools"
        aria-expanded={search}
        title="Search bots"
        onClick={() => {
          // Closing clears the search, so nothing is left filtered out of sight.
          if (search) setQuery("");
          setSearching(!search);
        }}
      >
        <Search size={16} />
      </button>
      {teamCan(state, "agents", "manage") && (
        <button
          className="link-button"
          title="New section"
          onClick={() =>
            run(
              actions,
              (async () => {
                const name = await dialogs.ask({
                  title: "New section",
                  body: "Group bots into a section. Move bots in from their ⋯ menu.",
                  confirm: "Create section",
                  field: { label: "Section name", value: "", max: 40 },
                });
                if (name) await api().addSection(name);
              })(),
            )
          }
        >
          <FolderPlus size={15} />
          <span className="link-button-label">New section</span>
        </button>
      )}
    </>
  );
  if (column) {
    return (
      <section className={"page-section bots-section" + (className ? " " + className : "")} aria-labelledby="home-bots-title">
        <div className="bots-head">
          <div className="board-head">
            <h2 id="home-bots-title" className="board-title">
              Your bots
            </h2>
            {column.collapse}
            {headActions}
          </div>
          {chipBar}
          {searchBar}
        </div>
        <div className="bots-scroll">
          <BotCards state={state} actions={actions} query={query} filter={filter} selected={selected} />
          {column.canAdd && (
            <button type="button" className="bots-add" onClick={actions.addBot}>
              <span aria-hidden="true">
                <Plus size={16} />
              </span>
              Add a bot
            </button>
          )}
        </div>
        {dialogs.node}
      </section>
    );
  }
  return (
    <section className={"page-section bots-section" + (className ? " " + className : "")} aria-labelledby="home-bots-title">
      <div className="board-head">
        <h2 id="home-bots-title" className="board-title">
          Your bots
        </h2>
        {chipBar}
        {headActions}
      </div>
      {searchBar}
      <BotCards state={state} actions={actions} query={query} filter={filter} selected={selected} />
      {dialogs.node}
    </section>
  );
}

/* --------------------------------------------------------------- sidebar */

/**
 * The bots in the side menu, in the bot cards' order with hidden bots left out. Each row is the bot's
 * avatar, its name, and one line: what it is doing, else its latest chat's last message, else its role.
 * `compact`: the menu is collapsed to icons, so each bot is its avatar with its name as a tooltip.
 */
export function SidebarBots({ state, actions, compact, selectedBotId }: { state: State; actions: PageActions; compact?: boolean; /** The bot whose chat is open, drawn selected. */ selectedBotId?: string }) {
  const drag = useBotDrag(state.bots, actions.fail);
  const menu = useMenu();
  const dialogs = useAsk();
  const { primary, pinned, sections, rest } = arrangeBots(state);
  // One walk over the chats for each bot's latest preview: the conversation the default bot
  // selection opens (its Main chat, when that is the choice). The shared helper owns the unread
  // dot, which can come from any of the bot's chats.
  const showMain = keepsMainChats(state) && (state.settings.botTap ?? "main") === "main";
  const creator = memberTeam(state)?.me.memberId;
  const latest = new Map<string, Chat>();
  for (const c of state.chats) {
    if (c.panelId || c.archived) continue;
    if (showMain && (!c.main || c.createdBy !== creator)) continue;
    const seen = latest.get(c.botId);
    if (!seen || c.time > seen.time) latest.set(c.botId, c);
  }
  const unread = unreadBotIds(state.chats);
  const item = (b: Bot) => {
    const items = () => botMenuItems(state, b, actions, dialogs.ask);
    const activity = botActivity(state, b.id);
    const status = activityLabel(activity);
    const chat = latest.get(b.id);
    const last = chat?.messages.at(-1)?.text;
    const line = status || (last ? previewOf(last) : b.role);
    const lineId = "botnav-line-" + b.id;
    const needsYou = activity === "waiting" || activity === "needs-input";
    return (
      <div {...drag.row(b)} className={"botnav-item" + (b.id === selectedBotId ? " selected" : "")} key={b.id} onContextMenu={(e) => menu.show(e, b.name, items())}>
        <button
          onClick={() => actions.botChat(b)}
          aria-label={b.name}
          aria-describedby={compact ? undefined : lineId}
          title={compact ? b.name + (needsYou ? " · needs you" : "") : undefined}
        >
          <BotAvatar bot={b} state={activity} size={compact ? 32 : 24} />
          <span className="botnav-text">
            <span className="botnav-top">
              <span className="botnav-name">{b.name}</span>
              {state.remote?.unified && b.hostName && <HostChip name={b.hostName} local={b.hostId === "local"} />}
              {unread.has(b.id) && <i className="unread-dot" aria-label="Unread" />}
            </span>
            {/* The time sits on the quiet line, so the name has the row's whole width. */}
            <span className={"botnav-line" + (status ? " busy " + activity : "")} id={lineId}>
              <span>{line}</span>
              {chat && !status && <time>{shortTime(chat.time)}</time>}
            </span>
            {/* The row is one line: what the bot is doing, else nothing (the unread dot is beside the name). */}
            {status && (
              <span className={"botnav-meta " + (needsYou ? "waiting" : "busy")} aria-hidden="true">
                {needsYou ? "Needs you" : "Working"}
              </span>
            )}
          </span>
          {needsYou && <i className="botnav-alert" aria-label="Needs you" />}
        </button>
        <button
          className="menu-button"
          aria-label={"Options for " + b.name}
          aria-haspopup="menu"
          onPointerDown={(e) => menu.show(e, b.name, items())}
          onClick={(e) => menu.show(e, b.name, items())}
        >
          <Ellipsis size={15} />
        </button>
      </div>
    );
  };
  return (
    <div className="botnav">
      {primary && item(primary)}
      {pinned.map(item)}
      {sections.map(
        ({ section, bots }) =>
          bots.length > 0 && (
            <div {...drag.place({pinned:false, sectionId:section.id})} className="botnav-group" key={section.id} role="group" aria-label={section.name}>
              <span className="botnav-label">{section.name}</span>
              {bots.map(item)}
            </div>
          ),
      )}
      {sections.some((s) => s.bots.length) && rest.length > 0 && <span className="botnav-label">Other</span>}
      {rest.map(item)}
      {drag.zones(state.sections ?? [])}
      {menu.node}
      {dialogs.node}
    </div>
  );
}

/* ----------------------------------------------------------------- chats */

/** Asks before a section is deleted. Its chats stay. */
const confirmSectionDelete = (ask: AskFn) => async (section: ChatSection) =>
  !!(await ask({
    title: "Delete “" + section.name + "”?",
    body: "Its chats stay. They move out of the section.",
    confirm: "Delete section",
    danger: true,
  }));

/** Opens the section form: a new section (with a chat to file in it), or one to edit. */
type OpenSection = ReturnType<typeof useSectionForm>["open"];

/** A chat's "Move to section": each of the person's sections, None, then New section… ("chat-sections-v1"). */
function chatSectionItem(state: State, chat: Chat, actions: PageActions, openSection: OpenSection): MenuItem {
  const sections = state.chatSections ?? [];
  const put = (sectionId: string | null) => runSection(actions, api()["link.chats.setSection"](chat.id, sectionId));
  return {
    label: "Move to section",
    icon: FolderInput,
    submenu: [
      ...sections.map((s) => ({ label: s.name, checked: chat.sectionId === s.id, run: () => put(s.id) })),
      {
        label: "None",
        checked: !chat.sectionId || !sections.some((s) => s.id === chat.sectionId),
        run: () => put(null),
      },
      "separator",
      {
        label: "New section…",
        icon: FolderPlus,
        run: () => openSection({ chatId: chat.id, note: chat.title + " moves into it." }),
      },
    ],
  };
}

/** A section's menu on the Chats page: Edit section…, Move up, Move down, Delete section…. */
function chatSectionMenuItems(state: State, section: ChatSection, actions: PageActions, ask: AskFn, openSection: OpenSection): MenuItem[] {
  const sections = state.chatSections ?? [];
  const order = (by: -1 | 1) => movedSection(sections, section.id, by);
  const move = (by: -1 | 1) => {
    const ids = order(by);
    if (ids) runSection(actions, api()["link.chats.orderSections"](ids));
  };
  return [
    {
      label: "Edit section…",
      icon: Pencil,
      run: () => openSection({ section }),
    },
    { label: "Move up", icon: ArrowUp, disabled: !order(-1), run: () => move(-1) },
    { label: "Move down", icon: ArrowDown, disabled: !order(1), run: () => move(1) },
    "separator",
    {
      label: "Delete section…",
      icon: Trash2,
      danger: true,
      run: () =>
        runSection(
          actions,
          (async () => {
            if (await confirmSectionDelete(ask)(section)) await api()["link.chats.deleteSection"](section.id);
          })(),
        ),
    },
  ];
}

export function regenerateTitleItem(state: State, chat: Chat, fail: (error: unknown) => void): MenuItem | undefined {
  const host = state.remote?.using;
  const member = memberTeam(state);
  if (
    (host && !host.capabilities.includes("chat-title-regeneration-v1")) ||
    !teamCan(state, "agents", "chat") ||
    (member && chat.createdBy !== member.me.memberId) ||
    chat.main || !(chat.count ?? chat.messages.length) ||
    chat.panelId ||
    chat.schedules?.some((entry) => entry.routine)
  ) return undefined;
  return {
    label: "Regenerate title",
    icon: RotateCw,
    run: () => void api().regenerateChatTitle(chat.id).catch(fail),
  };
}

/** "Export…": the chat's transcript as Markdown, plain text or CSV, saved with the save dialog ("chat-export-v1"). */
export function exportChatItem(state: State, chat: Chat, fail: (error: unknown) => void): MenuItem | undefined {
  if (!canExportChat(state, chat)) return undefined;
  return {
    label: "Export…",
    icon: FileDown,
    submenu: CHAT_EXPORT_FORMATS.map(({ format, label }) => ({ label, run: () => void exportChat(state, chat, format).catch(fail) })),
  };
}

function chatMenuItems(state: State, chat: Chat, actions: PageActions, ask: AskFn, openSection: OpenSection): MenuItem[] {
  const titleItem = regenerateTitleItem(state, chat, actions.fail);
  const exportItem = exportChatItem(state, chat, actions.fail);
  const common: MenuItem[] = [
    {
      label: chat.pinned ? "Unpin" : "Pin",
      icon: chat.pinned ? PinOff : Pin,
      run: () => run(actions, api().setChatFlags(chat.id, { pinned: !chat.pinned })),
    },
    // Only when the computer in use keeps sections; without them the menu is as before.
    ...(hasChatSections(state) ? [chatSectionItem(state, chat, actions, openSection)] : []),
    ...(!isRoutineChat(chat)
      ? [
          {
            label: chat.unread ? "Mark read" : "Mark unread",
            icon: chat.unread ? MailOpen : Mail,
            run: () => run(actions, api().setChatFlags(chat.id, { unread: !chat.unread })),
          },
        ]
      : []),
  ];
  // A Main chat can be archived or deleted, never renamed: the bot's next visit makes a new one.
  if (chat.main) return [
    ...common,
    ...(exportItem ? [exportItem] : []),
    { label: "Archive", icon: Archive, run: () => run(actions, api().setChatFlags(chat.id, { archived: true })) },
    "separator",
    {
      label: "Delete…",
      icon: Trash2,
      danger: true,
      run: () =>
        run(
          actions,
          (async () => {
            const ok = await ask({
              title: "Delete this Main chat?",
              body: "This deletes the chat and its history. The bot starts a new Main chat. You can't undo this.",
              confirm: "Delete chat",
              danger: true,
            });
            if (ok) await api().deleteChat(chat.id);
          })(),
        ),
    },
  ];
  return [
    ...common,
    {
      label: "Rename…",
      icon: Pencil,
      run: () =>
        run(
          actions,
          (async () => {
            const title = await ask({
              title: "Rename chat",
              confirm: "Rename",
              field: { label: "Title", value: chat.title, max: 120 },
            });
            if (title && title !== chat.title) await api().renameChat(chat.id, title);
          })(),
        ),
    },
    ...(titleItem ? [titleItem] : []),
    ...(exportItem ? [exportItem] : []),
    {
      label: chat.archived ? "Restore" : "Archive",
      icon: chat.archived ? ArchiveRestore : Archive,
      run: () => run(actions, api().setChatFlags(chat.id, { archived: !chat.archived })),
    },
    // A chat in a project can leave it. Its next turn carries the transcript.
    ...(chat.projectId
      ? [{ label: "Remove from project", icon: FolderMinus, run: () => run(actions, api().setChatProject(chat.id, null, "default")) }]
      : []),
    "separator",
    {
      label: "Delete…",
      icon: Trash2,
      danger: true,
      run: () =>
        run(
          actions,
          (async () => {
            const ok = await ask({
              title: "Delete “" + chat.title + "”?",
              body: "This removes the chat and its history. You can't undo this.",
              confirm: "Delete chat",
              danger: true,
            });
            if (ok) await api().deleteChat(chat.id);
          })(),
        ),
    },
  ];
}

/** The ⋯ menu of a chat row: everything a chatting person can do with it, else Mark read. */
export function rowMenuItems(state: State, chat: Chat, actions: PageActions, ask: AskFn, openSection: OpenSection): MenuItem[] {
  return teamCan(state, "agents", "chat")
    ? chatMenuItems(state, chat, actions, ask, openSection)
    : [{ label: "Mark read", icon: MailOpen, run: () => run(actions, api().setChatFlags(chat.id, { unread: false })) }];
}

/**
 * What every row of a chat list reads besides its own chat. One object until one of these changes,
 * so a row draws again only when its chat, its activity or one of these did.
 */
export type RowContext = {
  bots: Bot[];
  projects: State["projects"];
  team: State["team"];
  /** Chats of several computers in one list: each row says which. */
  unified: boolean;
  canChat: boolean;
  /** May mark chats read (a member who may not chat). */
  canRead: boolean;
  /** The start of today, for the row's time. */
  today: number;
  open: (id: string) => void;
  /** Opens the chat's menu from its ⋯ or a right-click; missing for a row with no menu. */
  menu?: (e: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>, chat: Chat) => void;
  /** Shift+Click: toggles the row in the list's bulk selection instead of opening it. */
  pick?: (id: string) => void;
  dragStart?: (e: DragEvent<HTMLElement>, chat: Chat) => void;
  dragEnd?: (e: DragEvent<HTMLElement>, chat: Chat) => void;
};

/** The RowContext of a list, made again only when what it holds changes. The functions must be stable. */
function useRowContext(state: State, fns: Pick<RowContext, "open" | "menu" | "pick" | "dragStart" | "dragEnd">): RowContext {
  const unified = !!state.remote?.unified;
  const canChat = teamCan(state, "agents", "chat");
  const canRead = teamCan(state, "agents");
  const today = startOfDay();
  const { open, menu, pick, dragStart, dragEnd } = fns;
  return useMemo(
    () => ({ bots: state.bots, projects: state.projects, team: state.team, unified, canChat, canRead, today, open, menu, pick, dragStart, dragEnd }),
    [state.bots, state.projects, state.team, unified, canChat, canRead, today, open, menu, pick, dragStart, dragEnd],
  );
}

/** A row's avatar state, and its group members' (comma-joined, so equal states compare equal). */
function rowActivity(state: State, chat: Chat, card: boolean) {
  // The members the row draws: the group's bots that still exist, as ThreadRow finds them.
  const ids = (chat.botIds ?? []).filter((id) => state.bots.some((b) => b.id === id));
  if (ids.length > 1) return { activity: "idle" as AvatarState, members: ids.slice(0, card ? 2 : 3).map((id) => botActivity(state, id)).join(",") };
  return { activity: chatActivity(state, chat.id), members: undefined };
}

/**
 * One chat as a row: its avatar (or its group's faces), title and time, the last line, the unread
 * dot, and its ⋯. Draws again only when its props change: the chat object (the window keeps an
 * unchanged chat as the same object), its activity, or the list's RowContext.
 */
const ThreadRow = memo(function ThreadRow({
  chat,
  ctx,
  activity,
  memberActivity,
  look,
  selected,
  picked,
  draggable,
}: {
  chat: Chat;
  ctx: RowContext;
  activity: AvatarState;
  /** A group chat's members' states, comma-joined, in the order drawn. */
  memberActivity?: string;
  /** "card": a row of a grouped card (the Chats page, the chat list column, the bot page). "list": the plain row other pages use. */
  look: "list" | "card";
  /** The chat open beside the list, drawn selected. */
  selected?: boolean;
  /** The row is in the bulk selection: "yes", or why a bulk action will skip it. */
  picked?: "yes" | SkipReason;
  /** On the Chats page with sections, the row can be dragged into one. */
  draggable?: boolean;
}) {
  benchCount("chatRow");
  const { bots, today } = ctx;
  const b = bots.find((x) => x.id === chat.botId);
  const members = useMemo(() => (chat.botIds ?? []).map((id) => bots.find((x) => x.id === id)).filter((x): x is Bot => !!x), [chat.botIds, bots]);
  const team = ctx.team;
  const createdBy = useMemo(
    () =>
      !chat.createdBy
        ? undefined
        : team && "members" in team
          ? team.members.find((member) => member.id === chat.createdBy)?.name
          : chat.messages.find((message) => message.author?.memberId === chat.createdBy)?.author?.name,
    [chat.createdBy, chat.messages, team],
  );
  const time = useMemo(() => shortTimeFrom(chat.time, today), [chat.time, today]);
  if (!b) return null;
  const project = chat.projectId ? ctx.projects?.find((p) => p.id === chat.projectId) : undefined;
  const unread = !!chat.unread && !isRoutineChat(chat);
  const controls = !!ctx.menu && (ctx.canChat || (unread && ctx.canRead));
  const lastMessage = chat.messages.at(-1);
  const preview = lastMessage?.text ? previewOfMessage(lastMessage) : "";
  const card = look === "card";
  const names = members.length > 1 ? members.map((m) => m.name).join(", ") : b.name;
  // On a card the quiet line says who spoke last, as the phone does: "You: …" or "Gordie: …".
  // A message another bot or an outside agent sent is theirs, never "You": it carries no author.
  const speaker = lastMessage?.from?.name?.trim()
    ? lastMessage.from.name.trim()
    : lastMessage?.role === "user"
      ? lastMessage.author?.name ?? "You"
      : (lastMessage?.botId && bots.find((x) => x.id === lastMessage.botId)?.name) || names;
  const memberStates = memberActivity?.split(",") as AvatarState[] | undefined;
  const avatar =
    members.length > 1 ? (
      // Group chat: the members' avatars (desktop/groups.mjs).
      <span className={"group-avatars " + (card ? "stack" : "side")} aria-hidden="true">
        {(card ? members.slice(0, 2) : members.slice(0, 3)).map((m, i) => (
          <BotAvatar key={m.id} bot={m} state={memberStates?.[i] ?? "idle"} size={card ? 28 : members.length > 2 ? 24 : 28} />
        ))}
      </span>
    ) : (
      <BotAvatar bot={b} state={activity} size={40} />
    );
  const skip = picked && picked !== "yes" ? picked : undefined;
  const pick = ctx.pick;
  const row = (
    <button
      className={"row chatrow" + (unread ? " unread" : "") + (picked ? " picked" : "") + (skip ? " pick-skipped" : "")}
      aria-current={selected ? "true" : undefined}
      // Shift would otherwise select the text between this row and the last click.
      onMouseDown={pick ? (e) => e.shiftKey && e.preventDefault() : undefined}
      title={skip ? (skip === "pinned" ? "Pinned: skipped by bulk actions" : "Running: skipped by bulk actions") : undefined}
      onClick={(e) => {
        if (pick && e.shiftKey) {
          e.preventDefault();
          pick(chat.id);
        } else ctx.open(chat.id);
      }}
    >
      {avatar}
      <span className="rowtext">
        <span className="rowtop">
          <strong>
            {chat.pinned && ctx.canChat && controls && <Pin size={12} className="row-pin" aria-label="Pinned" />}
            {chat.title}
          </strong>
          <time>{time}</time>
        </span>
        <span className="rowline">
          <small>
            {ctx.unified && chat.hostName && (
              <>
                <HostChip name={chat.hostName} local={chat.hostId === "local"} />{" "}
              </>
            )}
            {card ? (
              <>
                {createdBy && lastMessage?.role !== "user" && <>{createdBy} · </>}
                {lastMessage?.text ? speaker + ": " + preview : names + " · No messages yet"}
              </>
            ) : (
              <>
                {createdBy && <>{createdBy} · </>}
                {names} · {lastMessage?.text ? preview : "Start a conversation"}
              </>
            )}
          </small>
          {unread && <i className="unread-dot" aria-label="Unread" />}
        </span>
        {project && (
          <small className="row-folder">
            {project.folder ? <FolderGit2 size={12} /> : <FolderKanban size={12} />} {project.name}{project.folder && " · " + (chat.folder ?? project.folder)}
          </small>
        )}
      </span>
      {!controls && <ChevronRight size={16} className={card ? "row-chevron" : undefined} />}
    </button>
  );
  const wrap = "rowwrap" + (card ? " group-row chat-item" : "") + (selected ? " selected" : "") + (picked ? " picked" : "") + (skip ? " pick-skipped" : "");
  if (!controls) return card ? <div className={wrap}>{row}</div> : row;
  const menu = ctx.menu!;
  return (
    <div
      className={wrap}
      draggable={draggable || undefined}
      onDragStart={draggable && ctx.dragStart ? (e) => ctx.dragStart!(e, chat) : undefined}
      onDragEnd={draggable && ctx.dragEnd ? (e) => ctx.dragEnd!(e, chat) : undefined}
      onContextMenu={(e) => menu(e, chat)}
    >
      {row}
      <button
        className={"menu-button" + (card ? " icon-btn" : "")}
        aria-label="Chat options"
        aria-haspopup="menu"
        onPointerDown={(e) => menu(e, chat)}
        onClick={(e) => menu(e, chat)}
      >
        <Ellipsis size={16} />
      </button>
    </div>
  );
});

/**
 * A chat as a row, for the short lists outside Threads (a project's chats, a bot's page). It has
 * its own menu; the Threads list (ChatList) shares one menu among its rows.
 */
export const ChatRow = memo(function ChatRow({
  state,
  chat,
  open,
  actions,
  look = "list",
  selected,
}: {
  state: State;
  chat: Chat;
  open: (id: string) => void;
  /** With actions, the row gets its ⋯ and right-click menu. */
  actions?: PageActions;
  look?: "list" | "card";
  selected?: boolean;
}) {
  const menu = useMenu();
  const dialogs = useAsk();
  const sectionForm = useSectionForm(state, sectionFail(actions), confirmSectionDelete(dialogs.ask));
  const fns = useStableFunctions({
    open,
    menu: actions ? (e: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>, c: Chat) => menu.show(e, c.title, rowMenuItems(state, c, actions, dialogs.ask, sectionForm.open)) : undefined,
  });
  const ctx = useRowContext(state, fns);
  const { activity, members } = rowActivity(state, chat, look === "card");
  return (
    <>
      <ThreadRow chat={chat} ctx={ctx} activity={activity} memberActivity={members} look={look} selected={selected} />
      {menu.node}
      {dialogs.node}
      {sectionForm.node}
    </>
  );
});

/* ----------------------------------------------------------------- pages */

/** "Good morning", "Good afternoon" or "Good evening", by the computer's clock. */
function greeting() {
  const hour = new Date().getHours();
  return hour < 5 ? "Good evening" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

type Need = { key: string; bot?: Bot; title: string; sub: string; action: string; go?: () => void };

/**
 * What is waiting on the person: a bot's open question or approval, a turn that stopped for them, and
 * tasks on the board in review or blocked. One row each, newest kind first.
 */
function needsYou(state: State, actions: PageActions, openWork?: () => void): Need[] {
  const chats = new Map(state.chats.map((c) => [c.id, c]));
  const botOf = (id?: string | null) => (id ? state.bots.find((b) => b.id === id) : undefined);
  const out: Need[] = [];
  const asked = new Set<string>();
  for (const r of state.requests ?? []) {
    const chat = chats.get(r.chatId);
    if (r.nodeJob || !chat) continue;
    asked.add(r.chatId);
    const bot = botOf(r.botId);
    out.push({ key: "r:" + r.id, bot, title: r.title, sub: (bot?.name ?? "A bot") + " needs you · " + chat.title, action: "Open", go: () => actions.open(r.chatId) });
  }
  for (const r of state.runs) {
    // A turn that stopped for the person, once per chat (the newest run comes first).
    if (r.status !== "Needs you" || asked.has(r.chatId) || state.runs.find((x) => x.chatId === r.chatId) !== r) continue;
    const chat = chats.get(r.chatId);
    if (!chat) continue;
    asked.add(r.chatId);
    const bot = botOf(chat.botId);
    out.push({ key: "u:" + r.id, bot, title: r.title, sub: (bot?.name ?? "A bot") + " needs you · " + chat.title, action: "Open", go: () => actions.open(r.chatId) });
  }
  for (const t of state.tasks ?? []) {
    if (t.status !== "review" && t.status !== "blocked") continue;
    const bot = botOf(t.botId);
    const chatId = t.chatId && chats.has(t.chatId) ? t.chatId : undefined;
    out.push({
      key: "t:" + t.id,
      bot,
      title: t.title,
      sub: (bot?.name ?? "Unassigned") + " · " + (t.status === "review" ? "task ready for review" : "task blocked" + (t.problem ? ": " + t.problem : "")),
      action: t.status === "review" ? "Review" : "Open",
      go: openWork ?? (chatId ? () => actions.open(chatId) : undefined),
    });
  }
  return out;
}

/** The line under Home's greeting: who is working and how much waits on the person. */
function homeStatus(state: State, needs: number) {
  const busy = state.bots.filter((b) => {
    const a = botActivity(state, b.id);
    return a !== "idle" && a !== "waiting" && a !== "needs-input";
  });
  const working =
    busy.length === 0
      ? ""
      : busy.length === 1
        ? busy[0].name + " is working"
        : busy.length === 2
          ? busy[0].name + " and " + busy[1].name + " are working"
          : busy.length + " bots are working";
  const waiting = needs === 0 ? "" : needs === 1 ? "1 thing needs you" : needs + " things need you";
  return [working, waiting].filter(Boolean).join(" · ") || "Nothing needs you right now";
}

const boardKind = { feed: "Feed", idea: "Idea", goal: "Goal" } as const;

/**
 * Home, laid out like the phone's: a greeting with what is going on, the message box for the primary
 * bot, what needs the person, then the bots beside Today and the routines up next. The bots' tools
 * (filters, search, sections, drag to arrange) live here; Chats is for conversations.
 */
export function HomePage({
  state,
  actions,
  composer,
  openWork,
  openRoutines,
  openToday,
}: {
  state: State;
  actions: PageActions;
  composer: ReactNode;
  /** Opens Work, where tasks in review or blocked are handled. */
  openWork?: () => void;
  /** Opens Routines, on one routine (its chat's id) or on the list. */
  openRoutines?: (target: { id?: string }) => void;
  /** Opens Today. */
  openToday?: () => void;
}) {
  const needs = needsYou(state, actions, openWork);
  const now = Date.now();
  const today = teamCan(state, "today")
    ? (state.board ?? [])
        .filter((i) => i.status === "open" && !(i.snoozedUntil && i.snoozedUntil > now))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 3)
    : [];
  const next = upcomingRuns(state).slice(0, 4);
  const side = today.length > 0 || next.length > 0;
  return (
    <div className="page home-page">
      {/* The page's name, for screen readers and tests: what a person sees first is the greeting. */}
      <h1 className="visually-hidden">Home</h1>
      <div className="page-head">
        <div className="page-heading">
          <p className="page-title">{greeting()}</p>
          <p className="page-sub">{homeStatus(state, needs.length)}</p>
        </div>
        <div className="page-actions">
          {teamCan(state, "agents", "create") && (
            <button className="btn primary" onClick={actions.addBot}>
              <Plus size={16} />
              Add bot
            </button>
          )}
        </div>
      </div>
      {composer && (
        <section className="home-composer" aria-label="Ask a bot">
          {composer}
        </section>
      )}
      {needs.length > 0 && (
        <section className="page-section" aria-labelledby="home-needs-title">
          <h2 id="home-needs-title" className="group-label">
            Needs you · {needs.length}
          </h2>
          <div className="group">
            {needs.map((n) => (
              <div className="group-row need-row" key={n.key}>
                {n.bot ? <BotAvatar bot={n.bot} state={botActivity(state, n.bot.id)} size={36} /> : <span className="icon-tile"><CircleAlert size={16} /></span>}
                <span className="row-main">
                  <span className="row-title">{n.title}</span>
                  <span className="row-sub">{n.sub}</span>
                </span>
                <span className="status-dot waiting" aria-hidden="true" />
                {n.go && (
                  <button className="btn soft small" aria-label={n.action + " " + n.title} onClick={n.go}>
                    {n.action}
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
      <div className="page-columns">
        <BotsSection state={state} actions={actions} className="main-column" />
        {side && (
          <div className="home-side">
            {today.length > 0 && (
              <section className="page-section" aria-labelledby="home-today-title">
                <div className="board-head">
                  <h2 id="home-today-title" className="board-title">
                    Today
                  </h2>
                  <span className="spacer" />
                  {openToday && (
                    <button className="link-button" onClick={openToday}>
                      Open Today
                      <ChevronRight size={14} />
                    </button>
                  )}
                </div>
                <div className="group">
                  {today.map((item) => {
                    const bot = state.bots.find((b) => b.id === item.botId);
                    return (
                      <div className="group-row today-item" key={item.id}>
                        <span className="today-meta">
                          {bot && <BotAvatar bot={bot} size={18} animated={false} />}
                          {bot && <strong>{bot.name}</strong>}
                          <span>
                            {shortTime(item.createdAt)} · {item.category || boardKind[item.kind]}
                          </span>
                        </span>
                        <h3 className="row-title">{item.title}</h3>
                        {item.body && <p className="row-sub">{previewOf(item.body)}</p>}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
            {next.length > 0 && (
              <section className="page-section" aria-labelledby="home-next-title">
                <div className="group-label">
                  <h2 id="home-next-title">Up next</h2>
                  <span className="spacer" />
                  {openRoutines && (
                    <button className="link-button" onClick={() => openRoutines({})}>
                      All routines
                    </button>
                  )}
                </div>
                <div className="group">
                  {next.map(({ chat, entry, bot, at }) => (
                    <button
                      className="group-row next-row"
                      key={chat.id + ":" + entry.id}
                      onClick={() => (entry.routine && openRoutines ? openRoutines({ id: chat.id }) : actions.open(chat.id))}
                    >
                      {bot && <BotAvatar bot={bot} size={32} animated={false} />}
                      <span className="row-main">
                        <span className="row-title">{entry.name || entry.prompt}</span>
                      </span>
                      <span className="row-value">{whenLabel(at)}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** The sections folded in the chat lists, kept while the app is open (not saved). */
const foldedChatSections = new Set<string>();
const NO_SECTIONS: ChatSection[] = [];

/**
 * The chips over a chat list, in the person's order, and the one shown: the picked one while it
 * exists, else the leftmost. The counts are worked out again only when the chats or the working
 * ones change; `active` is the same set until its members change.
 */
function useChatChips(state: State, picked: ChatFilter | null, selectedChatId?: string) {
  const showRoutineChats = !!state.settings.showRoutineChats;
  const sections = hasChatSections(state) ? state.chatSections ?? NO_SECTIONS : undefined;
  const now = useMemo(() => activeChatIds(state), [state.streams, state.runs]);
  const kept = useRef<ReadonlySet<string>>(undefined);
  const active = (kept.current = sameSetOr(kept.current, now));
  const chats = state.chats;
  const { unread, archived, running } = useMemo(() => {
    let unread = 0, archived = 0, running = 0;
    for (const c of chats) {
      if (isChatsPageUnread(c)) unread++;
      if (c.archived) {
        if (isVisibleInChatList(c, { showRoutineChats, selectedChatId })) archived++;
      } else if (active.has(c.id)) running++;
    }
    return { unread, archived, running };
  }, [chats, active, showRoutineChats, selectedChatId]);
  const order = state.settings.chatChipOrder;
  const chips = useMemo(() => chatChips(sections, { unread, running, archived }, order), [sections, unread, running, archived, order]);
  return { chips, shown: shownChip(chips, picked), active, unread };
}

/** Saves the chip order; the leftmost chip is the view Threads opens on. */
const saveChipOrder = (actions: PageActions, order: string[] | null) => {
  if (order) run(actions, api().setPreferences({ chatChipOrder: order }));
};

/**
 * The chips over a chat list (All, Running, Unread, Archived and each section) plus the "Show
 * routine chats" toggle. Drag a chip to put it in order; the leftmost is the view Threads opens on.
 * Each chip's menu, and Alt+Left / Alt+Right, move it without a mouse, and "Make default view" puts
 * it first. The order is synced through the computer, so the phone has the same one.
 */
function ChatFilterChips({
  state,
  actions,
  chips,
  filter,
  setFilter,
}: {
  state: State;
  actions: PageActions;
  chips: ChatChip[];
  filter: ChatFilter;
  setFilter: (f: ChatFilter) => void;
}) {
  const showRoutineChats = !!state.settings.showRoutineChats;
  const hasRoutines = useMemo(() => state.chats.some((c) => isRoutineChat(c)), [state.chats]);
  const saved = state.settings.chatChipOrder;
  const menu = useMenu();
  const [dragged, setDragged] = useState<ChatFilter | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [said, setSaid] = useState("");
  const moveTo = (value: ChatFilter, index: number) => {
    const label = chips.find((chip) => chip.value === value)?.label ?? "";
    setSaid(index === 0 ? label + " is now the default view." : label + " moved to place " + (index + 1) + ".");
    saveChipOrder(actions, chipOrderWith(chips, value, index, saved));
  };
  const moveBy = (value: ChatFilter, by: -1 | 1) => {
    const at = chips.findIndex((chip) => chip.value === value);
    if (chipOrderMoved(chips, value, by, saved)) moveTo(value, at + by);
  };
  const chipMenu = (e: ReactMouseEvent<HTMLElement>, chip: ChatChip, at: number) =>
    menu.show(e, chip.label, [
      { label: "Make default view", icon: Star, disabled: at === 0, run: () => moveTo(chip.value, 0) },
      { label: "Move left", icon: ChevronLeft, disabled: at === 0, run: () => moveBy(chip.value, -1) },
      { label: "Move right", icon: ChevronRight, disabled: at === chips.length - 1, run: () => moveBy(chip.value, 1) },
    ]);
  const end = () => {
    setDragged(null);
    setOver(null);
  };
  return (
    <div className="chip-row chat-filters" role="group" aria-label="Show chats">
      {chips.map((chip, at) => {
        const label = chip.count ? chip.label + " · " + chip.count : chip.label;
        const target = over === at && dragged !== null && dragged !== chip.value;
        return (
          <button
            key={chip.value}
            className={"chip chat-chip" + (dragged === chip.value ? " dragging" : "") + (target ? " drop-target" : "")}
            aria-pressed={filter === chip.value}
            aria-label={label + (at === 0 ? ", default view" : "")}
            aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
            title={at === 0 ? "Default view. Drag to reorder." : "Drag to reorder. The leftmost chip is the default view."}
            draggable={chips.length > 1}
            onClick={() => setFilter(chip.value)}
            onContextMenu={(e) => chipMenu(e, chip, at)}
            onKeyDown={(e) => {
              if (!e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
              e.preventDefault();
              moveBy(chip.value, e.key === "ArrowLeft" ? -1 : 1);
            }}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", chip.value);
              setDragged(chip.value);
            }}
            onDragOver={(e) => {
              if (dragged === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (over !== at) setOver(at);
            }}
            onDrop={(e) => {
              e.preventDefault();
              // Dropped on a chip, the dragged one takes its place.
              if (dragged !== null && dragged !== chip.value) moveTo(dragged, at);
              end();
            }}
            onDragEnd={end}
          >
            {at === 0 && chips.length > 1 && <Star size={11} className="chat-chip-default" aria-hidden="true" />}
            {label}
          </button>
        );
      })}
      {(hasRoutines || showRoutineChats) && (
        <button
          className="chip"
          aria-pressed={showRoutineChats}
          onClick={() => run(actions, api().setPreferences({ showRoutineChats: !showRoutineChats }))}
        >
          Show routine chats
        </button>
      )}
      <span className="chat-chips-said" aria-live="polite">
        {said}
      </span>
      {menu.node}
    </div>
  );
}

/** The nearest ancestor of `el` that scrolls up and down: the page's content, or the list column's own scroll. */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
}

/** A run of drawn items next to each other, in one group: the rows of one card piece. */


/**
 * The chats, grouped: Pinned, the person's sections (they fold, have a ⋯ menu and take dropped
 * chats), then Today, Yesterday and Earlier, or the archived ones. Each group is an uppercase label
 * over a card of rows. The Chats page and the chat list beside an open chat both draw this.
 *
 * Only the items near the view are in the page: the groups are one flat list of items
 * (src/chatListItems.ts) that a virtualizer places. Each group on screen is still one element with
 * its label and a card around its drawn rows, so a chat is dropped on a group and a screen reader
 * hears the group's name. The row being dragged, the row with focus and the row whose menu is open
 * stay in the page while they are scrolled away.
 */
const ChatList = memo(function ChatList({
  state,
  actions,
  query,
  filter,
  active,
  selectedChatId,
  workers,
  look,
}: {
  state: State;
  actions: PageActions;
  query: string;
  filter: ChatFilter;
  /** The chats with a turn under way: first in each group. */
  active: ReadonlySet<string>;
  selectedChatId?: string;
  workers?: WorkerLinks;
  /** "page": Threads, in the page's scroll. "column": beside an open chat, in the column's scroll. */
  look: "page" | "column";
}) {
  const [folded, setFolded] = useState(() => new Set(foldedChatSections));
  // Subagents and teammates under their chat ("child-work-v1"), looked up once for the list.
  const showWorkers = !!workers && showsWorkers(state);
  const byChat = useMemo(() => (showWorkers ? workersByChat(state.childWork, state.chats) : undefined), [showWorkers, state.childWork, state.chats]);
  const menu = useMenu();
  const dialogs = useAsk();
  const sectionForm = useSectionForm(state, sectionFail(actions), confirmSectionDelete(dialogs.ask));
  const drag = useChatDrag(state.chats, (e) => runSection(actions, Promise.reject(e)));
  const showRoutineChats = !!state.settings.showRoutineChats;
  const chats = state.chats;
  // Sections are there only when the computer in use keeps them ("chat-sections-v1").
  const sections = hasChatSections(state) ? state.chatSections ?? NO_SECTIONS : undefined;
  const botNames = useMemo(() => new Map(state.bots.map((b) => [b.id, b.name])), [state.bots]);
  const groups = useMemo(
    () => chatGroups({ chats, sections, active, query, filter, showRoutineChats, selectedChatId, botName: (c) => botNames.get(c.botId) }),
    [chats, sections, active, query, filter, showRoutineChats, selectedChatId, botNames],
  );
  const matched = groups.some((group) => group.chats.length);
  // A chat is dragged into a section only where its menu could move it there.
  const movable = !!sections && filter !== "archived" && teamCan(state, "agents", "chat");
  const flat = useMemo(
    () => flattenChatList<ChildWorkRow>(groups, { folded, query, workers: byChat && workers ? (id) => byChat.get(id) : undefined, loose: movable && !!sections?.length }),
    [groups, folded, query, byChat, !!workers, movable, sections],
  );
  // Shift+Click picks chats for a bulk Archive or Delete (src/chatSelection.ts).
  const canPick = teamCan(state, "agents", "chat");
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const busy = (id: string) => state.streams[id] !== undefined || state.runs.some((r) => r.chatId === id && r.status === "Working");
  useEffect(() => {
    if (!picked.size) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setPicked(new Set());
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [picked.size]);
  const bulk = splitBulkSelection(chats, picked, busy);
  const pickedCount = bulk.targets.length + bulk.skipped.length;
  const clearPicked = () => setPicked(new Set());
  const bulkRun = (verb: "archive" | "restore" | "delete") => {
    const targets = bulk.targets;
    if (!targets.length) return;
    const go = async () => {
      if (verb === "delete") {
        const ok = await dialogs.ask({
          title: targets.length === 1 ? "Delete 1 chat?" : `Delete ${targets.length} chats?`,
          body:
            "This removes " + (targets.length === 1 ? "the chat and its history" : "these chats and their history") + ". You can't undo this." +
            (bulk.skipped.length ? " " + skippedLine(bulk.skipped) + "." : ""),
          confirm: targets.length === 1 ? "Delete chat" : "Delete chats",
          danger: true,
        });
        if (!ok) return;
      }
      for (const c of targets) {
        if (verb === "delete") await api().deleteChat(c.id);
        else await api().setChatFlags(c.id, { archived: verb === "archive" });
      }
      clearPicked();
    };
    run(actions, go());
  };
  function fold(id: string) {
    if (foldedChatSections.has(id)) foldedChatSections.delete(id);
    else foldedChatSections.add(id);
    setFolded(new Set(foldedChatSections));
  }
  // The rows whose menu was opened last stays in the page while its menu is open.
  const [menuKey, setMenuKey] = useState<string>();
  const [focusKey, setFocusKey] = useState<string>();
  // One menu for every row, made from the newest state when it opens; the rows hold stable functions.
  const fns = useStableFunctions({
    open: actions.open,
    menu: (e: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>, chat: Chat) => {
      setMenuKey(chat.id);
      menu.show(e, chat.title, rowMenuItems(state, chat, actions, dialogs.ask, sectionForm.open));
    },
    pick: canPick ? (id: string) => setPicked((p) => toggleSelected(p, id)) : undefined,
    dragStart: (e: DragEvent<HTMLElement>, chat: Chat) => drag.row(chat).onDragStart(e),
    dragEnd: (_e: DragEvent<HTMLElement>, chat: Chat) => drag.row(chat).onDragEnd(),
  });
  const ctx = useRowContext(state, fns);

  // ---- The window onto the list.
  const listRef = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => setScroller(scrollParent(listRef.current)), []);
  // Where the list starts in its scroller's content: what is above it (the page's head, the chips).
  const measureMargin = () => {
    const list = listRef.current;
    if (!list || !scroller) return;
    const at = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    setMargin((was) => (Math.abs(was - at) > 0.5 ? at : was));
  };
  useLayoutEffect(measureMargin);
  useEffect(() => {
    const list = listRef.current;
    if (!list || !scroller) return;
    const watch = new ResizeObserver(() => measureMargin());
    if (list.parentElement) watch.observe(list.parentElement);
    watch.observe(scroller);
    return () => watch.disconnect();
  }, [scroller]);
  const items = flat.items;
  const draggingIndex = drag.dragging ? flat.byKey.get(drag.dragging.id) : undefined;
  // A row's menu holds its row only while it is open.
  const keep = [draggingIndex, focusKey ? flat.byKey.get(focusKey) : undefined, menuKey && menu.node ? flat.byKey.get(menuKey) : undefined];
  const keepKey = keep.join(",");
  const rangeExtractor = useCallback((range: Range) => withKept(defaultRangeExtractor(range), keep, items.length), [keepKey, items.length]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller,
    estimateSize: (i) => estimateSize(items[i], look),
    getItemKey: (i) => items[i]?.key ?? i,
    overscan: 6,
    scrollMargin: margin,
    initialRect: { width: 800, height: 1000 },
    rangeExtractor,
  });
  // The chat that opens beside the list is scrolled into view, once each time another one opens.
  const selectedIndex = selectedChatId ? flat.byKey.get(selectedChatId) : undefined;
  const scrolledTo = useRef<string>(undefined);
  useEffect(() => {
    if (!scroller || !selectedChatId || selectedIndex === undefined || scrolledTo.current === selectedChatId) return;
    scrolledTo.current = selectedChatId;
    virtualizer.scrollToIndex(selectedIndex, { align: "auto" });
  }, [scroller, selectedChatId, selectedIndex]);

  const drawn = virtualizer.getVirtualItems();
  const at = (v: VirtualItem) => v.start - margin;
  const span = (index: number) => {
    const m = virtualizer.measurementsCache[index];
    return m ? { start: m.start - margin, end: m.end - margin } : { start: 0, end: 0 };
  };
  // The drawn items by group, and each group's runs of rows next to each other (one card piece each).
  const drawnBy = new Map<string, VirtualItem[]>();
  for (const v of drawn) {
    const item = items[v.index];
    if (!item) continue;
    const list = drawnBy.get(item.group) ?? [];
    list.push(v);
    drawnBy.set(item.group, list);
  }
  const slot = (v: VirtualItem, top: number, node: ReactNode, className = "chatlist-slot") => (
    <div key={items[v.index].key} className={className} data-index={v.index} data-key={items[v.index].key} ref={virtualizer.measureElement} style={{ transform: `translateY(${top}px)` }}>
      {node}
    </div>
  );
  const row = (chat: Chat) => {
    const { activity, members } = rowActivity(state, chat, true);
    const mark = picked.has(chat.id) ? skipReason(chat, busy) ?? "yes" : undefined;
    return <ThreadRow chat={chat} ctx={ctx} activity={activity} memberActivity={members} look="card" selected={chat.id === selectedChatId} picked={mark} draggable={movable} />;
  };
  const head = (g: ListGroup) => {
    const group = g.group;
    if (group.kind !== "section") return <h3 className="group-label chatgroup-label">{group.label}</h3>;
    const { section } = group;
    const sectionMenu = (e: ReactMouseEvent<HTMLElement>) => menu.show(e, section.name, chatSectionMenuItems(state, section, actions, dialogs.ask, sectionForm.open));
    return (
      <div className="chatsection-head group-label">
        <button className="botgroup-toggle" aria-expanded={g.open} onClick={() => fold(section.id)}>
          <span>{section.name}</span>
          <small>· {group.chats.length}</small>
          <ChevronDown size={14} className="botgroup-chevron" />
        </button>
        <span className="spacer" />
        {movable && (
          <button
            className="menu-button icon-btn"
            aria-label={"Options for section " + section.name}
            aria-haspopup="menu"
            onPointerDown={sectionMenu}
            onClick={sectionMenu}
          >
            <Ellipsis size={16} />
          </button>
        )}
      </div>
    );
  };
  const groupNode = (g: ListGroup, parent: number) => {
    const shown = drawnBy.get(g.key);
    if (!shown?.length) return null;
    const { start } = span(g.start);
    const { end } = span(g.end);
    const group = g.group;
    // The stretches of drawn rows, each with one card drawn behind it (chatListItems.ts).
    const runs = cardRuns(shown, items);
    const section = group.kind === "section" ? group.section : undefined;
    const sectionMenu = section && movable ? (e: ReactMouseEvent<HTMLElement>) => menu.show(e, section.name, chatSectionMenuItems(state, section, actions, dialogs.ask, sectionForm.open)) : undefined;
    return (
      <div
        {...(section && movable ? drag.place(section.id) : {})}
        key={g.key}
        className={"chatgroup page-section" + (section ? " chatsection" : "")}
        role="group"
        aria-label={group.label}
        onContextMenu={sectionMenu}
        style={{ transform: `translateY(${start - parent}px)`, height: end - start }}
      >
        {/* A card is only a ground behind its rows: the rows are the group's own children, each keyed
            by its chat, so no row ever moves to another parent. (Were rows inside their card, a row
            kept mounted while out of view, or one that just took the focus, would change parent as
            the list scrolls or as it is pressed, be mounted again, and lose its focus, its drag or
            the press under way.) */}
        {runs.map((r, n) => {
          const first = items[r.from], last = items[r.to];
          const top = at(r.items[0]);
          const bottom = span(r.to).end;
          return (
            <div
              key={"card:" + n}
              aria-hidden="true"
              className={"group chat-rows" + (first.kind === "row" && first.top ? "" : " cut-top") + (last.kind !== "head" && last.kind !== "empty" && last.bottom ? "" : " cut-bottom")}
              style={{ transform: `translateY(${top - start}px)`, height: bottom - top }}
            />
          );
        })}
        {shown.map((v) => {
          const item = items[v.index];
          if (item.kind === "head") return slot(v, at(v) - start, head(g), "chatlist-slot chatlist-headslot" + (item.first ? " first" : ""));
          if (item.kind === "empty") return slot(v, at(v) - start, <p className="group-foot chatsection-none">No chats here yet.</p>);
          // A row at its card's edge is rounded as the card is, so its hover and selection stay inside the card's corners.
          const edges = (item.kind === "row" && item.top ? " card-top" : "") + (item.bottom ? " card-bottom" : "");
          if (item.kind === "row") return slot(v, at(v) - start, row(item.chat), "chatlist-slot chatlist-rowslot" + edges);
          return slot(v, at(v) - start, <ThreadWorkers rows={item.rows as ChildWorkRow[]} bots={state.bots} selected={workers?.selected} open={workers!.open} />, "chatlist-slot chatlist-rowslot" + edges);
        })}
      </div>
    );
  };
  const placed = flat.groups.filter((g) => !g.loose);
  const loose = flat.groups.filter((g) => g.loose);
  const looseStart = loose.length ? span(loose[0].start).start : 0;
  const looseEnd = loose.length ? span(loose.at(-1)!.end).end : 0;
  const skipped = skippedLine(bulk.skipped);
  return (
    <>
      {pickedCount > 0 && (
        <div className="chat-cleanup blg-surface" role="toolbar" aria-label="Selected chats">
          <span className="chat-cleanup-count" aria-live="polite">
            <strong>{pickedCount} selected</strong>
            {skipped && <small>{skipped}</small>}
          </span>
          <span className="spacer" />
          <button className="btn quiet" disabled={!bulk.targets.length} onClick={() => bulkRun(filter === "archived" ? "restore" : "archive")}>
            {filter === "archived" ? <ArchiveRestore size={15} /> : <Archive size={15} />}
            {filter === "archived" ? "Restore" : "Archive"}
          </button>
          <button className="btn quiet danger" disabled={!bulk.targets.length} onClick={() => bulkRun("delete")}>
            <Trash2 size={15} />
            Delete…
          </button>
          <button className="btn quiet" onClick={clearPicked}>
            Cancel
          </button>
        </div>
      )}
      <div
        ref={listRef}
        className={"chatlist-virtual " + look}
        style={{ height: virtualizer.getTotalSize() }}
        onFocus={(e) => {
          const key = (e.target as HTMLElement).closest<HTMLElement>(".chatlist-slot")?.dataset.key;
          if (key && key !== focusKey) setFocusKey(key);
        }}
        onBlur={(e) => {
          // The focus went elsewhere in the window: its row is no longer held. (When the whole window
          // loses the focus there is no next element, and the row is kept for the way back.)
          const next = e.relatedTarget as Node | null;
          if (next && !e.currentTarget.contains(next)) setFocusKey(undefined);
        }}
      >
        {placed.map((g) => groupNode(g, 0))}
        {loose.length > 0 && loose.some((g) => drawnBy.has(g.key)) && (
          // The chats in no section are one place to drop a chat on, which takes it out of its section.
          <div {...drag.place(null)} className="chatgroups-loose" style={{ transform: `translateY(${looseStart}px)`, height: looseEnd - looseStart }}>
            {loose.map((g) => groupNode(g, looseStart))}
          </div>
        )}
      </div>
      {movable && !!sections?.length && !loose.length && drag.dragging?.sectionId && (
        <div className="bot-drop-zones">
          <div {...drag.place(null)}>None</div>
        </div>
      )}
      {!chats.length && teamCan(state, "agents", "chat") && (
        <div className="chats-empty">
          <button className="link-button" onClick={actions.newChat}>
            Start your first chat <ArrowRight size={15} />
          </button>
        </div>
      )}
      {!!chats.length && !matched && (
        <p className="group-foot bots-none">
          {query
            ? "No matching chats."
            : filter === "unread"
              ? "You're all caught up."
              : filter === "running"
                ? "No chats are working right now."
                : filter === "archived"
                ? "No archived chats."
                : filter.startsWith("section:")
                ? "No chats here yet."
                : !showRoutineChats && chats.some((c) => !c.archived && isRoutineChat(c))
                  ? "Routine chats are hidden."
                  : "No chats. Restore one from Archived."}
        </p>
      )}
      {menu.node}
      {dialogs.node}
      {sectionForm.node}
    </>
  );
});

/** Chats: the person's conversations, with search, the filters, Mark all as read, New section and New chat. Bots are on Home. */
export function ChatsPage({
  state,
  actions,
  query,
  setQuery,
  workers,
}: {
  state: State;
  actions: PageActions;
  query: string;
  setQuery: (q: string) => void;
  /** Subagents and teammates show under their chat and open as threads ("child-work-v1"). */
  workers?: WorkerLinks;
}) {
  // Null until the person picks a chip: Threads opens on the leftmost one.
  const [picked, setFilter] = useState<ChatFilter | null>(null);
  const { chips, shown: filter, active, unread } = useChatChips(state, picked);
  const deferredFilter = useDeferredValue(filter);
  const deferredQuery = useDeferredValue(query);
  const pending = deferredFilter !== filter || deferredQuery !== query;
  const dialogs = useAsk();
  const sectionForm = useSectionForm(state, sectionFail(actions), confirmSectionDelete(dialogs.ask));
  const canChat = teamCan(state, "agents", "chat");
  return (
    <div className="page chats-page">
      <div className="page-head">
        <div className="page-heading">
          <h1 className="page-title">Threads</h1>
        </div>
        <div className="page-actions">
          {hasChatSections(state) && canChat && (
            <button className="btn quiet" onClick={() => sectionForm.open()}>
              <FolderPlus size={15} />
              New section
            </button>
          )}
          {unread > 0 && teamCan(state, "agents") && (
            <button className="btn quiet chat-mark-read" onClick={() => actions.markAllRead()}>
              <MailOpen size={15} />
              Mark all as read
            </button>
          )}
          {canChat && (
            // Named apart from the side menu's own New chat button, which the window keeps too.
            <button className="btn primary" aria-label="Start a new chat" onClick={actions.newChat}>
              <MessageSquarePlus size={15} />
              New chat
            </button>
          )}
        </div>
      </div>
      <div className="chats-tools">
        <Input
          className="lg-search-compact chats-search"
          icon={<Search size={15} />}
          aria-label="Search chats"
          placeholder="Search chats"
          value={query}
          onValueChange={setQuery}
        />
        <ChatFilterChips state={state} actions={actions} chips={chips} filter={filter} setFilter={setFilter} />
      </div>
      {pending ? (
        <Skeleton rows={8} label="Loading" />
      ) : (
        <ChatList state={state} actions={actions} query={deferredQuery} filter={deferredFilter} active={active} workers={workers} look="page" />
      )}
      {dialogs.node}
      {sectionForm.node}
    </div>
  );
}

/**
 * The chat list for beside an open chat: the same groups and rows as the Chats page in a narrow
 * column (about 340px) with its own scroll, its own search and filters, and a small header with
 * Chats, New section, Mark all as read and New chat. `selectedChatId` is drawn selected.
 */
export function ChatListColumn({
  state,
  actions,
  selectedChatId,
  fold,
  workers,
}: {
  state: State;
  actions: PageActions;
  /** The chat open beside the list. */
  selectedChatId?: string;
  /** Subagents and teammates show under their chat and open as threads ("child-work-v1"). */
  workers?: WorkerLinks;
  /** The side column's fold button, when the list is the side column. */
  fold?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [picked, setFilter] = useState<ChatFilter | null>(null);
  const { chips, shown: filter, active, unread } = useChatChips(state, picked, selectedChatId);
  const deferredFilter = useDeferredValue(filter);
  const deferredQuery = useDeferredValue(query);
  const pending = deferredFilter !== filter || deferredQuery !== query;
  const dialogs = useAsk();
  const sectionForm = useSectionForm(state, sectionFail(actions), confirmSectionDelete(dialogs.ask));
  const canChat = teamCan(state, "agents", "chat");
  return (
    <section className="chatlist-column" aria-label="Threads">
      <div className="chatlist-head">
        <div className="chatlist-title">
          <h2>Threads</h2>
          {fold}
          {hasChatSections(state) && canChat && (
            <button className="icon-btn" aria-label="New section" title="New section" onClick={() => sectionForm.open()}>
              <FolderPlus size={16} />
            </button>
          )}
          {unread > 0 && teamCan(state, "agents") && (
            <button className="icon-btn" aria-label="Mark all as read" title="Mark all as read" onClick={() => actions.markAllRead()}>
              <MailOpen size={16} />
            </button>
          )}
          {canChat && (
            <button className="icon-btn chatlist-new" aria-label="Start a new chat" title="New chat" onClick={actions.newChat}>
              <Plus size={17} />
            </button>
          )}
        </div>
        <Input
          className="lg-search-compact chats-search"
          icon={<Search size={15} />}
          aria-label="Search threads"
          placeholder="Search threads"
          value={query}
          onValueChange={setQuery}
        />
        <ChatFilterChips state={state} actions={actions} chips={chips} filter={filter} setFilter={setFilter} />
      </div>
      <div className="chatlist-scroll">
        {pending ? (
          <Skeleton rows={8} label="Loading" />
        ) : (
          <ChatList state={state} actions={actions} query={deferredQuery} filter={deferredFilter} active={active} selectedChatId={selectedChatId} workers={workers} look="column" />
        )}
      </div>
      {dialogs.node}
      {sectionForm.node}
    </section>
  );
}
