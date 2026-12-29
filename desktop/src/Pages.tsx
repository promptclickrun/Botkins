import { orderedRowBots, rosterOrder } from "./botRowOrder";
import { HostChip } from "./RemoteHosts";
import { isQuietRoutineChat, isUnread } from "../desktop/link/routine-chat.mjs";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { isPrimaryPointerPress } from "./transcriptViewport";
import { placeMenu } from "./menuPlacement";
import { createPortal } from "react-dom";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  FileDown,
  FolderMinus,
  Copy,
  Ellipsis,
  Eye,
  EyeOff,
  FolderGit2,
  FolderKanban,
  FolderInput,
  FolderPlus,
  Hash,
  Mail,
  MailOpen,
  MessageSquarePlus,
  Pencil,
  Pin,
  PinOff,
  RotateCw,
  Star,
  Trash2,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { Button, Input } from "glisse";
import { BotAvatar, botActivity, chatActivity, type AvatarState } from "./Avatar";
import { previewOfMessage, shortTimeFrom, startOfDay } from "./chatListItems";
import { useStableFunctions } from "./stable";
import "./chatlist.css";
import { keepAs, primaryKey } from "./primaryKept";
import { replacements, rosterGroups } from "./shared/botSpace";
import type { Bot, Chat, Section, State } from "./types";
import { rowViewer, teamCan } from "./teamAccess";
import { CHAT_EXPORT_FORMATS, canExportChat, exportChat } from "./chatExport";
import { botUnreadChats } from "./unread";
import { benchCount } from "./benchCount";
import "./agents.css";
import "./groups.css";
import "./home.css";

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
export type PageActions = {
  open: (chatId: string, messageIndex?: number) => void;
  botChat: (bot: Bot) => void;
  /** Marks every unread chat that counts toward this bot's dot as read. */
  markBotRead: (botId: string) => void;
  mainChat: (botId: string) => void;
  addBot: () => void;
  newChat: () => void;
  /** Opens New chat with this project picked. */
  newChatIn?: (projectId: string) => void;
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
      /** What it does, where the label can't say it all: on hover, and to a screen reader. */
      about?: string;
      /** A quieter second line, such as a time. */
      detail?: string;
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
            title={item.about}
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
            <span>{item.label}{item.detail && <small>{item.detail}</small>}</span>
            {item.submenu && <ChevronRight size={14} className="menu-more" />}
          </button>
        ),
      )}
    </div>,
    request.from?.closest(".face-menu-layer, dialog") ?? document.body,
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
  className?: string;
  title: string;
  body?: string;
  confirm: string;
  danger?: boolean;
  /** Set to ask for text; the answer is the trimmed text. */
  field?: { label: string; value: string; max: number; emoji?: boolean };
  /** Set to ask for one of these; the answer is its value. The first is picked. */
  choices?: { label: string; options: { value: string; label: string }[] };
};

