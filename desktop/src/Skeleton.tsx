// Placeholder rows shaped like the list about to replace them, for a chip or filter press whose
// results take a moment. The rows match the real ones (avatar, title, a line or two), so when the
// list lands nothing moves. The phone's is mobile/src/ui/Skeleton.tsx.
//
// One light for the whole block: every placeholder paints the same band from a gradient fixed to
// the window (`background-attachment: fixed`), so the band crosses them all as a single diagonal
// sweep. It moves in 12 steps, then rests, as the phone's does, and `observeVisibleAnimation`
// pauses it while the block is off screen or the window is hidden. With less motion the
// placeholders stay still (skeleton.css).
import { useEffect, useState } from "react";
import { LOADING_GRID_DELAY_MS } from "./LoadingGrid";
import { observeVisibleAnimation } from "./visibleAnimation";
import "./skeleton.css";

export type SkeletonProps = {
  /** How many rows to draw. Default 5. */
  rows?: number;
  /** The real rows' avatar size in px, or 0 for none. Default 40 (a chat row's). */
  avatar?: number;
  /** Text lines under the title: 1 or 2. Default 1. */
  lines?: 1 | 2;
  /** Milliseconds before showing. Default 120, so a fast switch shows nothing. 0 shows at once. */
  delay?: number;
  /** Accessible name for the loading region. Default "Loading". */
  label?: string;
  className?: string;
};

// Title and line widths, varied by row so the block does not read as a pattern.
const TITLE = ["58%", "44%", "66%", "50%", "38%", "62%"];
const LINE = ["86%", "72%", "90%", "64%", "80%", "70%"];

export function Skeleton({ rows = 5, avatar = 40, lines = 1, delay = LOADING_GRID_DELAY_MS, label = "Loading", className }: SkeletonProps) {
  const [shown, setShown] = useState(delay <= 0);

  useEffect(() => {
    if (delay <= 0) {
      setShown(true);
      return;
    }
    setShown(false);
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);

  if (!shown) return null;

  return (
    <div className={"skeleton" + (className ? " " + className : "")} role="status" aria-label={label} aria-live="polite" ref={observeVisibleAnimation}>
      <div aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="skeleton-row">
            {avatar > 0 && <span className="skeleton-bone skeleton-avatar" style={{ width: avatar, height: avatar }} />}
            <span className="skeleton-text">
              <span className="skeleton-bone skeleton-title" style={{ width: TITLE[i % TITLE.length] }} />
              <span className="skeleton-bone skeleton-line" style={{ width: LINE[i % LINE.length] }} />
              {lines === 2 && <span className="skeleton-bone skeleton-line" style={{ width: "40%" }} />}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default Skeleton;
