import { useEffect, useState, type CSSProperties } from "react";
import {
  LIQUID_LOADER_DELAY_MS,
  clampProgress,
  type LiquidOrbLoaderProps,
  type LiquidProgressBarProps,
  type LiquidPulseDotsProps,
  type LiquidSkeletonProps,
} from "./types";

function useDelayedVisibility(delay: number): boolean {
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
  return shown;
}

export type WebLiquidOrbLoaderProps = LiquidOrbLoaderProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidOrbLoader({
  delay = LIQUID_LOADER_DELAY_MS,
  size = "md",
  tone = "accent",
  label = "Loading",
  caption,
  testID,
  className,
  style,
}: WebLiquidOrbLoaderProps) {
  const shown = useDelayedVisibility(delay);
  if (!shown) return null;

  return (
    <div
      className={`blg-orb-region blg-tone-${tone}${className ? " " + className : ""}`}
      role="status"
      aria-label={label}
      aria-live="polite"
      data-testid={testID}
      style={style}
    >
      <span className="blg-orb" data-size={size} aria-hidden="true">
        <span className="blg-orb-ring" />
        <span className="blg-orb-core" />
      </span>
      {caption && <span className="blg-orb-caption">{caption}</span>}
    </div>
  );
}

export type WebLiquidPulseDotsProps = LiquidPulseDotsProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidPulseDots({
  delay = 0,
  size = "md",
  tone = "default",
  label = "Loading",
  testID,
  className,
  style,
}: WebLiquidPulseDotsProps) {
  const shown = useDelayedVisibility(delay);
  if (!shown) return null;

  return (
    <span
      className={`blg-dots${tone !== "default" ? " blg-tone-" + tone : ""}${className ? " " + className : ""}`}
      data-size={size}
      role="status"
      aria-label={label}
      aria-live="polite"
      data-testid={testID}
      style={style}
    >
      <span className="blg-dot" aria-hidden="true" />
      <span className="blg-dot" aria-hidden="true" />
      <span className="blg-dot" aria-hidden="true" />
    </span>
  );
}

export type WebLiquidProgressBarProps = LiquidProgressBarProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidProgressBar({
  value = 0,
  indeterminate = false,
  size = "md",
  tone = "accent",
  label = "Progress",
  showValue = false,
  testID,
  className,
  style,
}: WebLiquidProgressBarProps) {
  const pct = clampProgress(value);

  return (
    <div
      className={`blg-progress-wrap blg-tone-${tone}${className ? " " + className : ""}`}
      data-testid={testID}
      style={style}
    >
      {showValue && (
        <div className="blg-progress-meta">
          <span>{label}</span>
          <span>{indeterminate ? "…" : `${Math.round(pct)}%`}</span>
        </div>
      )}
      <div
        className="blg-progress-track"
        data-size={size}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : Math.round(pct)}
      >
        {indeterminate ? (
          <div className="blg-progress-indeterminate" aria-hidden="true" />
        ) : (
          <div className="blg-progress-fill" style={{ width: `${pct}%` }} aria-hidden="true" />
        )}
      </div>
    </div>
  );
}

export type WebLiquidSkeletonProps = LiquidSkeletonProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidSkeleton({
  variant = "text",
  width,
  height,
  lines = 1,
  label,
  testID,
  className,
  style,
}: WebLiquidSkeletonProps) {
  const count = variant === "text" ? Math.max(1, Math.round(lines)) : 1;
  const resolvedHeight =
    height ??
    (variant === "circle" ? 40 : variant === "card" ? 88 : variant === "pill" ? 32 : 13);
  const resolvedRadius =
    variant === "circle" || variant === "pill"
      ? 999
      : variant === "card"
        ? 18
        : 7;

  const makeBox = (idx: number) => {
    const resolvedWidth =
      width ??
      (variant === "circle"
        ? resolvedHeight
        : variant === "text" && count > 1 && idx === count - 1
          ? "68%"
          : "100%");
    return (
      <div
        key={idx}
        className="blg-skeleton"
        aria-hidden="true"
        style={{
          width: typeof resolvedWidth === "number" ? `${resolvedWidth}px` : resolvedWidth,
          height: `${resolvedHeight}px`,
          borderRadius: `${resolvedRadius}px`,
        }}
      />
    );
  };

  return (
    <div
      className={`blg-skeleton-stack${className ? " " + className : ""}`}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-testid={testID}
      style={style}
    >
      {Array.from({ length: count }, (_, idx) => makeBox(idx))}
    </div>
  );
}
