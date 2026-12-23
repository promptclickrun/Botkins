// What Projects, Tasks and Flows share: the row under a page's title with the one primary button and
// the bot filter chips, then one quiet line about the page; and a list that folds. The page's name, menu and way back are the frame's (src/face/FacePage.tsx).
import { useState, type ReactNode } from "react";
import { ChevronDown, Plus } from "lucide-react";
import "./work.css";

/** What these pages know about the person, and the way from one to another. */
export type WorkNav = {
  member?: boolean;
  workflows?: boolean;
  routines?: boolean;
  /** Opens Tasks. */
  tasks: () => void;
};

export function WorkBar({ add, filters, lede }: {
  add?: { label: string; run: () => void };
  /** The bot filter chips. */
  filters?: ReactNode;
  /** One quiet line about what the page lists. */
  lede?: ReactNode;
}) {
  return (
    <header className="work-bar">
      {(add || filters) && <div className="work-controls">
        {filters && <div className="work-filters">{filters}</div>}
        {add && (
          <button type="button" className="face-pill" data-primary="" onClick={add.run}>
            <Plus size={16} aria-hidden="true" />
            {add.label}
          </button>
        )}
      </div>}
      {lede && <p className="work-lede">{lede}</p>}
    </header>
  );
}

/**
 * A group's rows, folded after `limit` behind "Show n more" so a long list stays one screen.
 * The rows are `.group-row`s, so the fold button sits in the card as one more row.
 */
export function Folded({ rows, limit = 6 }: { rows: ReactNode[]; limit?: number }) {
  const [open, setOpen] = useState(false);
  // One hidden row is not worth a button: fold only when it hides two or more.
  const folds = rows.length > limit + 1;
  return (
    <>
      {folds && !open ? rows.slice(0, limit) : rows}
      {folds && (
        <button type="button" className="group-row work-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show fewer" : "Show " + (rows.length - limit) + " more"}
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}
    </>
  );
}
