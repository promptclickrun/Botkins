// Face › Bots (spec pages 6 and 26): find, create, pin, hide and order the team. A row opens the bot's
// Main chat, Manage its profile. The order changes only in Edit order, by drag or by button, and is the
// person's own: no event moves a bot. Rules: shared/botSpace.ts.

import { ArrowDown, ArrowUp, Ellipsis, Eye, FolderPlus, GripVertical, Pin, Search, UserPlus } from "lucide-react";
import { useLayoutEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { BotAvatar } from "../Avatar";
import { rosterOrder } from "../botRowOrder";
import { botMenuItems, rowBots, sectionMenuItems, useAsk, useMenu, type PageActions } from "../Pages";
import { placeBeside, rosterGroups, searchBots, stepInGroup } from "../shared/botSpace";
import { memberTeam, teamCan } from "../teamAccess";
import type { Bot, State } from "../types";
import { faceVars } from "./FaceChat";
import type { FaceEntry } from "./FaceHome";
import FacePage, { FaceAction } from "./FacePage";
import "./bots.css";

/** With fewer bots than this they are all in view, so there is nothing to search for. */
const SEARCH_FROM = 6;
/** What Edit order's ⋯ holds, out of the bot's whole menu. */
const ARRANGE = ["Pin", "Unpin", "Move to section", "Make primary", "Hide"];
const DRAG = "application/x-botkins-roster";

export default function BotsPage({ state, actions, entry, open, manage, home, focusBot, focusKey }: {
  state: State;
  actions: PageActions;
  /** A bot's color, state and face, as on Home. */
  entry: (bot: Bot) => FaceEntry;
  /** Opens the bot's Main chat. */
  open: (bot: Bot) => void;
  /** Opens the bot's profile. */
  manage: (bot: Bot, trigger: HTMLElement) => void;
  /** The person chose this list as Home (Settings › Appearance), so nothing is behind it. */
  home?: boolean;
  /** As on the faces (FaceHome): the bot whose chat was just left, and a number that changes to focus it again. */
  focusBot?: string;
  focusKey?: number;
}) {
  useLayoutEffect(() => {
    if (!focusBot) return;
    const row = document.querySelector<HTMLElement>(`.bots-row[data-bot="${CSS.escape(focusBot)}"] .bots-open`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [focusBot, focusKey]);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [said, setSaid] = useState("");
  const [over, setOver] = useState("");
  const menu = useMenu();
  const dialogs = useAsk();
  const primary = state.bots[0];
  // Home's order. The primary leads here even where a shared order from several computers puts another first.
  const row = rowBots(state);
  const groups = rosterGroups(primary && !primary.hidden ? [primary, ...row.filter((b) => b.id !== primary.id)] : row, state.sections);
  const ordered = groups.flatMap((g) => g.bots);
  // Primary and the rest need no headings. With pins or sections, each group has its name.
  const named = groups.some((g) => g.id !== "primary" && g.id !== "rest");
  const ids = ordered.map((b) => b.id);
  const latest = useRef({ state, ordered });
  latest.current = { state, ordered };
  const hidden = state.bots.filter((b) => b.hidden);
  const canManage = teamCan(state, "agents", "manage");
  const found = query.trim() ? searchBots([...ordered, ...hidden], query) : null;
  const act = (work: Promise<unknown>) => void work.catch(actions.fail);

  const reorder = (next: string[] | null, name: string) => {
    if (!next) return;
    const order = rosterOrder(state, next);
    setSaid(`${name} moved.`);
    act((async () => {
      await window.botkins.setPreferences({ carouselOrder: order.carouselOrder });
      if (order.bots) await window.botkins.reorderBots(order.bots);
    })());
  };
  /** Pinned bots lead, here and on Home, also once the person has an order of their own. */
  const pin = async (bot: Bot) => {
    await window.botkins.setBotFlags(bot.id, { pinned: !bot.pinned });
    // As it is now: an order saved a moment ago may have come meanwhile.
    const { state, ordered } = latest.current;
    if (!state.settings.carouselOrder?.length) return;
    const next = rosterGroups(ordered.map((b) => (b.id === bot.id ? { ...b, pinned: !bot.pinned } : b)), state.sections).flatMap((g) => g.bots.map((b) => b.id));
    await window.botkins.setPreferences({ carouselOrder: rosterOrder(state, next).carouselOrder });
  };
  const sameGroup = (a: string, b: string) => groups.some((g) => g.id !== "primary" && g.bots.some((x) => x.id === a) && g.bots.some((x) => x.id === b));
  const drag = (bot: Bot) => bot.id === primary?.id || bot.hidden ? {} : {
    draggable: true,
    "data-over": over === bot.id || undefined,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.dataTransfer.setData(DRAG, bot.id);
      e.dataTransfer.effectAllowed = "move";
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!e.dataTransfer.types.includes(DRAG)) return;
      e.preventDefault();
      setOver(bot.id);
    },
    onDragEnd: () => setOver(""),
    onDrop: (e: DragEvent<HTMLElement>) => {
      const id = e.dataTransfer.getData(DRAG);
      if (!id) return;
      e.preventDefault();
      setOver("");
      const box = e.currentTarget.getBoundingClientRect();
      if (sameGroup(id, bot.id)) reorder(placeBeside(ids, id, bot.id, e.clientY > box.top + box.height / 2), ordered.find((b) => b.id === id)?.name ?? "Bot");
    },
  };

  const arrange = (bot: Bot) => botMenuItems(state, bot, actions, dialogs.ask)
    .filter((item) => item !== "separator" && ARRANGE.includes(item.label))
    .map((item) => (item !== "separator" && item.label.endsWith("in") ? { ...item, run: () => act(pin(bot)) } : item));
  const line = (bot: Bot) => {
    const { colors, status, pose } = entry(bot);
    const up = editing ? stepInGroup(ids, groups, bot.id, -1) : null;
    const down = editing ? stepInGroup(ids, groups, bot.id, 1) : null;
    const isPrimary = bot.id === primary?.id;
    const more = editing ? arrange(bot) : [];
    // Free and Asleep are the usual, so they go unsaid.
    const loud = status.tone !== "free" && status.tone !== "asleep";
    const context = (e: MouseEvent<HTMLElement>) => menu.show(e, bot.name, botMenuItems(state, bot, actions, dialogs.ask));
    return (
      <li key={bot.id} className="bots-row" data-bot={bot.id} data-hidden={bot.hidden ? "" : undefined} style={faceVars(colors)} onContextMenu={context} {...(editing ? drag(bot) : {})}>
        {editing && !isPrimary && !bot.hidden && <GripVertical size={18} className="bots-grip" aria-hidden="true" />}
        <button type="button" className="bots-open" aria-label={`${bot.name}, ${status.label}`} disabled={editing} onClick={() => open(bot)}>
          <span className="bots-art" aria-hidden="true"><BotAvatar bot={bot} state={pose} size={52} /></span>
          <span className="bots-who">
            <strong>{bot.name}{bot.pinned && !isPrimary && <Pin size={13} aria-label="Pinned" />}</strong>
            <small>
              {loud && <i className={"bots-dot tone-" + status.tone} aria-hidden="true" />}
              {[loud ? status.label : "", isPrimary && !named ? "Primary" : "", bot.role, state.remote?.unified ? bot.hostName : ""].filter(Boolean).join(" · ")}
            </small>
          </span>
        </button>
        {editing ? (
          <span className="bots-tools">
            {!isPrimary && !bot.hidden && <>
              <button type="button" className="face-round" aria-label={`Move ${bot.name} up`} title="Move up" disabled={!up} onClick={() => reorder(up, bot.name)}><ArrowUp size={17} aria-hidden="true" /></button>
              <button type="button" className="face-round" aria-label={`Move ${bot.name} down`} title="Move down" disabled={!down} onClick={() => reorder(down, bot.name)}><ArrowDown size={17} aria-hidden="true" /></button>
              {more.length > 0 && <button type="button" className="face-round" aria-label={`More for ${bot.name}`} title="More" aria-haspopup="menu" onClick={(e) => menu.show(e, bot.name, more)}><Ellipsis size={17} aria-hidden="true" /></button>}
            </>}
            {bot.hidden && <button type="button" className="face-round" aria-label={`Show ${bot.name}`} title="Show" onClick={() => act(window.botkins.setBotFlags(bot.id, { hidden: false }))}><Eye size={17} aria-hidden="true" /></button>}
          </span>
        ) : (
          <button type="button" className="face-pill bots-manage" aria-label={"Manage " + bot.name} onClick={(e) => manage(bot, e.currentTarget)}>Manage</button>
        )}
      </li>
    );
  };

  const newSection = async () => {
    const name = await dialogs.ask({ title: "New section", body: "Then move bots in from their ⋯ menu.", confirm: "Create section", field: { label: "Section name", value: "", max: 40 } });
    if (name) await window.botkins.addSection(name);
  };
  const create = teamCan(state, "agents", "create");
  return (
    <FacePage title="Bots" back={home ? false : undefined} actions={<>
      {state.bots.length > 1 && <FaceAction aria-pressed={editing} onClick={() => { setEditing(!editing); setQuery(""); setSaid(""); }}>{editing ? "Done" : "Edit order"}</FaceAction>}
      {create && !editing && <FaceAction primary onClick={actions.addBot}><UserPlus size={17} aria-hidden="true" />New bot</FaceAction>}
    </>}>
      {!state.bots.length ? (
        <div className="bots-none">
          <strong>{memberTeam(state) ? "No bots are shared with you" : "No bots yet"}</strong>
          <p>{create ? "Create one to get started." : "Ask the owner of this computer to share one."}</p>
        </div>
      ) : (
        <>
          {!editing && (state.bots.length >= SEARCH_FROM || query) && (
            <label className="bots-search">
              <Search size={18} aria-hidden="true" />
              <input type="search" aria-label="Search bots" placeholder="Search bots" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
          )}
          {found ? (
            found.length ? <ul className="bots-list" aria-label="Matching bots">{found.map(line)}</ul> : <p className="bots-quiet" role="status">No bots match “{query.trim()}”.</p>
          ) : (
            <>
              {groups.map((group) => {
                const section = state.sections?.find((s) => s.id === group.id);
                return (
                  <section key={group.id} className="bots-group" data-plain={!named || undefined} aria-label={group.title}>
                    {named && (
                      <h2>{group.title}
                        {editing && section && canManage && <button type="button" className="face-round" aria-label={"Options for section " + section.name} aria-haspopup="menu" onClick={(e) => menu.show(e, section.name, sectionMenuItems(state.sections, section, actions, dialogs.ask))}><Ellipsis size={17} aria-hidden="true" /></button>}
                      </h2>
                    )}
                    <ul className="bots-list">{group.bots.map(line)}</ul>
                  </section>
                );
              })}
              {editing && canManage && <FaceAction className="bots-section-new" onClick={() => act(newSection())}><FolderPlus size={17} aria-hidden="true" />New section</FaceAction>}
              {hidden.length > 0 && (
                <section className="bots-group" aria-label="Hidden">
                  <button type="button" className="bots-reveal" aria-expanded={showHidden || editing} disabled={editing} onClick={() => setShowHidden(!showHidden)}>Hidden · {hidden.length}</button>
                  {(showHidden || editing) && <ul className="bots-list">{hidden.map(line)}</ul>}
                </section>
              )}
            </>
          )}
        </>
      )}
      <p className="visually-hidden" role="status">{said}</p>
      {menu.node}
      {dialogs.node}
    </FacePage>
  );
}
