// A bot's page, its own space (Botkins Face spec pages 7 and 28): what waits on the person, its feed,
// ideas, goals, threads, work, activity, files and spaces, and Edit bot. A group with nothing in it is
// left out, and one that can't be read yet has no number. What belongs to which bot, and where links to
// the old Today, Spaces, Tasks and Activity pages go, is in shared/botSpace.ts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AppWindow, Archive, BookOpen, CalendarClock, ChevronRight, CircleAlert, CircleCheck, ExternalLink, File, FileAudio, FileImage, FileText, FileVideo, Folder,
  Lightbulb, ListChecks, MessageCircle, MessageSquare, Pencil, Plus, Search, Target, Users, Zap, type LucideIcon,
} from "lucide-react";
import { BotAvatar, botActivity } from "./Avatar";
import BoardPanel from "./Board";
import { BotEdit, BotEditDetail, canOpenDetail, detailTitle } from "./BotEdit";
import { activityRows, activityWhen, botPart, pageSpot, type ActivityRow, type BotDetail } from "./botPageModel";
import { colorOf, lookOf } from "./botkins";
import FacePage, { FaceAction } from "./face/FacePage";
import { FaceRow } from "./face/FaceRow";
import { showsProactive } from "./BotProactive";
import { canOpenActivity } from "./inboxQueue";
import { openMarkdown } from "./markdownSession";
import { ChatRow, shortTime, keepsMainChats, useMenu, type MenuItem, type PageActions } from "./Pages";
import { openPdf, pdfHost } from "./pdfSession";
import { botCards, botPageGroups, botSpaces, botTasks, botThreads, offlineNote, taskOwner, VIEW_TITLES, type BotView } from "./shared/botSpace";
import { faceColors, type FaceActivity, type FaceStatus } from "./shared/face";
import { isMarkdownFile, isPdfFile } from "./shared/htmlFile";
import { AllSpaces } from "./SpacePage";
import { hasSpaces, spaceLine, spaceName } from "./spaces";
import TasksPage from "./Tasks";
import { memberTeam, teamCan } from "./teamAccess";
import { TeamWork } from "./TeamWork";
import Today from "./Today";
import type { Artifact, BoardItem, Bot, State } from "./types";
import type { ChildWorkRow } from "./shared/childWork";
import { ActivityPage } from "./Work";
import { isQuietRoutineChat, isUnread } from "../desktop/link/routine-chat.mjs";
import "./agents.css";
import "./botSpace.css";
import "./face/faceParts.css";

/** What the page is asked to open: a part of it, one item there, or a row of Edit bot. `n` goes up with each ask. */
export type BotPlace = { view?: BotView; item?: string; detail?: BotDetail; create?: boolean; n: number };

type Props = {
  state: State;
  bot: Bot;
  actions: PageActions;
  /** After Delete. */
  removed: () => void;
  /** Opens the setup steps of the bot's Proactive agent as the page appears (the shell's `actions.proactiveSetup`). */
  proactiveSetup?: boolean;
  place?: BotPlace;
  /** Which part is open, so that Back from a chat returns to it. */
  moved?: (at: Omit<BotPlace, "n" | "create">) => void;
  /** Opens Flows on one flow, a bot's flows or a new one. */
  routines?: (target: { id?: string; botId?: string; create?: boolean }) => void;
  /** What the bot is up to, as its face on Home says it. */
  status: FaceStatus;
  /** What waits on the person from it (face/FaceAttention.tsx), and how many. */
  waiting: { count: number; /** Some were put aside today, so the list is kept for Restore. */ aside: boolean; list: ReactNode };
  openSpace: (id: string, panel?: string) => void;
  /** Opens a chat the computer just made. */
  openNew: (chatId: string) => void;
  openWorker?: (row: ChildWorkRow) => void;
  /** Opens a card that belongs to another bot, on that bot's page. */
  openCard: (id: string) => void;
  boardChat: (botId: string, text: string, send: boolean, item?: BoardItem) => Promise<void>;
  /** Asks for a panel on a computer without Spaces. */
  requestPanel: (botId: string, text: string) => Promise<void>;
};

