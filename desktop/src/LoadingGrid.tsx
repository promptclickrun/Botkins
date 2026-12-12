import { useEffect, useState } from "react";
import "./loading-grid.css";

export const LOADING_GRID_DELAY_MS = 120;

export type LoadingGridProps = {
  delay?: number;
  label?: string;
  caption?: string;
  compact?: boolean;
  launch?: boolean;
  cellSize?: number;
  gap?: number;
  className?: string;
};

function CabinLight() {
  return (
    <div className="cove-cabin" aria-hidden="true">
      <svg className="cove-wide" viewBox="0 0 1672 941">
        <path pathLength="100" d="M1428 596 C1271 492 1087 742 774 742 S486 698 366 770" />
      </svg>
      <svg className="cove-phone" viewBox="0 0 626 1357">
        <path pathLength="100" d="M436 1012 C315 953 296 1165 50 1142" />
      </svg>
      Botkins
    </div>
  );
}

export function LoadingGrid({
  delay = LOADING_GRID_DELAY_MS,
  label = "Loading",
  caption,
  compact,
  launch,
  cellSize,
  gap,
  className,
}: LoadingGridProps) {
  const [shown, setShown] = useState(delay <= 0);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (delay <= 0) {
      setShown(true);
      return;
    }
    setShown(false);
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);

  useEffect(() => {
    if (!shown) return;
    const sync = () => setHidden(document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [shown]);

  if (!shown) return null;
  const width = cellSize || gap ? (cellSize ?? 15) * 3 + (gap ?? 4) * 2 : undefined;
  return (
    <div
      className={["loading-grid-region", compact && "compact", launch && "cove-launch", className].filter(Boolean).join(" ")}
      data-paused={hidden || undefined}
      role="status"
      aria-label={label}
      aria-live="polite"
    >
      {launch ? <CabinLight /> : (
        <div className="cove-beacon" aria-hidden="true" style={{ width }}>
          <span className="cove-lighthouse" />
        </div>
      )}
      {caption && <span className="loading-grid-label">{caption}</span>}
    </div>
  );
}

export default LoadingGrid;
