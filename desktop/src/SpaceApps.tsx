import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, AudioLines, ChartColumn, Clock, Ellipsis, LayoutGrid, ListChecks, Moon, Pin, PinOff, Plus, Share, Sprout, TrendingUp, Users } from "lucide-react";
import { useAsk, useMenu, type MenuItem } from "./Pages";
import { appCover, galleryApps, type SpaceApp } from "./shared/spaceApps";
import type { SpaceSummary } from "./spaces";
import { memberTeam, teamCan } from "./teamAccess";
import type { State } from "./types";
import SharePopover from "./SpaceShare";

const icons = { chart: TrendingUp, bars: ChartColumn, moon: Moon, plant: Sprout, sound: AudioLines, clock: Clock, list: ListChecks, app: LayoutGrid };
const subscribe = (fn: () => void) => {
  window.addEventListener("space-pins", fn);
  window.addEventListener("storage", fn);
  return () => { window.removeEventListener("space-pins", fn); window.removeEventListener("storage", fn); };
};
type Fail = (error: unknown) => void;
type Open = (spaceId: string, panel?: string) => void;

/** As on the phone, pin IDs belong to this device. Resolve names and visibility from the live grants. */
export function useAppPins(state: State, fail: Fail) {
  const dialogs = useAsk();
  const host = state.remote?.unified ? "unified" : state.remote?.using?.id ?? "local";
  const key = `botkins.space-pins:${host}:${memberTeam(state)?.me.memberId ?? "owner"}`;
  const value = useSyncExternalStore(subscribe, () => localStorage.getItem(key) ?? "");
  const ids = value ? value.split("\n") : [];
  const entries = galleryApps(state.spaces ?? []);
  const visible = new Map(entries.filter(({ app }) => !app.hidden).map(entry => [entry.app.id, entry]));
  const pins = ids.flatMap(id => visible.get(id) ?? []);
  function save(next: string[]) {
    try {
      localStorage.setItem(key, next.join("\n"));
      window.dispatchEvent(new Event("space-pins"));
    } catch (error) { fail(error); }
  }
  function move(id: string, by: number) {
    const other = pins[pins.findIndex(p => p.app.id === id) + by]?.app.id;
    if (other) save(ids.map(k => k === id ? other : k === other ? id : k));
  }
  async function toggle(app: SpaceApp) {
    if (!ids.includes(app.id)) return save([...ids, app.id]);
    if (await dialogs.ask({ title: `Unpin ${app.title} from Home?`, body: "The app stays in Spaces.", confirm: "Unpin", danger: true })) save(ids.filter(k => k !== app.id));
  }
  return { entries, pins, ids, move, toggle, dialogs };
}

export function AppShortcuts({ state, open, fail, collapsed = false }: { state: State; open: Open; fail: Fail; collapsed?: boolean }) {
  const { pins, move, toggle, dialogs } = useAppPins(state, fail);
  const menu = useMenu();
  if (!pins.length) return dialogs.node;
  return <nav className="app-shortcuts" aria-label="Pinned Spaces">
    {!collapsed && <div className="sidebarlabel">More</div>}
    {pins.map(({ app, space }, i) => {
      const Icon = icons[appCover(app).icon];
      const actions: MenuItem[] = [
        ...(i > 0 ? [{ label: "Move up", icon: ArrowUp, run: () => move(app.id, -1) }] : []),
        ...(i + 1 < pins.length ? [{ label: "Move down", icon: ArrowDown, run: () => move(app.id, 1) }] : []),
        { label: "Unpin from Home", icon: PinOff, run: () => void toggle(app) },
      ];
      return <div key={app.id} className="app-shortcut" onContextMenu={e => menu.show(e, app.title, actions)}>
        <button data-close title={app.title} aria-label={app.title} onClick={() => open(space.id, app.id)}><Icon size={19} />{!collapsed && <span>{app.title}</span>}</button>
        {!collapsed && <button aria-label={`Move or unpin ${app.title}`} onClick={e => menu.show(e, app.title, actions)}><Ellipsis size={16} /></button>}
      </div>;
    })}
    {menu.node}{dialogs.node}
  </nav>;
}

export function useAppShare(state: State, fail: Fail) {
  const dialogs = useAsk();
  const [target, setTarget] = useState("");
  const sharing = state.spaces?.find(s => s.standalone && s.apps?.some(a => a.id === target) && s.can === "own");
  const alive = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function share(space: SpaceSummary, app: SpaceApp) {
    if (!space.standalone) {
      if (!await dialogs.ask({ title: "Share this app separately?", body: "It keeps its Team access and leaves the old page and any link to that page. Other apps stay where they are.", confirm: "Continue" }) || !alive.current) return;
      try {
        const result = await window.botkins["spaces.movePanel"](app.id, { spaceId: space.id, before: null, standalone: true });
        if (!result?.id) throw new Error("Update the app on your computer to share this Space.");
      } catch (error) { fail(error); return; }
    }
    if (alive.current) setTarget(app.id);
  }
  const node = <>{dialogs.node}{sharing && <div className="app-share-anchor"><SharePopover key={sharing.id} state={state} space={sharing} name={sharing.name} close={() => setTarget("")} /></div>}</>;
  return { share, node };
}

export function Gallery({ state, open, fail, create }: { state: State; open: Open; fail: Fail; create?: () => void }) {
  const menu = useMenu();
  const { ids, entries, toggle, dialogs } = useAppPins(state, fail);
  const share = useAppShare(state, fail);
  return <div className="page wide all-spaces">
    <div className="page-head"><h1 className="page-title">Spaces</h1>
      {create && teamCan(state, "today", "create") && <button className="btn soft" aria-label="New space" onClick={create}><Plus size={18} />New space</button>}
    </div>
    {!entries.length && <p className="page-sub">No spaces yet</p>}
    {[false, true].map(hidden => {
      const group = entries.filter(({ app }) => !!app.hidden === hidden);
      return group.length ? <section key={String(hidden)} aria-label={hidden ? "Hidden" : "Apps"}>
        {hidden && <h2 className="group-label">Hidden</h2>}
        <div className="app-gallery">{group.map(({ app, space }) => {
          const cover = appCover(app);
          const Icon = icons[cover.icon];
          const pinned = ids.includes(app.id);
          const actions: MenuItem[] = [
            { label: pinned ? "Unpin from Home" : "Pin to Home", icon: pinned ? PinOff : Pin, run: () => void toggle(app) },
            ...(space.can === "own" ? [{ label: "Share and invite", icon: Share, run: () => void share.share(space, app) }] : []),
          ];
          return <article key={app.id} onContextMenu={e => menu.show(e, app.title, actions)}>
            <button className="app-card" aria-label={`Open ${app.title}`} onClick={() => open(space.id, app.id)}>
              <span className="app-cover" style={{ color: cover.ink, background: cover.background }}><Icon size={88} strokeWidth={1.4} />{pinned && <Pin size={18} />}</span>
              <span className="app-name">{app.title}{(space.access !== "private" || space.external) && <Users size={16} />}{app.changed && <i aria-label="Changed" />}</span>
            </button>
            <button className="app-options" aria-label={`Options for ${app.title}`} onClick={e => menu.show(e, app.title, actions)}><Ellipsis size={19} /></button>
          </article>;
        })}</div>
      </section> : null;
    })}
    <div className="chip-row">{state.spaces?.filter(s => !s.apps || (s.builtin && s.builtin !== "today" && (s.mine || s.count > 0))).map(s => <button key={s.id} className="chip" onClick={() => open(s.id)}>{s.name}</button>)}</div>
    {menu.node}{dialogs.node}{share.node}
  </div>;
}