const FILE_ICONS: Partial<Record<Artifact["kind"], LucideIcon>> = { folder: Folder, image: FileImage, video: FileVideo, audio: FileAudio };
const ACTIVITY_ICONS: Record<ActivityRow["kind"], LucideIcon> = { working: Zap, upcoming: CalendarClock, done: CircleCheck, failed: CircleAlert };
const ACTIVITY_WORDS: Record<ActivityRow["kind"], string> = { working: "Working", upcoming: "Next run", done: "", failed: "" };
const PEEK = 3;
const PAGE = 40;

const fileIcon = (item: Artifact) => FILE_ICONS[item.kind] ?? (/^text\/|pdf|json|xml/.test(item.mime) ? FileText : File);

export default function BotProfile(props: Props) {
  const { state, bot, actions, place, proactiveSetup } = props;
  const [at, setAt] = useState<Partial<BotPlace>>(() => {
    // Proactive's setup is on its row of Edit bot.
    const detail = place?.detail ?? (proactiveSetup && showsProactive(state, bot) ? "proactive" : undefined);
    return detail ? { view: "edit", detail, n: place?.n } : place ? { ...place } : {};
  });
  const handled = useRef(place?.n ?? 0);
  useEffect(() => {
    if (!place || place.n === handled.current) return;
    handled.current = place.n;
    setAt(place.detail ? { view: "edit", detail: place.detail, n: place.n } : { ...place });
  }, [place]);
  const { moved } = props;
  useEffect(() => moved?.({ view: at.view, detail: at.detail, item: at.view === "activity" ? at.item : undefined }), [at]);
  const detail = at.view === "edit" && at.detail && canOpenDetail(state, bot, at.detail, !!props.routines) ? at.detail : undefined;
  const colors = faceColors(lookOf(bot), colorOf(bot));
  const home = { label: bot.name, go: () => setAt({}) };
  const go = (view: BotView, more: Partial<BotPlace> = {}) => setAt({ view, ...more });
  // Each part starts at its top, with the keyboard on its title.
  const spot = pageSpot(at, detail);
  const opened = useRef(spot);
  useEffect(() => {
    if (opened.current === spot) return;
    opened.current = spot;
    document.querySelector<HTMLElement>(".face-page h1")?.focus({ preventScroll: true });
  }, [spot]);

  if (!at.view) return <BotHome {...props} colors={colors} go={go} />;
  if (at.view === "edit")
    return (
      <FacePage key={spot} title={detail ? detailTitle(detail) : VIEW_TITLES.edit} accent={colors} back={detail ? { label: "Edit bot", go: () => setAt({ view: "edit" }) } : home}>
        <OfflineLine state={state} bot={bot} />
        {detail
          ? <BotEditDetail state={state} bot={bot} actions={actions} detail={detail} proactiveSetup={proactiveSetup} routines={props.routines} />
          : <BotEdit state={state} bot={bot} actions={actions} open={(next) => setAt({ view: "edit", detail: next })} removed={props.removed} />}
      </FacePage>
    );
  return (
    <FacePage key={spot} title={VIEW_TITLES[at.view]} accent={colors} back={home} wide={at.view === "work" || at.view === "activity" || at.view === "spaces"}>
      <OfflineLine state={state} bot={bot} />
      <div className={"face-parts bot-view bot-view-" + at.view}><BotPart {...props} at={at} go={go} /></div>
    </FacePage>
  );
}

/** Said once at the top while the bot's computer is away. */
function OfflineLine({ state, bot }: { state: State; bot: Bot }) {
  const host = state.remote?.using ?? (bot.hostId && bot.hostId !== "local" ? state.remote?.unifiedHosts?.find((h) => h.id === bot.hostId) : undefined);
  const note = offlineNote(host?.name, host?.state);
  return note ? <p className="bot-space-offline" role="status">{note}</p> : null;
}

