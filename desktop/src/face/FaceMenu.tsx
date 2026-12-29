// The same controls live beside a wide chat and in a dismissible drawer everywhere else.
import { ArrowUpDown, ChevronRight, Eye, EyeOff, Hash, Info, LayoutGrid, ListFilter, PanelLeft, Pencil, Pin, Plus, Search, SlidersHorizontal, Smartphone, Star, Store, Workflow, type LucideIcon } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type Dispatch, type SetStateAction } from "react";
import { BotAvatar } from "../Avatar";
import { BrandIcon } from "../BrandIcon";
import { PersonBadge } from "../PersonBadge";
import { viewerBadge } from "../peopleView";
import type { Bot, Chat, State } from "../types";
import { isQuietRoutineChat, isUnreadChat } from "../unread";
import { botMenuItems, rowMenuItems, useAsk, useBotPin, useMenu, type MenuItem, type PageActions } from "../Pages";
import { rowViewer } from "../teamAccess";
import { channelList, type ChannelView } from "../shared/channel";
import { channelBots } from "./ChannelForm";
import { SidebarHeading, SidebarRow } from "./SidebarRow";
import { MOD } from "../places";
import { hostPrimary, sidebarCanOpen } from "./home";
import { FACE_MOTION } from "../shared/face";
import { sidebarGroups, recentBotThreads, nextThreadExpiry, sidebarChannels, type BotFilter } from "../shared/botSidebar";
import { chatIdentity } from "../shared/chatIdentity";
import "./sidebar.css";

export type FacePlace = "Bots" | "Channels" | "Flows" | "Marketplace" | "Settings";
const ICONS: Record<FacePlace, LucideIcon> = { Bots: LayoutGrid, Channels: Hash, Flows: Workflow, Marketplace: Store, Settings: SlidersHorizontal };
const ORDER: FacePlace[] = ["Bots", "Channels", "Flows", "Marketplace", "Settings"];
const filters: BotFilter[] = ["All bots", "Pinned", "Needs you"];

function ChatMarks({ chat }: { chat?: Chat }) {
  return <>
    {chat?.pinned && <Pin size={14} aria-label="Pinned" />}
    {chat && isUnreadChat(chat) && <span className="bot-sidebar-unread" role="img" aria-label="New messages" />}
  </>;
}

