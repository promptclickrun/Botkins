// Face › Bots (spec pages 6 and 26): find, create, pin, hide and order the team. A row opens the bot's
// Main chat, Manage its profile. The order changes only in Edit order, by drag or by button, and is the
// person's own: no event moves a bot. Rules: shared/botSpace.ts.

import { ArrowDown, ArrowUp, Ellipsis, Eye, FolderPlus, GripVertical, Pin, Search, UserPlus } from "lucide-react";
import { useLayoutEffect, useState, type DragEvent, type MouseEvent } from "react";
import { BotAvatar } from "../Avatar";
import { rosterOrder } from "../botRowOrder";
import { hostPrimary, primaryFirst } from "./home";
import { botMenuItems, rowBots, sectionMenuItems, useAsk, useBotPin, useMenu, type PageActions } from "../Pages";
import { placeBeside, rosterGroups, searchBots, stepInGroup } from "../shared/botSpace";
import { memberTeam, rowViewer, teamCan } from "../teamAccess";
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

export default function BotsPage({ state, actions, editing, setEditing, entry, open, manage, home, focusBot, focusKey }: {
  state: State;
  actions: PageActions;
  editing: boolean;
  setEditing: (editing: boolean) => void;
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
  const [showHidden, setShowHidden] = useState(false);
  const [said, setSaid] = useState("");
  // The sidebar can also enter Edit order while the list is already open.
  useLayoutEffect(() => { if (editing) { setQuery(""); setSaid(""); } }, [editing]);
  const [over, setOver] = useState("");
  const menu = useMenu();
  const dialogs = useAsk();
  const primary = hostPrimary(state);
  const groups = rosterGroups(primaryFirst(state, rowBots(state)), state.sections);
  const ordered = groups.flatMap((g) => g.bots);
  // Primary and the rest need no headings. With pins or sections, each group has its name.
  const named = groups.some((g) => g.id !== "primary" && g.id !== "rest");
  const ids = ordered.map((b) => b.id);
  const pin = useBotPin(state, ordered);
  const hidden = state.bots.filter(b => b.hidden && rowViewer(state, b).can("agents"));
  const canManage = !memberTeam(state) && teamCan(state, "agents", "manage");
  const canEdit = state.bots.length > 1 && state.bots.some(bot => rowViewer(state, bot).arrange);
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

  const arrange = (bot: Bot) => botMenuItems(state, bot, actions, dialogs.ask, pin)
    .filter((item) => item !== "separator" && ARRANGE.includes(item.label));
  const line = (bot: Bot) => {
    const { colors, status, pose } = entry(bot);
    const up = editing ? stepInGroup(ids, groups, bot.id, -1) : null;
    const down = editing ? stepInGroup(ids, groups, bot.id, 1) : null;
    const isPrimary = bot.id === primary?.id;
    const editable = rowViewer(state, bot).arrange;
    const more = editing ? arrange(bot) : [];
    // Free and Asleep are the usual, so they go unsaid.
    const loud = status.tone !== "free" && status.tone !== "asleep";
    const context = (e: MouseEvent<HTMLElement>) => menu.show(e, bot.name, botMenuItems(state, bot, actions, dialogs.ask, pin));
    return (
      <li key={bot.id} className="bots-row" data-bot={bot.id} data-hidden={bot.hidden ? "" : undefined} style={faceVars(colors)} onContextMenu={context} {...(editing && editable ? drag(bot) : {})}>
        {editing && editable && !isPrimary && !bot.hidden && <GripVertical size={18} className="bots-grip" aria-hidden="true" />}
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
            {editable && !isPrimary && !bot.hidden && <>
              <button type="button" className="face-round" aria-label={`Move ${bot.name} up`} title="Move up" disabled={!up} onClick={() => reorder(up, bot.name)}><ArrowUp size={17} aria-hidden="true" /></button>
              <button type="button" className="face-round" aria-label={`Move ${bot.name} down`} title="Move down" disabled={!down} onClick={() => reorder(down, bot.name)}><ArrowDown size={17} aria-hidden="true" /></button>
              {more.length > 0 && <button type="button" className="face-round" aria-label={`More for ${bot.name}`} title="More" aria-haspopup="menu" onClick={(e) => menu.show(e, bot.name, more)}><Ellipsis size={17} aria-hidden="true" /></button>}
            </>}
            {editable && bot.hidden && <button type="button" className="face-round" aria-label={`Show ${bot.name}`} title="Show" onClick={() => act(window.botkins.setBotFlags(bot.id, { hidden: false }))}><Eye size={17} aria-hidden="true" /></button>}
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
      {(editing || canEdit) && <FaceAction aria-pressed={editing} onClick={() => setEditing(!editing)}>{editing ? "Done" : "Edit order"}</FaceAction>}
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
