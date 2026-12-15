import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Activity, ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, Folder, Layers, List, Minus, Plus, Search, SquareCheck, Waypoints } from "lucide-react";
import { BotAvatar } from "../Avatar";
import { useMenu } from "../Pages";
import { useInboxDay } from "../useInboxDay";
import type { State } from "../types";
import { Wordmark } from "./Navigation";
import type { Assignment } from "./Assignment";
import { workspaceModel, type Contribution } from "./workspaceModel";

type Point = { x: number; y: number };
type Branch = { id: string; color: string; item: Contribution; action: () => void };
type Drag = { start: Point; offset: Point; id: string; moved: boolean };
const origin = { x: 0, y: 0 };
const lane = 172;

function Connections({ branches, positions }: { branches: Branch[]; positions: Record<string, Point> }) {
  const left = positions.brief, right = positions.issue;
  function wire(a: Point, b: Point, color: string, delay: number) {
    const bend = Math.max(36, (b.x - a.x) * 0.54);
    const d = "M" + a.x + " " + a.y + " C" + (a.x + bend) + " " + a.y + " " + (b.x - bend) + " " + b.y + " " + b.x + " " + b.y;
    return <g style={{ color }}>
      <path d={d} stroke="currentColor" strokeWidth="6" opacity=".27" filter="url(#canvas-light)" />
      <path d={d} stroke="currentColor" strokeWidth="2.5" />
      <circle r="4" className="flow" style={{ offsetPath: 'path("' + d + '")', animationDelay: delay + "s" }} />
      {[a, b].map((p,i) => <circle key={i} cx={p.x} cy={p.y} r="5" stroke="currentColor" strokeWidth="2.5" fill="#333344" />)}
    </g>;
  }
  return <svg className="links" aria-hidden="true" fill="none">
    <defs><filter id="canvas-light" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="5" /></filter></defs>
    {branches.map(({ id, color }, i) => {
      const p = positions[id];
      return <g key={id}>
        {wire({ ...left, x: left.x + 162 }, { ...p, x: p.x - 176 }, color, -1 - i * .56)}
        {wire({ ...p, x: p.x + 176 }, { ...right, x: right.x - 198 }, color, -1.65 + i * .6)}
      </g>;
    })}
    <circle cx={left.x + 162} cy={left.y} r="6" fill="#ab8adc" stroke="#e6d2ff" strokeWidth="2" />
    <circle cx={right.x - 198} cy={right.y} r="7" fill="#52505c" stroke="#f5f5f7" strokeWidth="2" />
  </svg>;
}

