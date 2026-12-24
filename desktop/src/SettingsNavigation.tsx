import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AudioLines, Bell, Blocks, BrainCircuit, Bug, ChartNoAxesColumn, ChevronLeft, ChevronRight, CircleCheck,
  Clock3, Cpu, FlaskConical, GitBranch, Globe, HardDrive, ImagePlus, Info, LayoutGrid, LockKeyhole, MessageCircle,
  Monitor, MonitorSmartphone, Droplet, MoonStar, Palette, PanelLeft, Puzzle, Radio, Route, Search, Server, Settings2,
  ShieldCheck, SlidersHorizontal, Smartphone, Sparkles, Store, UserCircle, Users, UsersRound, Waves, Webhook, X, type LucideIcon,
} from "lucide-react";
import { GROUPS, pageAbove, parentOf, searchPages, SECTION_TEXT, type SectionId } from "./settingsLayout";
import { controlFor } from "./settingsControls";
import { showControl } from "./SettingsRows";
import { settingsComputer } from "./SettingsComputer";
import { memberTeam } from "./teamAccess";
import type { State } from "./types";

const icons: Record<SectionId, LucideIcon> = {
  overview: LayoutGrid, history: Clock3, general: BrainCircuit, defaults: Settings2, account: Blocks, router: Route, usage: ChartNoAxesColumn,
  limits: ChartNoAxesColumn, decision: Route, pool: Blocks,
  appearance: Palette, dock: Droplet, sliders: Waves, chats: MessageCircle, personalities: Sparkles, voice: AudioLines, notifications: Bell, quiet: MoonStar,
  roster: UsersRound, team: Users, profile: UserCircle, zones: Globe, people: UsersRound, teamwork: UsersRound,
  tools: Puzzle, channels: Radio, github: GitBranch, skills: Sparkles, hooks: Webhook, marketplace: Store, mcp: Server,
  permissions: ShieldCheck, credentials: LockKeyhole, approvals: CircleCheck, access: ShieldCheck, device: MonitorSmartphone, this: MonitorSmartphone, computers: Monitor, phone: Smartphone,
  advanced: SlidersHorizontal, harness: Cpu, running: Monitor, storage: HardDrive, node: Cpu, images: ImagePlus,
  experimental: FlaskConical, feedback: Bug, about: Info,
};

export function SettingsLink({ page, open, value, detail, tile, plain }: {
  page: SectionId; open: (page: SectionId) => void; value?: ReactNode; detail?: string; tile?: string;
  /** No icon, for a row among settings that have none. */
  plain?: boolean;
}) {
  const Icon = icons[page];
  return <button type="button" className="set-row set-row-link" onClick={() => open(page)}>
    {!plain && <span className={tile ? "icon-tile " + tile : "set-line-icon"}><Icon size={18} aria-hidden="true" /></span>}
    <span className="set-label"><span>{SECTION_TEXT[page].label}</span>{detail && <small>{detail}</small>}</span>
    {value != null && <span className="set-value">{value}</span>}
    <ChevronRight className="set-chevron" size={16} aria-hidden="true" />
  </button>;
}

/** The page a result is under, and the setting on it that matched. */
function ResultDetail({ id, find }: { id: SectionId; find: string }) {
  const words = [parentOf(id) !== id && SECTION_TEXT[parentOf(id)].label, controlFor(id, find)].filter((word) => word && word !== SECTION_TEXT[id].label);
  return words.length ? <small>{words.join(" · ")}</small> : null;
}

