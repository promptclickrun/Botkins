import { useId, useRef, useState, type CSSProperties } from "react";
import {
  clampSliderValue,
  type LiquidSegmentedProps,
  type LiquidSliderProps,
  type LiquidToggleProps,
} from "./types";

export type WebLiquidToggleProps = LiquidToggleProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidToggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  size = "md",
  accessibilityLabel,
  testID,
  className,
  style,
}: WebLiquidToggleProps) {
  const labelId = useId();
  const track = (
    <button
      type="button"
      role="switch"
      className="blg-toggle-track"
      data-checked={checked ? "true" : "false"}
      data-size={size}
      data-testid={label ? undefined : testID}
      disabled={disabled}
      aria-checked={checked}
      aria-label={label ? undefined : accessibilityLabel ?? "Toggle"}
      aria-labelledby={label ? labelId : undefined}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
    >
      <span className="blg-toggle-thumb" aria-hidden="true" />
    </button>
  );

  if (!label && !description) {
    return (
      <span className={className} style={style}>
        {track}
      </span>
    );
  }

  return (
    <div className={"blg-toggle-row" + (className ? " " + className : "")} data-testid={testID} style={style}>
      <div className="blg-toggle-copy">
        {label && (
          <span id={labelId} className="blg-toggle-label">
            {label}
          </span>
        )}
        {description && <span className="blg-toggle-desc">{description}</span>}
      </div>
      {track}
    </div>
  );
}

export type WebLiquidSegmentedProps<V extends string = string> = LiquidSegmentedProps<V> & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidSegmented<V extends string = string>({
  options,
  value,
  onChange,
  size = "md",
  fullWidth = false,
  disabled = false,
  accessibilityLabel,
  testID,
  className,
  style,
}: WebLiquidSegmentedProps<V>) {
  const [pressing, setPressing] = useState(false);
  const count = Math.max(1, options.length);
  const activeIndex = Math.max(
    0,
    options.findIndex((item) => item.value === value),
  );
  const pct = 100 / count;
  const lensTransform = `translateX(${activeIndex * 100}%)`;

  return (
    <div
      className={"blg-segmented" + (className ? " " + className : "")}
      role="tablist"
      aria-label={accessibilityLabel}
      data-size={size}
      data-full={fullWidth ? "true" : "false"}
      data-disabled={disabled ? "true" : "false"}
      data-pressing={pressing ? "true" : "false"}
      data-testid={testID}
      style={
        {
          "--blg-lens-tx": lensTransform,
          ...style,
        } as CSSProperties
      }
    >
      <span
        className="blg-seg-lens"
        aria-hidden="true"
        style={{
          width: `calc(${pct}% - 6px / ${count})`,
          transform: lensTransform,
        }}
      />
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            className="blg-seg-item"
            aria-selected={selected}
            disabled={disabled}
            onPointerDown={() => setPressing(true)}
            onPointerUp={() => setPressing(false)}
            onPointerLeave={() => setPressing(false)}
            onClick={() => {
              if (!disabled) onChange(option.value);
            }}
          >
            {option.icon}
            <span>{option.label}</span>
            {typeof option.badge === "number" && option.badge > 0 && (
              <span className="blg-seg-badge">{option.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export type WebLiquidSliderProps = LiquidSliderProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  onChangeEnd,
  label,
  showValueBubble = true,
  formatValue = (v) => String(v),
  disabled = false,
  testID,
  className,
  style,
}: WebLiquidSliderProps) {
  const [dragging, setDragging] = useState(false);
  const latest = useRef(value);
  const clamped = clampSliderValue(value, min, max, step);
  const span = Math.max(0.0001, max - min);
  const ratio = Math.max(0, Math.min(1, (clamped - min) / span));
  const pct = ratio * 100;

  return (
    <div
      className={"blg-slider" + (className ? " " + className : "")}
      data-dragging={dragging ? "true" : "false"}
      data-disabled={disabled ? "true" : "false"}
      data-testid={testID}
      style={style}
    >
      <div className="blg-slider-track" aria-hidden="true">
        <div className="blg-slider-fill" style={{ width: `${pct}%` }} />
      </div>
      {showValueBubble && (
        <div className="blg-slider-bubble" style={{ left: `${pct}%` }} aria-hidden="true">
          {formatValue(clamped)}
        </div>
      )}
      <div className="blg-slider-thumb" style={{ left: `${pct}%` }} aria-hidden="true" />
      <input
        type="range"
        className="blg-slider-input"
        min={min}
        max={max}
        step={step}
        value={clamped}
        disabled={disabled}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={clamped}
        aria-valuetext={formatValue(clamped)}
        onPointerDown={() => setDragging(true)}
        onPointerUp={() => {
          setDragging(false);
          onChangeEnd?.(latest.current);
        }}
        onPointerCancel={() => setDragging(false)}
        onBlur={() => setDragging(false)}
        onChange={(event) => {
          const next = clampSliderValue(Number(event.target.value), min, max, step);
          latest.current = next;
          onChange(next);
        }}
        onKeyUp={() => onChangeEnd?.(latest.current)}
      />
    </div>
  );
}