function Graph({ branches, list, zoom, reset, startNode, endNode }: {
  branches: Branch[]; list: boolean; zoom: number; reset: number; startNode: ReactNode; endNode: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ width: 1440, height: 600 });
  const [offsets, setOffsets] = useState<Record<string, Point>>({});
  const drag = useRef<Drag | null>(null);
  const height = Math.max(432, lane * branches.length);
  const scale = Math.min(area.width / 1440, area.height / height, 1.22) * zoom / 100;
  const pan = offsets.pan ?? origin;

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([box]) => setArea(box.contentRect));
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => setOffsets({}), [reset, branches.length]);

  const positions: Record<string, Point> = { brief: { x: 204, y: height / 2 }, issue: { x: 1193, y: height / 2 } };
  branches.forEach((item, i) => positions[item.id] = { x: 662, y: height / 2 + (i - (branches.length - 1) / 2) * lane });
  for (const [id, delta] of Object.entries(offsets)) {
    if (positions[id]) {
      positions[id].x += delta.x;
      positions[id].y += delta.y;
    }
  }

  function start(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0 || list || area.width < 760) return;
    const id = (e.target as HTMLElement).closest<HTMLElement>("[data-node]")?.dataset.node ?? "pan";
    drag.current = { id, offset: offsets[id] ?? origin, start: { x: e.clientX, y: e.clientY }, moved: false };
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!e.buttons || !active) return;
    const { id, offset, start } = active;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!active.moved && Math.hypot(dx,dy) < 4) return;
    active.moved = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    const ratio = id === "pan" ? 1 : scale;
    setOffsets(prev => ({ ...prev, [id]: { x: offset.x + dx / ratio, y: offset.y + dy / ratio } }));
  }
  function location(id: string) {
    const { x, y } = positions[id];
    return { "data-node": id, style: { left: x, top: y } };
  }
  return <div className={"graph-area" + (list ? " list" : "")} ref={container}
    onPointerDown={start} onPointerMove={move} onPointerCancel={() => drag.current = null}
    onPointerUp={() => drag.current = null} onLostPointerCapture={() => drag.current = null}>
    <div className="graph" style={{ height, transform: "translate(" + pan.x + "px," + pan.y + "px) scale(" + scale + ")" }}>
      <div {...location("brief")} className="map-anchor">{startNode}</div>
      {branches.map(({ id, action, item }) => {
        const { status, plan, title, bot, chat, task } = item;
        const waiting = status === "Needs you" || status === "Blocked";
        const completed = plan?.filter(step => step.status === "done").length;
        return <button key={id} type="button" {...location(id)} title={title}
          className={"node branch" + (waiting ? " focus" : "")} onClick={action}>
          {bot ? <BotAvatar bot={bot} size={65} badge={false} state={waiting ? "waiting" : "idle"} /> : <SquareCheck size={44} />}
          <span className="node-copy">
            <span className="node-line"><b>{bot?.name ?? (task ? "Task" : "Thread")}</b>
              <span className={"node-status " + (waiting ? "waiting" : status === "Working" || status === "Done" ? "" : "paused")}>
                {status === "Done" ? <CircleCheck size={19} /> : <i />}{status}
              </span>
            </span>
            <span className="node-sub">{title}</span>
            {list && (chat?.hostName || task?.hostName) && <small>{chat?.hostName || task?.hostName}</small>}
            {!!plan?.length && <progress aria-label="Steps completed" value={completed} max={plan.length} />}
          </span>
        </button>;
      })}
      <div {...location("issue")} className="map-anchor">{endNode}</div>
      {!list && <Connections branches={branches} positions={positions} />}
    </div>
  </div>;
}

type Props = {
  state: State;
  assignment: Assignment;
  navigation: ReactNode;
  composer: ReactNode;
  search: () => void;
  activity?: () => void;
  newTask?: () => void;
  openTask: (id: string, projectId?: string) => void;
  openChat: (id: string) => void;
  openStudio: (id?: string, panelId?: string) => void;
  openProject: (id: string) => void;
};
const count = 3;