export function SettingsNavigation({ state, section, allowed, open, close, fail, children }: {
  state: State; section: SectionId; allowed: SectionId[]; open: (id: SectionId) => void; close?: () => void;
  fail: (error: unknown) => void; children: ReactNode;
}) {
  const [find, setFind] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [cursor, setCursor] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const entry = parentOf(section);
  // The page this one is listed on, or the nearest one above it that this person can open.
  let above = pageAbove(section);
  while (above && !allowed.includes(above)) above = pageAbove(above);
  const searching = !!find.trim();
  const groups = searching ? [{ title: "Results", ids: searchPages(find, allowed) }] : GROUPS;
  const shown = groups.flatMap((group) => group.ids).filter((id) => allowed.includes(id));
  const selected = searching ? shown[cursor] ?? shown[0] : entry;
  const clear = () => { setFind(""); setCursor(0); };
  const focusSearch = () => {
    setDrawer(!!toggle.current?.getClientRects().length);
    requestAnimationFrame(() => { search.current?.focus(); search.current?.select(); });
  };
  const go = (id: SectionId) => {
    // A search that named a setting goes to that setting, also when it is folded away under More.
    const control = searching ? controlFor(id, find) : undefined;
    clear();
    setDrawer(false);
    open(id);
    if (searching || drawer) requestAnimationFrame(() => pane.current?.focus({ preventScroll: true }));
    if (control) showControl(() => pane.current, control);
  };
  useEffect(() => {
    const small = matchMedia("(max-width: 740px)");
    const resize = () => { if (!small.matches) setDrawer(false); };
    small.addEventListener("change", resize);
    return () => small.removeEventListener("change", resize);
  }, []);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const tab = menu.current?.querySelector<HTMLElement>("[aria-selected=true]");
      if (tab?.getClientRects().length) tab.focus();
      else pane.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        focusSearch();
      }
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, []);
  function move(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || !shown.length) return;
    if (event.key === "Enter" && searching && selected && event.target === search.current) {
      event.preventDefault();
      go(selected);
      return;
    }
    const input = event.target === search.current;
    const at = input ? shown.indexOf(selected) : shown.findIndex((id) => "set-tab-" + id === (event.target as HTMLElement).id);
    const next = event.key === "ArrowDown" ? (at + 1) % shown.length : event.key === "ArrowUp" ? (at - 1 + shown.length) % shown.length
      : !input && event.key === "Home" ? 0 : !input && event.key === "End" ? shown.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    if (searching) setCursor(next);
    else if (!drawer) open(shown[next]);
    const button = menu.current?.querySelectorAll<HTMLElement>("[role=tab]")[next];
    if (input && searching) button?.scrollIntoView({ block: "nearest" });
    else button?.focus();
  }
  const { remote } = state;
  const member = memberTeam(state)?.me;
  const person = member?.name || state.profile?.profile?.name || "Profile";
  const role = member?.role.name ?? (remote?.using?.member ? "Member" : "Owner");
  const requests = state.team && "requests" in state.team ? state.team.requests.length : 0;
  const updates = !remote?.using ? state.providers?.cliUpdates?.filter((u) => u.updateAvailable).length : 0;
  const local = ["profile", "feedback", "about", "computers"].includes(section);
  const computer = (!local && remote?.using?.name) || remote?.localName || "This computer";
  const hostId = remote?.settingsHost ?? "local";
  const link = local ? undefined : settingsComputer(state);
  return <div className={"settings-page settings-study" + (drawer ? " show-menu" : "")} onKeyDown={(event) => {
    if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (find) { clear(); search.current?.focus(); }
    else if (drawer) { setDrawer(false); toggle.current?.focus(); }
    else return;
    event.preventDefault();
    event.stopPropagation();
  }}>
    <nav className="set-sidebar" aria-label="Settings sections">
      <div className="set-nav-head">
        {close && <button type="button" className="icon-btn set-return" aria-label="Close dialog" title="Back (Esc)" onClick={close}><ChevronLeft size={19} aria-hidden="true" /></button>}
        <h2 className="set-title">Settings</h2>
        <button type="button" className="icon-btn" aria-label="Recent changes" title="Recent changes" onClick={() => go("history")}><Clock3 size={18} /></button>
        <button type="button" className="icon-btn set-narrow" aria-label="Close menu" onClick={() => { setDrawer(false); toggle.current?.focus(); }}><X size={18} /></button>
      </div>
      <label className="set-search">
        <Search size={16} aria-hidden="true" />
        <input ref={search} type="search" aria-label="Search settings" placeholder="Search settings" value={find} autoComplete="off" spellCheck={false}
          aria-controls="set-results" aria-activedescendant={searching && selected ? "set-tab-" + selected : undefined}
          onChange={(event) => { setFind(event.target.value); setCursor(0); }} onKeyDown={move} />
        {!find && <kbd>{/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>}
      </label>
      <div className="set-nav-list">
        <div id="set-results" role="tablist" aria-orientation="vertical" aria-label="Settings" ref={menu} onKeyDown={move}>
          {groups.map(({ title, ids }) => {
            const visible = ids.filter((id) => allowed.includes(id));
            return visible.length ? <Fragment key={title ?? "home"}>
              {title && <span className="set-group-label" role="presentation">{title}</span>}
              {visible.map((id) => {
                const Icon = icons[id];
                const count = id === "roster" ? requests : id === "account" ? updates : 0;
                return <button key={id} type="button" role="tab" id={"set-tab-" + id} aria-controls="set-pane" aria-selected={selected === id}
                  tabIndex={selected === id ? 0 : -1} onClick={() => go(id)}>
                  <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
                  <span className="set-tab-label">{SECTION_TEXT[id].label}{searching && <ResultDetail id={id} find={find} />}</span>
                  {!!count && <span className="count-badge set-tab-badge" aria-hidden="true">{count}</span>}
                </button>;
              })}
            </Fragment> : null;
          })}
        </div>
        {!shown.length && <div className="set-none" role="status">No settings found.<br /><button type="button" className="set-link" onClick={() => { clear(); search.current?.focus(); }}>Clear search</button></div>}
      </div>
      <button type="button" className="set-person" aria-label="Profile" onClick={() => go("profile")}>
        <span className="set-initials" aria-hidden="true">{person.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase()}</span>
        <span>{person}<small>{role}</small></span><ChevronRight className="set-chevron" size={16} aria-hidden="true" />
      </button>
    </nav>
    <div ref={pane} className="set-pane" id="set-pane" tabIndex={-1} role="tabpanel" aria-label={SECTION_TEXT[section].label}>
      <div className="set-topline">
        <button ref={toggle} type="button" className="icon-btn set-narrow" aria-label="Settings menu" onClick={() => {
          setDrawer(true);
          requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>("[aria-selected=true]")?.focus());
        }}><PanelLeft size={18} /></button>
        {close && <button type="button" className="icon-btn set-narrow" aria-label="Close dialog" title="Back (Esc)" onClick={close}><X size={18} /></button>}
        {above && <button type="button" className="set-parent" aria-label={"Back to " + SECTION_TEXT[above].label} onClick={() => go(above)}><ChevronLeft size={16} aria-hidden="true" />{SECTION_TEXT[above].label}</button>}
        {remote?.unified && !local && (remote.unifiedHosts?.length ?? 0) > 1 ? (
          <select id="settings-target-host" className="set-host-choice" aria-label="Applying to computer" value={hostId}
            onChange={(e) => void window.botkins.setSettingsHost(e.target.value).catch(fail)}>
            {remote.unifiedHosts?.filter((h) => h.local || h.state === "online" || h.id === hostId).map((h) => (
              <option key={h.id} value={h.id} disabled={!h.local && h.state !== "online"}>{h.name}{h.local ? " (this computer)" : ""}</option>
            ))}
          </select>
        ) : (remote?.using || !!remote?.hosts.length || (link && link.state !== "online")) && <button type="button" className="set-device" data-link={link?.state ?? "online"} onClick={() => go(section === "this" ? "computers" : "this")} title={computer + (link ? ". " + link.words : "")}>{computer}{link && link.state !== "online" && <small> {link.words}</small>}</button>}
      </div>
      <div className="set-scroll" key={section}>
        <div className={"set-page" + (section === "marketplace" || section === "usage" ? " wide" : "")}>
          {children}
        </div>
      </div>
    </div>
  </div>;
}
