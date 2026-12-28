// The same controls live beside a wide chat and in a dismissible drawer everywhere else.
import { ChevronRight, Hash, LayoutGrid, ListFilter, PanelLeft, Plus, Search, SlidersHorizontal, Smartphone, Star, Store, Workflow, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BotAvatar } from "../Avatar";
import { BrandIcon } from "../BrandIcon";
import { PersonBadge } from "../PersonBadge";
import { viewerBadge } from "../peopleView";
import type { Bot, State } from "../types";
import { MOD } from "../places";
import { hostPrimary, sidebarCanOpen } from "./home";
import { FACE_MOTION } from "../shared/face";
import { sidebarGroups, type BotFilter } from "../shared/botSidebar";
import { chatIdentity } from "../shared/chatIdentity";
import "./sidebar.css";

export type FacePlace = "Bots" | "Channels" | "Flows" | "Marketplace" | "Settings";
const ICONS: Record<FacePlace, LucideIcon> = { Bots: LayoutGrid, Channels: Hash, Flows: Workflow, Marketplace: Store, Settings: SlidersHorizontal };
const ORDER: FacePlace[] = ["Bots", "Channels", "Flows", "Marketplace", "Settings"];
const filters: BotFilter[] = ["All bots", "Pinned", "Needs you"];

export default function FaceMenu({ state, roster, selected, waiting, openBot, create, apps, inline, places, notes, search, home, pair, close, returnFocus }: {
  state: State;
  roster: readonly Bot[];
  selected?: string;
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
  const groups = sidebarGroups(available, filter, waiting, first?.id ?? null);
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
            <h2>{name}</h2>
            {bots.map(bot => {
              const primary = bot.id === first?.id;
              const label = chatIdentity(bot);
              const count = waiting(bot.id);
              return <button key={bot.id} className="bot-sidebar-bot" type="button" aria-current={bot.id === selected ? "page" : undefined}
                title={label} onClick={() => leave(() => openBot(bot))}>
                <span className="bot-sidebar-face" aria-hidden="true"><BotAvatar bot={bot} size={34} />{primary && <Star size={14} fill="currentColor" />}</span>
                <span className="bot-sidebar-label">{label}</span>
                {primary && <span className="visually-hidden">Primary bot</span>}
                {!!count && <small className="face-num" aria-label={count + " waiting"}>{count}</small>}
              </button>;
            })}
            {!bots.length && <p role="status">{name === "Pinned" ? "No pinned bots" : "Nothing waiting"}</p>}
          </section>
        ))}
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
  return inline ? contents : (
    <div className="face-menu-layer">
      <div className="face-menu-scrim" onClick={dismiss} aria-hidden="true" />
      {contents}
    </div>
  );
}