export function WorkspaceCanvas(props: Props) {
  const { state, assignment, navigation, search, activity, newTask, composer, openTask, openChat, openStudio, openProject } = props;
  const { project, projects, setProject } = assignment;
  const [list, setList] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [reset, setReset] = useState(0);
  const [page, setPage] = useState(0);
  const day = useInboxDay();
  const menu = useMenu();
  const { rows, result, panel } = useMemo(() => workspaceModel(state, day, project?.id),
    [state.bots, state.chats, state.projects, state.tasks, state.requests, state.runs, state.workflowRuns,
      state.team, state.remote, state.inboxMembers, day, project?.id]);
  const pages = Math.ceil(rows.length / count);
  const current = Math.max(0, Math.min(page, pages - 1));
  const waiting = rows.filter(r => r.status === "Needs you").length;
  const working = rows.filter(r => r.status === "Working").length;
  const fit = () => { setZoom(100); setReset(n => n + 1); };
  const choose = (id: string) => { setProject(id); setPage(0); fit(); };
  const name = project?.name ?? "All projects";
  const branches = (list ? rows : rows.slice(current * count, (current + 1) * count)).map(item => ({
    id: item.id, item,
    action: () => item.task && !(item.status === "Needs you" && item.chat && item.task.status !== "review")
      ? openTask(item.task.id, item.task.projectId) : openChat(item.chat!.id),
    color: item.status === "Needs you" || item.status === "Blocked" ? "#ffc056" : item.status === "Working" ? "#78ebd5" : "#be9df5",
  }));
  const projectControl = <button type="button" className="map-project" disabled={!projects.length}
    aria-label={"Project, " + name} aria-haspopup="menu" onClick={e => menu.show(e, "Project", [
      { label: "All projects", checked: !project, run: () => choose("") },
      ...projects.map(p => ({ label: [p.name, p.hostName].filter(Boolean).join(" · "), icon: Folder, checked: project?.id === p.id, run: () => choose(p.id) })),
    ])}><span>{name}</span>{!!projects.length && <ChevronDown size={16} />}</button>;
  return <section className="work-map" aria-label="Canvas" data-motion={state.settings.appearance?.avatarAnimations !== false}>
    <header className="desk-bar">
      <div className="desk-start"><Wordmark />{projectControl}{menu.node}</div>
      {navigation}
      <div className="desk-end">
        <button type="button" aria-label="Search" onClick={search}><Search size={19} /></button>
        {activity && <button type="button" aria-label="Activity" onClick={activity}><Activity size={18} /><span>Activity</span></button>}
        {newTask && <button type="button" className="map-add" aria-label="New task" onClick={newTask}><Plus size={18} /><span>Task</span></button>}
      </div>
    </header>
    <section className="board" aria-label="Contributions">
      <header className="board-title">
        <h1>{project?.name ?? "Team overview"}</h1>
        {!!rows.length && <div>
          {!!waiting && <span><i className="dot gold" />{waiting} {waiting === 1 ? "needs" : "need"} you</span>}
          {!!working && <span><i className="dot mint" />{working} working</span>}
          {!waiting && !working && <span>{rows.length} {rows.length === 1 ? "item" : "items"}</span>}
        </div>}
      </header>
      {!list && pages > 1 && <div className="map-pages">
        <button type="button" aria-label="Previous contributions" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={17} /></button>
        <span aria-live="polite">{current + 1} / {pages}</span>
        <button type="button" aria-label="Next contributions" disabled={current === pages - 1} onClick={() => setPage(current + 1)}><ChevronRight size={17} /></button>
      </div>}
      {rows.length ? <Graph key={(project?.id ?? "all") + ":" + current} branches={branches} list={list} reset={reset} zoom={zoom}
        startNode={<button type="button" className="node root-node" onClick={() => project ? openProject(project.id) : setList(!list)}>
          <span className="project-symbol"><Layers size={34} /></span>
          <span className="node-copy"><b>{project?.name ?? "Your team"}</b><span className="node-sub">{project ? "Project brief" : list ? "Show map" : "See all work"}</span></span>
        </button>}
        endNode={<button type="button" className="node output" onClick={() => result ? openStudio(result.id, panel?.id) :
          project ? openProject(project.id) : openTask(rows[0].task!.id, rows[0].task!.projectId)}>
          <span className="issue-photo"><span>{project?.name ?? (panel ? "Studio" : "Workspace")}</span></span>
          <span className="output-footer"><b>{panel?.title || result?.title || project?.name || rows[0].title}</b>
            <span>{result ? "Studio" : "Open"}<ArrowUpRight size={16} /></span>
          </span>
        </button>} /> : <div className="map-empty">
        <Waypoints size={42} /><h2>{project ? "No work in this project yet" : "Your team’s work will appear here"}</h2>
        <p>{composer ? "Send a message to start a thread." : "Choose a project or open your briefing."}</p>
        {newTask && <button type="button" onClick={newTask}><Plus size={16} />New task</button>}
      </div>}
      <div className="board-footer">
        {!list && !!rows.length && <div className="zoom blg-surface">
          <button type="button" aria-label="Zoom out" disabled={zoom <= 50} onClick={() => setZoom(zoom - 10)}><Minus size={15} /></button>
          <button type="button" title="Reset zoom" onClick={() => setZoom(100)}>{zoom}%</button>
          <button type="button" aria-label="Zoom in" disabled={zoom >= 190} onClick={() => setZoom(zoom + 10)}><Plus size={15} /></button>
          <button type="button" onClick={fit}>Fit</button>
        </div>}
        {composer && <div className="map-ask">{composer}</div>}
        {!!rows.length && <div className="switch-view blg-surface" role="group" aria-label="Presentation">
          <button type="button" aria-pressed={!list} onClick={() => setList(false)}><Waypoints size={16} />Map</button>
          <button type="button" aria-pressed={list} onClick={() => setList(true)}><List size={16} />List</button>
        </div>}
      </div>
    </section>
  </section>;
}