/** What this person may open here. The computer enforces the same. */
function botSees(state: State) {
  const member = memberTeam(state);
  const owner = !member && !state.remote?.using?.member;
  return {
    board: canOpenActivity(state), threads: teamCan(state, "chats"), work: teamCan(state, "tasks"), activity: teamCan(state, "chats"),
    // The list of what a bot made is the owner's (link/team.mjs "artifacts.list").
    files: owner && typeof window.botkins["artifacts.list"] === "function",
    spaces: canOpenActivity(state),
  };
}

/** The bot's files, newest first, a page at a time. `items` is undefined until the first answer. */
function useBotFiles(state: State, bot: Bot, on: boolean) {
  const [items, setItems] = useState<Artifact[]>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const turn = useRef(0);
  const load = async (from?: string) => {
    const mine = from ? turn.current : ++turn.current;
    try {
      const page = await window.botkins["artifacts.list"]({ botId: bot.id, ...(from && { cursor: from }) });
      if (mine !== turn.current) return;
      setItems((held) => (from ? [...(held ?? []), ...page.items] : page.items));
      setCursor(page.nextCursor);
      setFailed(false);
    } catch {
      if (mine === turn.current) setFailed(true);
    }
  };
  useEffect(() => {
    if (on) void load();
    return () => void turn.current++;
  }, [bot.id, on, state.artifacts?.revision]);
  return { items, failed, more: cursor ? () => load(cursor) : undefined, retry: () => load() };
}

function openFile(state: State, item: Artifact, fail: (e: unknown) => void) {
  if (isMarkdownFile(item)) return openMarkdown(item, false);
  if (isPdfFile(item)) return openPdf({ item, local: false, host: pdfHost(state) });
  const remote = !!state.remote?.using || item.id.startsWith("rh~");
  void (item.url ? window.botkins.openLink(item.url) : remote ? window.botkins.artifactCopy(item.id, "open") : window.botkins.openChatPath(item.path, "open")).catch(fail);
}

const isRoutineOf = (state: State) => (state.settings.showRoutineChats ? undefined : (chat: State["chats"][number]) => isQuietRoutineChat(chat));

type Go = (view: BotView, more?: Partial<BotPlace>) => void;