export default function FaceMenu({ state, roster, selected, actions, openChannel, channelForm, editOrder, folded, setFolded, waiting, openBot, create, apps, inline, places, notes, search, home, pair, close, returnFocus }: {
  state: State;
  roster: readonly Bot[];
  selected?: Chat;
  actions: PageActions;
  folded: ReadonlySet<string>;
  setFolded: Dispatch<SetStateAction<ReadonlySet<string>>>;
  editOrder: () => void;
  openChannel: (id: string) => void;
  channelForm: (channel?: ChannelView) => void;
  waiting: (id: string) => number;
  openBot: (bot: Bot) => void;
  create?: () => void;
  apps?: () => void;
  inline: boolean;
  places: Partial<Record<FacePlace, () => void>>;
  notes?: Partial<Record<FacePlace, number>>;
  search: () => void;
  pair?: () => void;
  home?: () => void;
  close: () => void;
  returnFocus?: HTMLElement | null;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const [filter, setFilter] = useState<BotFilter>("All bots");
  const [choosing, setChoosing] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const pic = viewerBadge(state);
  const first = hostPrimary(state);
  const available = useMemo(() => roster.filter(bot => sidebarCanOpen(state, bot)),
    [roster, state.remote, state.team, state.inboxMembers, state.chats]);
  const pin = useBotPin(state, roster);
  const menu = useMenu();
  const dialogs = useAsk();
  const toggle = (key: string) => setFolded(before => {
    const next = new Set(before);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const all = filter === "All bots";
  const showBots = all && !!places.Bots;
  const showChannels = all && !!places.Channels;
  const botsClosed = folded.has("Bots");
  const channelsClosed = folded.has("Channels");
  const needs = filter === "Needs you" ? waiting : undefined;
  const groups = useMemo(() => {
    const rows = sidebarGroups(available, filter, needs ?? (() => 0), first?.id ?? null);
    // Keep management reachable when every other bot has been pinned or hidden.
    if (showBots && !rows.some(group => group.name === "Bots")) rows.push({ name: "Bots", bots: [] });
    return rows;
  }, [available, filter, needs, first?.id, showBots]);
  const listChannels = showChannels && !channelsClosed;
  const needChats = listChannels || state.settings.showRecentThreads;
  const chats = useMemo(() => {
    if (!needChats) return [];
    if (!state.remote?.unified) return rowViewer(state, {}).can("chats") ? state.chats : [];
    const allowed = new Set(state.remote.unifiedHosts?.filter(host => rowViewer(state, { hostId: host.id }).can("chats")).map(host => host.id));
    if (rowViewer(state, {}).can("chats")) allowed.add("local");
    return state.chats.filter(chat => allowed.has(chat.hostId ?? "local"));
  }, [needChats, state.chats, state.remote, state.team, state.inboxMembers]);
  const channels = useMemo(() => {
    if (!listChannels) return [];
    const projects = state.projects?.filter(project => rowViewer(state, project).can("projects")) ?? [];
    return sidebarChannels(channelList(projects, chats, state.bots), chats);
  }, [listChannels, state.projects, chats, state.bots, state.remote, state.team, state.inboxMembers]);
  const [revision, refresh] = useState(0);
  const threads = useMemo(() => {
    if (!state.settings.showRecentThreads) return;
    const bots = groups.flatMap(group => group.name === "Bots" && botsClosed ? [] : group.bots);
    return recentBotThreads(chats, bots, state.settings.showRoutineChats ? undefined : isQuietRoutineChat);
  }, [state.settings.showRecentThreads, state.settings.showRoutineChats, chats, groups, botsClosed, revision]);
  useEffect(() => {
    if (!threads) return;
    const delay = nextThreadExpiry(threads);
    if (delay === undefined) return;
    const timer = window.setTimeout(() => refresh(n => n + 1), delay);
    return () => window.clearTimeout(timer);
  }, [threads]);
  const host = state.remote?.unified && state.remote.settingsHost;
  const view = state.remote?.settingsView;
  const servers = !host || host === "local" ? state.mcpServers
    : view?.host.id === host && view.host.state === "online" ? view.mcpServers : undefined;
  const connected = apps ? servers?.filter(server => server.enabled && !server.needs?.length &&
    (server.auth?.type !== "oauth" || server.auth.signedIn && !server.auth.needsSignIn)).slice(0, 3) : undefined;

  useEffect(() => {
    if (inline) return;
    panel.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, [inline, returnFocus]);

  const dismiss = () => {
    if (inline) return close();
    if (closing.current) return;
    closing.current = true;
    const el = panel.current?.parentElement;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return close();
    el.setAttribute("data-closing", "");
    window.setTimeout(close, FACE_MOTION.panel * 0.6);
  };
  const leave = (run: () => void) => {
    if (!inline) close();
    setChoosing(false);
    run();
  };

  const canOrder = available.length > 1 && available.some(bot => rowViewer(state, bot).arrange);
  const order = () => leave(editOrder);
  const botOptions = (bot: Bot) => botMenuItems(state, bot, {
    ...actions,
    botPage: id => leave(() => actions.botPage(id)),
    newChatWith: id => leave(() => actions.newChatWith(id)),
  }, dialogs.ask, pin, canOrder ? order : undefined);
  const manageBots = (): MenuItem[] => {
    const hidden = state.bots.filter(bot => bot.hidden && rowViewer(state, bot).arrange);
    return [
      ...(canOrder ? [{ label: "Edit order", icon: ArrowUpDown, run: order }] : []),
      ...(hidden.length ? [{ label: "Hidden bots", icon: EyeOff, submenu: hidden.map(bot => ({
        label: "Show " + chatIdentity(bot), icon: Eye,
        run: () => void window.botkins.setBotFlags(bot.id, { hidden: false }).catch(actions.fail),
      })) }] : []),
      { label: "All bots", icon: LayoutGrid, run: () => leave(places.Bots!) },
    ];
  };

  const channelOptions = (channel: ChannelView, chat?: Chat): MenuItem[] => {
    const source = chat ?? state.projects?.find(project => project.id === channel.projectId);
    const view = source && rowViewer(state, source);
    const flags = chat && view?.online ? rowMenuItems(state, chat, actions, dialogs.ask) : [];
    return [
      ...flags.filter(item => item !== "separator" && ["Pin", "Unpin", "Mark as read", "Mark as unread"].includes(item.label)),
      { label: "Channel details", icon: Info, run: () => leave(() => openChannel(channel.id)) },
      ...(view?.online && view.owner && (chat?.topicChannel || view.supports("channel-work-v1"))
        ? [{ label: "Edit channel", icon: Pencil, run: () => leave(() => channelForm(channel)) }] : []),
      ...(!channel.projectId && chat?.topicChannel ? flags.filter(item => item !== "separator" && item.label === "Archive") : []),
    ];
  };

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      if (choosing) {
        setChoosing(false);
        filterButton.current?.focus();
      } else dismiss();
      return;
    }
    if (inline || event.key !== "Tab") return;
    const items = [...(panel.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const contents = (
    <div ref={panel} className="bot-sidebar" role={inline ? "complementary" : "dialog"} aria-modal={inline ? undefined : true} aria-label="Botkins" onKeyDown={key}>
      <header>
        {!inline && <button type="button" className="face-round" aria-label="Close menu" onClick={dismiss}><PanelLeft size={20} aria-hidden="true" /></button>}
        <button type="button" className="face-round" aria-label="Search" title={"Search (" + MOD + "K)"} onClick={() => leave(search)}><Search size={20} aria-hidden="true" /></button>
        {!!available.length && <button ref={filterButton} type="button" className="face-round" aria-label="Filter bots" title={"Filter bots · " + filter}
          data-filtered={filter !== "All bots" || undefined} aria-expanded={choosing} onClick={() => setChoosing(!choosing)}><ListFilter size={20} aria-hidden="true" /></button>}
        {create && <button type="button" className="face-round" aria-label="New bot" title="New bot" onClick={() => leave(create)}><Plus size={22} aria-hidden="true" /></button>}
      </header>
      <div className="bot-sidebar-body">
        {choosing && <div className="bot-sidebar-filters" role="group" aria-label="Filter bots">
          {filters.map(name => <button key={name} type="button" aria-pressed={name === filter}
            onClick={() => { setFilter(name); setChoosing(false); filterButton.current?.focus(); }}>{name}</button>)}
        </div>}
        {groups.map(({ name, bots }) => (
          <section key={name}>
            {name === "Bots" ? <SidebarHeading name={name} collapsed={botsClosed} toggle={() => toggle(name)}
              more={e => menu.show(e, name, manageBots())} /> : <h2>{name}</h2>}
            {!(name === "Bots" && botsClosed) && bots.map(bot => {
              const primary = bot.id === first?.id;
              const label = chatIdentity(bot);
              const count = waiting(bot.id);
              const rows = threads?.get(bot.id);
              const key = "bot:" + bot.id;
              const collapsed = folded.has(key);
              const active = selected?.botId === bot.id && !selected.topicChannel && !selected.projectChat
                && (collapsed || !rows?.some(chat => chat.id === selected.id));
              return <Fragment key={bot.id}>
                <SidebarRow kind="bot" name={label} active={active} open={() => leave(() => openBot(bot))}
                  more={e => menu.show(e, bot.name, botOptions(bot))}
                  threads={rows && { collapsed, toggle: () => toggle(key) }}>
                  <span className="bot-sidebar-face" aria-hidden="true"><BotAvatar bot={bot} size={32} />{primary && <Star size={14} fill="currentColor" />}</span>
                  <span className="bot-sidebar-label">{bot.name}<span>{label.slice(bot.name.trim().length)}</span></span>
                  {primary && <span className="visually-hidden">Primary bot</span>}
                  {!!count && <small className="face-num" aria-label={count + " waiting"}>{count}</small>}
                </SidebarRow>
                {rows && !collapsed && <div role="group" aria-label={"Recent threads for " + bot.name} className="bot-sidebar-threads">
                  {rows.map(chat => <SidebarRow kind="thread" key={chat.id} name={chat.title || "Thread"} active={selected?.id === chat.id}
                    open={() => leave(() => actions.open(chat.id))}
                    more={e => menu.show(e, chat.title || "Thread", rowMenuItems(state, chat, actions, dialogs.ask))}>
                    <span className="bot-sidebar-label">{chat.title || "Thread"}</span>
                    <ChatMarks chat={chat} />
                  </SidebarRow>)}
                </div>}
              </Fragment>;
            })}
            {!bots.length && name !== "Bots" && <p role="status">{name === "Pinned" ? "No pinned bots" : "Nothing waiting"}</p>}
          </section>
        ))}
        {showChannels && <section>
          <SidebarHeading name="Channels" collapsed={channelsClosed} toggle={() => toggle("Channels")}
            more={e => menu.show(e, "Channels", [
              { label: "All channels", icon: Hash, run: () => leave(places.Channels!) },
              ...(channelBots(state).length ? [{ label: "New channel", icon: Plus, run: () => leave(() => channelForm()) }] : []),
            ])} />
          {channels.map(({ channel, chat }) => {
            const page = () => leave(() => openChannel(channel.id));
            return <SidebarRow kind="channel" key={channel.id} name={channel.title} active={!!chat && selected?.id === chat.id}
              open={chat ? () => leave(() => actions.open(chat.id)) : page}
              more={e => menu.show(e, channel.title, channelOptions(channel, chat))}>
              <Hash size={21} aria-hidden="true" />
              <span className="bot-sidebar-label">{channel.title}</span>
              <ChatMarks chat={chat} />
            </SidebarRow>;
          })}
        </section>}
        <nav aria-label="Places">
          {ORDER.filter(p => places[p]).map(place => {
            const Icon = ICONS[place];
            return <button key={place} type="button" className="face-menu-row" onClick={() => leave(places[place]!)}>
              <Icon size={18} aria-hidden="true" /><span>{place}</span>
              {!!notes?.[place] && <small className="face-num" aria-label={notes[place] + " waiting"}>{notes[place]}</small>}
            </button>;
          })}
          {pair && <button type="button" className="bot-sidebar-pair" onClick={() => leave(pair)}><Smartphone size={18} aria-hidden="true" />Pair a phone</button>}
          {home && <button type="button" className="bot-sidebar-home" onClick={() => leave(home)}>Back to Home</button>}
        </nav>
      </div>
      <footer>
        <button type="button" className="bot-sidebar-person" onClick={() => leave(places.Settings!)} title="Settings">
          <PersonBadge person={pic} size={32} />
          <span className="bot-sidebar-label">{pic.name}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        {apps && <button type="button" className="bot-sidebar-apps" onClick={() => leave(apps)} aria-label="Connect apps" title="Connect apps">
          {connected?.map(app => <BrandIcon key={app.id} id={app.id} name={app.name} size={21} />)}
          <Plus size={18} aria-hidden="true" />
        </button>}
      </footer>
    </div>
  );
  return <>
    {inline ? contents : <div className="face-menu-layer">
      <div className="face-menu-scrim" onClick={dismiss} aria-hidden="true" />
      {contents}
    </div>}
    {menu.node}
    {dialogs.node}
  </>;
}
