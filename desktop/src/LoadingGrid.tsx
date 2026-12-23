import { type CSSProperties, useEffect, useState } from "react";
import { CREW_BANDS, CREW_EYE_DROP, crewHead } from "./shared/crew";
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

/** The three faces of the icon: the pink one is the page, and the other two come up below it. */
function CrewLaunch() {
  return (
    <div className="crew-launch-art" aria-hidden="true">
      <svg className="crew-eyes" viewBox="0 0 450 312">
        <ellipse cx="78" cy="156" rx="78" ry="156" />
        <ellipse cx="372" cy="156" rx="78" ry="156" />
      </svg>
      {CREW_BANDS.map((band) => (
        <div key={band.color} className={"crew-band crew-" + band.color} style={{ top: band.y * 100 + "%", left: band.x * 100 + "%", "--half": band.half, "--rise": band.rise } as CSSProperties}>
          <svg viewBox={`0 0 ${band.half * 2} ${band.rise + 40}`}>
            <path d={crewHead(band)} />
            {[-1, 1].map((side) => <ellipse key={side} cx={band.half + (side * band.gap) / 2} cy={band.rise - CREW_EYE_DROP} rx={band.eye / 2} ry={band.eye} />)}
          </svg>
        </div>
      ))}
      <span className="crew-name">Botkins</span>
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
      className={["loading-grid-region", compact && "compact", launch && "crew-launch", className].filter(Boolean).join(" ")}
      data-paused={hidden || undefined}
      role="status"
      aria-label={label}
      aria-live="polite"
    >
      {launch ? <CrewLaunch /> : (
        <div className="cove-beacon" aria-hidden="true" style={{ width }}>
          <span className="cove-lighthouse" />
        </div>
      )}
      {caption && <span className="loading-grid-label">{caption}</span>}
    </div>
  );
}

export default LoadingGrid;
