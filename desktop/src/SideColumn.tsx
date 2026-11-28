// The column between the menu and the page. What it lists follows the place: your bots on Main,
// the threads beside an open thread, Work's pages on Work, the spaces on a space. It is what ⌘B
// folds away; the menu itself (Main, Threads, Work, All) always stays. This file has the column's
// frame, its fold button, and Work's list. The bots are Pages.tsx's BotsSection and the threads its
// ChatListColumn, each in its side-column form.
import { type ReactNode } from "react";
import { Activity, BarChart3, FolderKanban, ListChecks, PanelLeftClose, Repeat, Workflow } from "lucide-react";
import type { WorkNav, WorkTab } from "./WorkBar";
import { MOD } from "./places";

/** The button that folds the side column away, for a column's head. */
export function FoldSide({ fold, what }: { fold: () => void; what: string }) {
  return (
    <button type="button" className="icon-btn side-fold" aria-label={"Hide " + what} title={"Hide " + what + " (" + MOD + "B)"} onClick={fold}>
      <PanelLeftClose size={17} />
    </button>
  );
}

export function SideColumn({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="sidecol" role="complementary" aria-label={label}>
      {children}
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
