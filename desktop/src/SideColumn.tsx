// The column between the menu and the page. What it lists follows the place: your bots on Main,
// the threads beside an open thread, Work's pages on Work, the spaces on a space. It is what ⌘B
// folds away; the menu itself (Main, Threads, Work, All) always stays. This file has the column's
// frame, its fold button, and Work's list. The bots are Pages.tsx's BotsSection and the threads its
// ChatListColumn, each in its side-column form.
import { type KeyboardEvent, type PointerEvent, type ReactNode, useRef, useState } from "react";
import { Activity, BarChart3, FolderKanban, ListChecks, PanelLeftClose, Repeat, Workflow } from "lucide-react";
import type { WorkNav, WorkTab } from "./WorkBar";
import { MOD } from "./places";
import { SIDE_COL_MIN } from "./sideColumnWidth";

/** The button that folds the side column away, for a column's head. */
export function FoldSide({ fold, what }: { fold: () => void; what: string }) {
  return (
    <button type="button" className="icon-btn side-fold" aria-label={"Hide " + what} title={"Hide " + what + " (" + MOD + "B)"} onClick={fold}>
      <PanelLeftClose size={17} />
    </button>
  );
}

export type SideColumnResize = {
  /** Current clamped width in pixels. */
  width: number;
  /** Maximum safe width for the current viewport. */
  maxWidth: number;
  /** Called during drag or keyboard nudge with the requested width. */
  onChange: (width: number) => void;
  /** Called when drag finishes or keyboard nudge commits. */
  onCommit: (width: number) => void;
  /** Resets to the responsive default width (double-click or Home key). */
  onReset: () => void;
  /** Notifies the shell so text selection is suppressed while dragging. */
  onDragging?: (dragging: boolean) => void;
};

export function SideColumn({ label, resize, children }: { label: string; resize?: SideColumnResize; children: ReactNode }) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number; lastWidth: number } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!resize || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: resize.width, lastWidth: resize.width };
    setDragging(true);
    resize.onDragging?.(true);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!resize || !state || state.pointerId !== e.pointerId) return;
    const next = Math.round(Math.max(SIDE_COL_MIN, Math.min(resize.maxWidth, state.startWidth + (e.clientX - state.startX))));
    state.lastWidth = next;
    resize.onChange(next);
  };

  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!resize || !state || state.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
    resize.onDragging?.(false);
    if (state.lastWidth !== state.startWidth) resize.onCommit(state.lastWidth);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!resize) return;
    const step = e.shiftKey ? 40 : 16;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      const next = Math.min(resize.maxWidth, resize.width + step);
      resize.onChange(next);
      resize.onCommit(next);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      const next = Math.max(SIDE_COL_MIN, resize.width - step);
      resize.onChange(next);
      resize.onCommit(next);
    } else if (e.key === "Home") {
      e.preventDefault();
      resize.onReset();
    }
  };

  return (
    <div className="sidecol" role="complementary" aria-label={label}>
      {children}
      {resize && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize side menu"
          aria-valuemin={SIDE_COL_MIN}
          aria-valuemax={resize.maxWidth}
          aria-valuenow={resize.width}
          title="Drag to resize (double-click to reset)"
          tabIndex={0}
          className={"sidecol-resizer" + (dragging ? " dragging" : "")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={resize.onReset}
          onKeyDown={onKeyDown}
        />
      )}
    </div>
  );
}

/** A plain head for a column that brings none of its own: its name and the fold button. */
export function SideHead({ title, fold, what }: { title: string; fold: () => void; what: string }) {
  return (
    <div className="side-head">
      <h2 className="board-title">{title}</h2>
      <FoldSide fold={fold} what={what} />
    </div>
  );
}

export type WorkPlace = WorkTab | "Workflows" | "Activity" | "Usage";

/** Work's pages as one list: what is being done, then what was. The page beside it names itself. */
export function WorkColumn({
  work,
  at,
  workflows,
  counts,
  fold,
}: {
  work: WorkNav;
  at: WorkPlace | "";
  /** Opens Workflows (a view of Routines' page). */
  workflows: () => void;
  counts: Partial<Record<WorkPlace, number>>;
  fold: () => void;
}) {
  const row = (place: WorkPlace, icon: ReactNode, go: () => void) => (
    <button key={place} type="button" className={"side-row" + (at === place ? " selected" : "")} aria-current={at === place ? "page" : undefined} onClick={go}>
      {icon}
      <span className="side-row-name">{place}</span>
      {place === "Tasks" && work.waiting > 0 ? (
        <span className="count-badge waiting" aria-label={work.waiting + " need you"}>
          {work.waiting}
        </span>
      ) : (
        !!counts[place] && <span className="side-row-count">{counts[place]}</span>
      )}
    </button>
  );
  const icons: Record<WorkPlace, ReactNode> = {
    Tasks: <ListChecks size={18} aria-hidden="true" />,
    Routines: <Repeat size={18} aria-hidden="true" />,
    Workflows: <Workflow size={18} aria-hidden="true" />,
    Projects: <FolderKanban size={18} aria-hidden="true" />,
    Activity: <Activity size={18} aria-hidden="true" />,
    Usage: <BarChart3 size={18} aria-hidden="true" />,
  };
  // Tasks first: it is where what waits for the person shows. Then the rest in the tabs' own order.
  const tabs = (["Tasks", "Routines", "Projects"] as WorkTab[]).filter((tab) => work.tabs.includes(tab));
  return (
    <>
      <SideHead title="Work" fold={fold} what="Work's list" />
      <nav className="side-list" aria-label="Work">
        {tabs.map((tab) => (
          <span key={tab} style={{ display: "contents" }}>
            {row(tab, icons[tab], () => work.go(tab))}
            {tab === "Routines" && row("Workflows", icons.Workflows, workflows)}
          </span>
        ))}
        <span className="group-label side-label">Look back</span>
        {row("Activity", icons.Activity, work.activity)}
        {row("Usage", icons.Usage, work.usage)}
      </nav>
    </>
  );
}