function BotHome(props: Props & { colors: ReturnType<typeof faceColors>; go: Go }) {
  const { state, bot, actions, colors, go, routines, status, waiting } = props;
  const menu = useMenu();
  const sees = botSees(state);
  const files = useBotFiles(state, bot, sees.files);
  const now = Date.now();
  const activity = botActivity(state, bot.id) as FaceActivity;
  const primary = state.bots[0]?.id === bot.id;
  const channels = [...new Set((state.channels ?? []).filter((c) => c.botId === bot.id && c.enabled && !c.paused).map((c) => (c.kind === "imessage" ? "iMessage" : c.kind[0].toUpperCase() + c.kind.slice(1))))];
  const isRoutine = isRoutineOf(state);

  const cards = (["feed", "idea", "goal"] as const).map((kind) => [kind, botCards(state.board, bot.id, kind, now).filter((c) => !c.parentGoalId).sort((a, b) => Number(a.read) - Number(b.read) || b.updatedAt - a.updatedAt)] as const);
  const board = Object.fromEntries(cards) as Record<"feed" | "idea" | "goal", BoardItem[]>;
  const threads = botThreads(state.chats, bot.id, { isRoutine });
  const member = !!memberTeam(state);
  const tasks = member ? memberTasks(state, bot) : botTasks(state.tasks, bot.id, state.bots);
  const openTasks = tasks.filter((t) => t.status !== "done");
  const rows = activityRows(bot.id, state.chats, state.runs, now, PEEK * 3);
  // A finished turn of a chat listed just above is not news. Working, upcoming and failed ones always are.
  const listed = new Set(sees.threads ? threads.slice(0, PEEK).map((c) => c.id) : []);
  const news = rows.filter((row) => row.kind !== "done" || !listed.has(row.chatId!));
  const spaces = hasSpaces(state) ? botSpaces(state.spaces, state.panels, bot.id, state.bots) : [];
  const panels = state.panels.filter((p) => p.botId === bot.id);
  // Finished, archived or hidden things keep their group, without a number, so they can still be found.
  const count = (open: number, rest: boolean, known = true) => (!known || (!open && rest) ? undefined : open);
  const groups = botPageGroups({
    updates: count(waiting.count, waiting.aside),
    aside: waiting.aside,
    feed: count(board.feed.length, botCards(state.board, bot.id, "feed", now, true).length > 0, !!state.board),
    idea: count(board.idea.length, botCards(state.board, bot.id, "idea", now, true).length > 0, !!state.board),
    // The follow-ups of every bot are on the primary's Goals.
    goal: count(board.goal.length, botCards(state.board, bot.id, "goal", now, true).length > 0 || (primary && !!state.improvement?.following.length), !!state.board),
    threads: count(threads.length, botThreads(state.chats, bot.id, { archived: true, isRoutine }).length > 0),
    work: count(openTasks.length, tasks.length > 0, !!state.tasks),
    activity: rows.length ? undefined : 0,
    // Not drawn while the first page is on its way; without a number when there is more, or it couldn't be read.
    files: files.failed ? undefined : files.more ? undefined : files.items?.length ?? 0,
    spaces: hasSpaces(state) ? spaces.length : panels.length,
  }, sees);

  const peek: Record<Exclude<BotView, "edit">, () => ReactNode> = {
    updates: () => waiting.list,
    feed: () => cardRows("feed"),
    idea: () => cardRows("idea"),
    goal: () => cardRows("goal"),
    threads: () => threads.slice(0, PEEK).map((c) => <FaceRow key={c.id} icon={c.botIds && c.botIds.length > 1 ? <Users size={20} /> : <MessageSquare size={20} />} title={c.title} time={shortTime(c.time)} unread={isUnread(c)} onClick={() => actions.open(c.id)} />),
    work: () => openTasks.slice(0, PEEK).map((t) => <FaceRow key={t.id} icon={<ListChecks size={20} />} title={t.title} sub={TASK_WORDS[t.status]} onClick={() => go("work", { item: t.id })} />),
    activity: () => news.slice(0, PEEK).map((row) => {
      const Icon = ACTIVITY_ICONS[row.kind];
      return <FaceRow key={row.id} icon={<Icon size={20} />} title={row.title} sub={[ACTIVITY_WORDS[row.kind], row.sub].filter(Boolean).join(" · ")} time={activityWhen(row.time, now)} onClick={() => (row.routineId ? routines?.({ id: row.routineId }) : go("activity", { item: row.id.slice(2) }))} />;
    }),
    files: () => files.items?.slice(0, PEEK).map((item) => <FileRow key={item.id} state={state} item={item} fail={actions.fail} />),
    spaces: () => hasSpaces(state)
      ? spaces.slice(0, PEEK).map((s) => <FaceRow key={s.id} icon={<AppWindow size={20} />} title={spaceName(s)} sub={spaceLine(s)} unread={s.changed > 0} onClick={() => (s.apps && s.builtin === "today" ? go("spaces") : props.openSpace(s.id))} />)
      : panels.slice(0, PEEK).map((p) => <FaceRow key={p.id} icon={<AppWindow size={20} />} title={p.title} onClick={() => go("spaces")} />),
  };
  function cardRows(kind: "feed" | "idea" | "goal") {
    const Icon = kind === "goal" ? Target : kind === "idea" ? Lightbulb : BookOpen;
    return board[kind].slice(0, PEEK).map((card) => <FaceRow key={card.id} icon={<Icon size={20} />} title={card.title} time={shortTime(card.createdAt)} unread={!card.read} onClick={() => go(kind, { item: card.id })} />);
  }

  const chat = teamCan(state, "chats", "create");
  const start: MenuItem[] = [
    ...(chat ? [{ label: "New chat", icon: MessageSquare, run: () => actions.newChatWith(bot.id) }] : []),
    ...(sees.work && !member ? [{ label: "New task", icon: ListChecks, run: () => go("work", { create: true }) }] : []),
    ...(sees.board && teamCan(state, "today", "use") ? [{ label: "New goal", icon: Target, run: () => go("goal", { create: true }) }] : []),
    ...(sees.spaces && chat && teamCan(state, "today", "create") ? [{ label: "New space", icon: AppWindow, run: () => go("spaces", { create: true }) }] : []),
    ...(routines && teamCan(state, "routines", "create") ? [{ label: "New flow", icon: CalendarClock, run: () => routines({ botId: bot.id, create: true }) }] : []),
  ];
  return (
    <FacePage title={bot.name} accent={colors} actions={<>
      {start.length > 0 && <FaceAction aria-haspopup="menu" className="menu-button" onClick={(e) => menu.show(e, "New", start)}><Plus size={17} aria-hidden="true" />New</FaceAction>}
      <FaceAction onClick={() => go("edit")}><Pencil size={16} aria-hidden="true" />Edit bot</FaceAction>
      {chat && <FaceAction primary onClick={() => (keepsMainChats(state) ? actions.mainChat(bot.id) : actions.botChat(bot))}><MessageCircle size={17} aria-hidden="true" />{keepsMainChats(state) ? "Main chat" : "Chat"}</FaceAction>}
    </>}>
      <div className="bot-space-hero">
        <BotAvatar bot={bot} state={activity} size={112} animated />
        <div>
          <p className="bot-space-role">{bot.role}</p>
          <p className="bot-space-status"><i className={"bots-dot tone-" + status.tone} aria-hidden="true" />{[status.label, primary && "Primary", bot.pinned && !primary && "Pinned", bot.hidden && "Hidden", channels.length > 0 && "On " + channels.join(", ")].filter(Boolean).join(" · ")}</p>
          {bot.summary && <p className="bot-space-about">{bot.summary}</p>}
        </div>
      </div>
      <OfflineLine state={state} bot={bot} />
      {groups.map((group) => (
        <section key={group.view} className="bot-space-group" aria-label={group.title}>
          <h2>
            <button type="button" onClick={() => go(group.view)} aria-label={"All " + group.title.toLowerCase()}>
              {group.title}{group.count !== undefined && <small>{group.count}</small>}<ChevronRight size={18} aria-hidden="true" />
            </button>
          </h2>
          {peek[group.view]()}
        </section>
      ))}
      {!groups.length && <p className="bot-space-quiet">Nothing here yet. What {bot.name} makes, plans and finishes shows on this page.</p>}
      {menu.node}
    </FacePage>
  );
}