function AskDialog({ ask, done }: { ask: Ask; done: (answer: string | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(ask.field?.value ?? ask.choices?.options[0]?.value ?? "");
  useEffect(() => {
    ref.current?.showModal();
    if (ask.field?.emoji) void window.botkins.showEmojiPanel();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className={ask.className ? `ask-dialog ${ask.className}` : "ask-dialog"}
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
          done(ask.field ? value.trim() : ask.choices ? value : "ok");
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
        {ask.choices && (
          <label>
            {ask.choices.label}
            <select value={value} onChange={(e) => setValue(e.target.value)}>
              {ask.choices.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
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
/** Whether the computer in use keeps a Main chat for each bot (every current one does). */
export const keepsMainChats = (state: State) => !state.remote?.using || state.remote.using.capabilities.includes("main-chat-v1");

/** Pinning from either list updates the same personal order, including changes made while it saves. */
export function useBotPin(state: State, ordered: readonly Bot[]) {
  const latest = useRef({ state, ordered });
  latest.current = { state, ordered };
  return async (bot: Bot) => {
    await api().setBotFlags(bot.id, { pinned: !bot.pinned });
    const { state, ordered } = latest.current;
    if (!state.settings.carouselOrder?.length) return;
    const updated = ordered.map(b => b.id === bot.id ? { ...b, pinned: !bot.pinned } : b);
    const next = rosterGroups(updated, state.sections).flatMap(group => group.bots.map(b => b.id));
    await api().setPreferences({ carouselOrder: rosterOrder(state, next).carouselOrder });
  };
}

/** The bot ⋯ menu, shared by bot cards, the sidebar and the bot page. */
export function botMenuItems(state: State, b: Bot, actions: PageActions, ask: AskFn, pin: (bot: Bot) => Promise<void>, editOrder?: () => void): MenuItem[] {
  const view = rowViewer(state, b);
  const primary = state.bots.find(bot => (bot.hostId ?? "local") === (b.hostId ?? "local"))?.id === b.id;
  const sections = state.sections ?? [];
  const hasUnread = botUnreadChats(state.chats, b.id).length > 0;
  const items: MenuItem[] = [
    { label: "New chat", icon: MessageSquarePlus, run: () => actions.newChatWith(b.id) },
    { label: "Bot page", icon: UserRound, run: () => actions.botPage(b.id) },
    ...(hasUnread ? [{ label: "Mark as read", icon: MailOpen, run: () => actions.markBotRead(b.id) }] : []),
    "separator",
    {
      label: b.pinned ? "Unpin" : "Pin",
      icon: b.pinned ? PinOff : Pin,
      run: () => run(actions, pin(b)),
    },
    ...(view.arrange && editOrder ? [{ label: "Edit order", icon: ArrowUpDown, run: editOrder }] : []),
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
    ...(!primary ? [{ label: "Make primary", icon: Star, run: () => run(actions, api().makePrimary(b.id)) }] : []),
    // The backend refuses to hide the primary bot.
    ...(!primary || b.hidden || !view.owner ? [{
      label: b.hidden ? "Show" : "Hide",
      icon: b.hidden ? Eye : EyeOff,
      run: () => run(actions, api().setBotFlags(b.id, { hidden: !b.hidden })),
    }] : []),
    "separator",
    {
      label: "Duplicate",
      icon: Copy,
      run: () => run(actions, api().duplicateBot(b.id)),
    },
    {
      label: "Delete…",
      icon: Trash2,
      danger: true,
      disabled: state.bots.length < 2,
      run: () => run(actions, deleteBot(b, ask, state)),
    },
  ];
  const kept = items.filter((item) => {
    if (item === "separator") return true;
    if (item.label === "Bot page") return view.can("agents");
    if (!view.online) return false;
    if (item.label === "New chat") return view.can("agents", "chat") && view.can("chats", "create");
    if (item.label === "Mark as read") return view.can("agents") && view.can("chats");
    if (["Pin", "Unpin", "Hide", "Show", "Edit order"].includes(item.label)) return view.arrange;
    if (item.label === "Duplicate") return view.can("agents", "create");
    // A peer cannot use this computer's sections, primary or replacement candidates.
    if ((view.other || !view.owner) && (item.label === "Move to section" || item.label === "Make primary" || (primary && item.danger))) return false;
    if (item.label.startsWith("Delete")) return view.can("agents", "delete");
    return view.can("agents", "manage");
  });
  return kept.filter((item, index) => item !== "separator" || (index > 0 && index < kept.length - 1 && kept[index - 1] !== "separator"));
}

/** Asks, then deletes. The primary bot goes only once the person has said who takes over. */
export async function deleteBot(b: Bot, ask: AskFn, state: State) {
  const { bots } = state;
  const others = bots.filter((one) => one.id !== b.id);
  const next = bots[0]?.id !== b.id ? [] : replacements(bots, b.id).length ? replacements(bots, b.id) : others;
  const answer = await ask({
    title: "Delete " + b.name + "?",
    body: "This removes " + b.name + " and all of its chats, panels and history. You can't undo this.",
    ...(next.length > 0 && { choices: { label: "Your new primary bot", options: next.map((one) => ({ value: one.id, label: one.name })) } }),
    confirm: "Delete bot",
    danger: true,
  });
  if (!answer) return false;
  if (next.length) {
    await api().makePrimary(answer);
    // Chosen here, so it isn't offered again when both changes arrive at once.
    keepAs(primaryKey(state), next.find((one) => one.id === answer)!);
  }
  try {
    await api().deleteBot(b.id);
  } catch (e) {
    // A bot that is still answering stays, and stays primary.
    if (next.length) await api().makePrimary(b.id).catch(() => {});
    throw e;
  }
  return true;
}

/** The person's section order with one section moved up (-1) or down (1), or null when it is already at that end. */
export function movedSection(sections: Section[], id: string, by: -1 | 1): string[] | null {
  const ids = sections.map((section) => section.id);
  const at = ids.indexOf(id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= ids.length) return null;
  [ids[at], ids[to]] = [ids[to], ids[at]];
  return ids;
}

export function sectionMenuItems(sections: Section[], section: Section, actions: PageActions, ask: AskFn): MenuItem[] {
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

export function regenerateTitleItem(state: State, chat: Chat, fail: (error: unknown) => void): MenuItem | undefined {
  const view = rowViewer(state, chat);
  if (
    !view.supports("chat-title-regeneration-v1") ||
    !view.can("chats", "manage") ||
    (!view.owner && chat.createdBy !== view.memberId) ||
    chat.main || chat.topicChannel || !(chat.count ?? chat.messages.length) ||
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

function chatMenuItems(state: State, chat: Chat, actions: PageActions, ask: AskFn): MenuItem[] {
  const titleItem = regenerateTitleItem(state, chat, actions.fail);
  const exportItem = exportChatItem(state, chat, actions.fail);
  const view = rowViewer(state, chat);
  const mine = view.owner || view.memberId === chat.createdBy;
  const canDelete = mine && view.can("chats", "delete");
  const common: MenuItem[] = [
    {
      label: chat.pinned ? "Unpin" : "Pin",
      icon: chat.pinned ? PinOff : Pin,
      run: () => run(actions, api().setChatFlags(chat.id, { pinned: !chat.pinned })),
    },
    // Only when the computer in use keeps sections; without them the menu is as before.
    ...(!isQuietRoutineChat(chat)
      ? [
          {
            label: chat.unread ? "Mark as read" : "Mark as unread",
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
    ...(canDelete ? ["separator", {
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
    }] as MenuItem[] : []),
  ];
  return [
    ...common,
    ...(!chat.topicChannel && mine && view.can("chats", "manage") ? [{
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
    }] : []),
    ...(titleItem ? [titleItem] : []),
    ...(exportItem ? [exportItem] : []),
    {
      label: chat.archived ? "Restore" : "Archive",
      icon: chat.archived ? ArchiveRestore : Archive,
      run: () => run(actions, api().setChatFlags(chat.id, { archived: !chat.archived })),
    },
    // A chat in a channel can leave it. Its next turn carries the transcript.
    ...(view.owner && !chat.topicChannel && !chat.projectChat && chat.projectId
      ? [{ label: "Remove from channel", icon: FolderMinus, run: () => run(actions, (async () => {
          if (await ask({ title: "Remove “" + chat.title + "” from this channel?", body: "The chat keeps its history.", confirm: "Remove from channel", danger: true }))
            await api().setChatProject(chat.id, null, "default");
        })()) }]
      : []),
    ...(canDelete ? ["separator", {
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
    }] as MenuItem[] : []),
  ];
}

/** The ⋯ menu of a chat row: everything a chatting person can do with it, else Mark as read. */
export function rowMenuItems(state: State, chat: Chat, actions: PageActions, ask: AskFn): MenuItem[] {
  return rowViewer(state, chat).can("agents", "chat")
    ? chatMenuItems(state, chat, actions, ask)
    : [{ label: "Mark as read", icon: MailOpen, run: () => run(actions, api().setChatFlags(chat.id, { unread: false })) }];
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
};

/** The RowContext of a list, made again only when what it holds changes. The functions must be stable. */
function useRowContext(state: State, fns: Pick<RowContext, "open" | "menu">): RowContext {
  const unified = !!state.remote?.unified;
  const canChat = teamCan(state, "agents", "chat");
  const canRead = teamCan(state, "agents");
  const today = startOfDay();
  const { open, menu } = fns;
  return useMemo(
    () => ({ bots: state.bots, projects: state.projects, team: state.team, unified, canChat, canRead, today, open, menu }),
    [state.bots, state.projects, state.team, unified, canChat, canRead, today, open, menu],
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
}: {
  chat: Chat;
  ctx: RowContext;
  activity: AvatarState;
  /** A group chat's members' states, comma-joined, in the order drawn. */
  memberActivity?: string;
  /** "card": a row of a grouped card (Channels, the bot page). "list": the plain row other pages use. */
  look: "list" | "card";
  /** The chat open beside the list, drawn selected. */
  selected?: boolean;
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
  const unread = isUnread(chat);
  const controls = !!ctx.menu && (ctx.canChat || (unread && ctx.canRead));
  const lastMessage = chat.messages.at(-1);
  const preview = lastMessage?.text ? previewOfMessage(lastMessage) : "";
  const card = look === "card";
  const names = members.length > 1 ? members.map((m) => m.name).join(", ") : b.name;
  // On a card the quiet line says who spoke last, as the phone does: "You: …" or "Gordie: …".
  // A message another bot or an outside agent sent is theirs, never "You": it carries no author.
  const sender = (lastMessage?.from ?? lastMessage?.handoffFrom)?.name?.trim();
  const speaker = sender
    ? sender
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
  const row = (
    <button
      className={"row chatrow" + (unread ? " unread" : "")}
      aria-current={selected ? "true" : undefined}
      onClick={() => ctx.open(chat.id)}
    >
      {avatar}
      <span className="rowtext">
        <span className="rowtop">
          <strong>
            {chat.pinned && ctx.canChat && controls && <Pin size={12} className="row-pin" aria-label="Pinned" />}
            {chat.topicChannel && <Hash size={13} className="row-pin" aria-label="Channel" />}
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
                {lastMessage?.text ? speaker + ": " + preview : chat.topicChannel ? chat.topicChannel.purpose || b.name + " (Lead)" : names + " · No messages yet"}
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
  const wrap = "rowwrap" + (card ? " group-row chat-item" : "") + (selected ? " selected" : "");
  if (!controls) return card ? <div className={wrap}>{row}</div> : row;
  const menu = ctx.menu!;
  return (
    <div
      className={wrap}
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
 * A chat as a row, for a project's chats, a bot's page and Channels, with its own menu.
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
  const fns = useStableFunctions({
    open,
    menu: actions ? (e: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>, c: Chat) => menu.show(e, c.title, rowMenuItems(state, c, actions, dialogs.ask)) : undefined,
  });
  const ctx = useRowContext(state, fns);
  const { activity, members } = rowActivity(state, chat, look === "card");
  return (
    <>
      <ThreadRow chat={chat} ctx={ctx} activity={activity} memberActivity={members} look={look} selected={selected} />
      {menu.node}
      {dialogs.node}
    </>
  );
});

/** The bots of Home's roster, in the person's order. Hidden bots are left out. */
export function rowBots(state: Pick<State, "bots" | "sections"> & Partial<Pick<State, "settings" | "remote">>): Bot[] {
  const { primary, pinned, sections, rest } = arrangeBots(state as State);
  const base = [primary, ...pinned, ...sections.flatMap((s) => s.bots), ...rest].filter((b): b is Bot => !!b && !b.hidden);
  return orderedRowBots(base, state);
}