const TASK_WORDS: Record<string, string> = { blocked: "Blocked", review: "In review", working: "Working", ready: "Ready", later: "Later" };

/** A member's shared tasks: the bot's own, and on the first bot those with no bot. */
const memberTasks = (state: State, bot: Bot) => (state.tasks ?? []).filter((t) => t.status !== "archived" && (taskOwner(t, state.bots) ?? state.bots[0]?.id) === bot.id);

function FileRow({ state, item, fail }: { state: State; item: Artifact; fail: (e: unknown) => void }) {
  const Icon = item.url ? ExternalLink : fileIcon(item);
  return <FaceRow icon={<Icon size={20} />} title={item.name} sub={item.chatTitle} time={shortTime(item.time)} onClick={() => openFile(state, item, fail)} />;
}

/** One part of the bot's page in full. */
function BotPart(props: Props & { at: Partial<BotPlace>; go: Go }) {
  const { state, bot, actions, at } = props;
  const primary = state.bots[0]?.id === bot.id;
  const sees = botSees(state);
  // The same pages as before, given only this bot's part of the workspace.
  const own = useMemo<State>(() => ({ ...state, ...botPart(state, bot.id) }), [state, bot.id]);
  const [filter, setFilter] = useState("All");
  const [run, setRun] = useState<string | undefined>(at.view === "activity" ? at.item : undefined);
  // The run that is open is part of where the person is.
  useEffect(() => {
    if (at.view === "activity") props.moved?.({ view: "activity", item: run });
  }, [run]);
  switch (at.view) {
    case "updates":
      return props.waiting.count || props.waiting.aside ? props.waiting.list : <Quiet>Nothing needs you from {bot.name}.</Quiet>;
    case "feed": case "idea": case "goal":
      return sees.board ? (
        <BoardPanel key={at.view} state={state} only={at.view} bot={bot} everyone={primary} cards={(state.board ?? []).filter((card) => card.botId === bot.id)} focus={at.item} startGoal={at.create}
          startChat={props.boardChat} openChat={actions.open} openCard={props.openCard} fail={actions.fail} />
      ) : <NotShared />;
    case "threads":
      return sees.threads ? <BotThreads state={state} bot={bot} actions={actions} /> : <NotShared />;
    case "work":
      return !sees.work ? <NotShared />
        : memberTeam(state) ? <TeamWork state={state} tab="Tasks" bot={bot} openChat={actions.open} />
        : <TasksPage state={state} bot={bot} target={{ taskId: at.item, create: at.create, n: at.item || at.create ? 1 : 0 }} openChat={actions.open} fail={actions.fail} />;
    case "activity":
      return sees.activity ? <ActivityPage state={own} bot={bot} actions={actions} filter={filter} setFilter={setFilter} routines={(target) => props.routines?.(target ?? {})} selected={run} select={setRun} openWorker={props.openWorker} /> : <NotShared />;
    case "files":
      return sees.files ? <BotFiles state={state} bot={bot} fail={actions.fail} /> : <NotShared />;
    case "spaces":
      return !sees.spaces ? <NotShared />
        : hasSpaces(state) ? <AllSpaces state={state} bot={bot} startNew={at.create} openSpace={props.openSpace} openNew={props.openNew} fail={actions.fail} />
        : <Today state={own} open={actions.open} fail={actions.fail} request={(text) => props.requestPanel(bot.id, text)} />;
  }
  return null;
}

const Quiet = ({ children }: { children: ReactNode }) => <p className="bot-space-quiet">{children}</p>;
const NotShared = () => <Quiet>This isn’t shared with you.</Quiet>;

function BotThreads({ state, bot, actions }: { state: State; bot: Bot; actions: PageActions }) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const isRoutine = isRoutineOf(state);
  const chats = botThreads(state.chats, bot.id, { archived, query, isRoutine });
  const kept = botThreads(state.chats, bot.id, { archived: true, isRoutine }).length;
  return (
    <>
      <div className="bot-view-tools">
        <label className="bots-search">
          <Search size={18} aria-hidden="true" />
          <input type="search" aria-label={"Search threads with " + bot.name} placeholder="Search threads" value={query} onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); }} />
        </label>
        {(kept > 0 || archived) && <FaceAction aria-pressed={archived} onClick={() => { setArchived(!archived); setLimit(PAGE); }}><Archive size={16} aria-hidden="true" />Archived</FaceAction>}
      </div>
      {chats.slice(0, limit).map((c) => <ChatRow key={c.id} state={state} chat={c} open={actions.open} actions={actions} look="card" />)}
      {!chats.length && <Quiet>{query.trim() ? "No threads match." : archived ? "Nothing archived." : "No threads yet. Main chat is always there."}</Quiet>}
      {chats.length > limit && <FaceAction onClick={() => setLimit(limit + PAGE)}>Show more</FaceAction>}
    </>
  );
}

function BotFiles({ state, bot, fail }: { state: State; bot: Bot; fail: (e: unknown) => void }) {
  const { items, failed, more, retry } = useBotFiles(state, bot, true);
  return (
    <>
      {failed && <div className="bot-view-tools"><Quiet>The files couldn’t be read from {bot.hostName ?? state.remote?.using?.name ?? "this computer"}.</Quiet><FaceAction onClick={() => void retry()}>Try again</FaceAction></div>}
      {items?.map((item) => <FileRow key={item.id} state={state} item={item} fail={fail} />)}
      {items && !items.length && !failed && <Quiet>Nothing made yet.</Quiet>}
      {more && <FaceAction onClick={() => void more()}>Show more</FaceAction>}
    </>
  );
}
