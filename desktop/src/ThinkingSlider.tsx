// ThinkingSlider and FastSwitch for the desktop ModelPicker — matching mobile's tactile pill slider
// with the Botkin's live face on the knob and floating thought bubbles behind it, while preserving
// full keyboard/radiogroup accessibility for desktop & smoke tests.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Zap } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { effortLabel } from "./providers";
import {
  SLIDER,
  bubbles,
  bubbleShows,
  fastCanChange,
  moodAt,
  shortEffort,
  stopAt,
  stopX,
  visualHeat,
} from "./thinking";
import type { Bot, FastMode } from "./types";

const BUBBLES = bubbles(SLIDER.bubbles);

type SliderProps = {
  /** Model effort stops (e.g. ["low", "medium", "high", "xhigh"]). "Default" ("") is prepended as stop 0. */
  levels: string[];
  /** Current value: "" for model default, or one of `levels`. */
  value: string;
  /** The model's own default effort (for subtle visual heat when value === ""). */
  defaultEffort?: string;
  /** Bot shown on the slider knob; falls back to a calm indicator dot when absent. */
  bot?: Bot;
  disabled?: boolean;
  label?: string;
  onChange: (effort: string) => void;
};

export function ThinkingSlider({
  levels,
  value,
  defaultEffort,
  bot,
  disabled = false,
  label = "Thinking level",
  onChange,
}: SliderProps) {
  const stops = useMemo(() => ["", ...levels], [levels]);
  const index = Math.max(0, stops.indexOf(value));
  const trackRef = useRef<HTMLDivElement>(null);
  const stopRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [width, setWidth] = useState(0);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dragX, setDragX] = useState<number | null>(null);
  const [phase, setPhase] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );

  useLayoutEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const update = () => setReducedMotion(mq.matches);
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);

  const shownIndex = dragIndex ?? index;
  const { heat, off } = visualHeat(stops, shownIndex, defaultEffort);
  const mood = moodAt(heat, off);

  // Gently drift the thought bubbles while there is thinking heat and motion is enabled.
  useEffect(() => {
    if (reducedMotion || heat <= 0.04) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      // Only repaint at ~24fps to keep CPU whisper-quiet.
      if (dt >= 38) {
        setPhase((p) => (p + dt * 0.0014) % (Math.PI * 200));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [reducedMotion, heat > 0.04]);

  const minCenter = SLIDER.pad + SLIDER.knob / 2;
  const maxCenter = Math.max(minCenter, width - SLIDER.pad - SLIDER.knob / 2);
  const targetCenter = width > 0 ? stopX(shownIndex, stops.length, width) : minCenter;
  const centerX = dragging && dragX !== null ? Math.max(minCenter, Math.min(maxCenter, dragX)) : targetCenter;
  const fillWidth = Math.max(0, centerX + SLIDER.knob / 2 + SLIDER.pad);

  function localX(e: PointerEvent<HTMLDivElement>) {
    const rect = trackRef.current?.getBoundingClientRect();
    return rect ? e.clientX - rect.left : 0;
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (disabled || e.button !== 0 || !width) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const x = localX(e);
    const next = stopAt(x, stops.length, width);
    setDragging(true);
    setDragX(x);
    setDragIndex(next);
    if (stops[next] !== value) onChange(stops[next]);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!dragging || disabled || !width) return;
    const x = localX(e);
    const next = stopAt(x, stops.length, width);
    setDragX(x);
    if (next !== dragIndex) {
      setDragIndex(next);
      if (stops[next] !== value) onChange(stops[next]);
    }
  }

  function finishDrag(e: PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    setDragX(null);
    setDragIndex(null);
  }

  function pickStop(nextIndex: number, focus = false) {
    if (disabled) return;
    const clamped = Math.max(0, Math.min(stops.length - 1, nextIndex));
    if (stops[clamped] !== value) onChange(stops[clamped]);
    if (focus) stopRefs.current[clamped]?.focus();
  }

  function onRadioKeyDown(e: KeyboardEvent<HTMLButtonElement>, i: number) {
    if (disabled) return;
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = Math.min(stops.length - 1, i + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = Math.max(0, i - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = stops.length - 1;
    if (next < 0) return;
    e.preventDefault();
    pickStop(next, true);
  }

  const count = stops.length;

  return (
    <div className={"ts-wrap" + (disabled ? " is-disabled" : "")}>
      <div
        ref={trackRef}
        className={"ts-track" + (dragging ? " is-dragging" : "")}
        style={{ height: SLIDER.height }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
      >
        <div className="ts-rail" aria-hidden="true">
          {/* Soft tinted fill behind the knob, carrying the floating thought bubbles */}
          <div
            className="ts-fill"
            style={{
              width: width > 0 ? fillWidth : `${count > 1 ? ((shownIndex + 0.5) / count) * 100 : 100}%`,
              opacity: heat > 0.02 ? 0.35 + heat * 0.65 : 0,
            }}
          >
            {width > 0 &&
              BUBBLES.map((b, bi) => {
                const show = bubbleShows(heat, b);
                if (show <= 0.01) return null;
                const usable = Math.max(0, centerX - SLIDER.knob / 2 - 6);
                const dx = reducedMotion ? 0 : Math.sin(phase + b.phase) * 3.5;
                const dy = reducedMotion ? 0 : Math.cos(phase * 0.8 + b.phaseY) * 2.5;
                const bx = 8 + b.u * Math.max(8, usable) + dx;
                const by = b.y * SLIDER.height + dy;
                return (
                  <span
                    key={bi}
                    className="ts-bubble"
                    style={{
                      width: b.size,
                      height: b.size,
                      left: bx - b.size / 2,
                      top: by - b.size / 2,
                      opacity: show * b.alpha,
                    }}
                  />
                );
              })}
          </div>

          {/* Subtle stop ticks along the rail */}
          <div className="ts-ticks">
            {stops.map((s, i) => {
              const x = width > 0 ? stopX(i, count, width) : 0;
              const active = i === shownIndex;
              const past = i < shownIndex;
              return (
                <span
                  key={s || "default"}
                  className={"ts-tick" + (active ? " is-active" : past ? " is-past" : "")}
                  style={width > 0 ? { left: x } : { left: `${count > 1 ? (i / (count - 1)) * 100 : 50}%` }}
                />
              );
            })}
          </div>
        </div>

        {/* Floating circular knob with the Botkin's live face */}
        <div
          className={"ts-knob" + (heat > 0.6 ? " is-hot" : "")}
          aria-hidden="true"
          style={{
            width: SLIDER.knob,
            height: SLIDER.knob,
            left: width > 0 ? centerX : `${count > 1 ? (shownIndex / (count - 1)) * 100 : 50}%`,
          }}
        >
          {bot ? (
            <BotAvatar bot={bot} state={mood} size={SLIDER.face} badge={false} />
          ) : (
            <span className={"ts-dot mood-" + mood} />
          )}
        </div>
      </div>

      {/* Accessible radiogroup of stops directly under the track */}
      <div
        className="ts-stops"
        role="radiogroup"
        aria-label={label}
        aria-disabled={disabled || undefined}
      >
        {stops.map((s, i) => {
          const checked = i === index;
          const fullName = s ? effortLabel(s) : "Default";
          const shortName = shortEffort(s);
          return (
            <button
              key={s || "default"}
              ref={(el) => {
                stopRefs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={fullName}
              tabIndex={checked ? 0 : -1}
              disabled={disabled}
              className={"ts-stop" + (checked ? " is-selected" : "")}
              onClick={() => pickStop(i)}
              onKeyDown={(e) => onRadioKeyDown(e, i)}
            >
              {shortName}
            </button>
          );
        })}
      </div>
    </div>
  );
}

type FastSwitchProps = {
  /** Effective speed after inheritance. */
  effective: FastMode;
  /** Whether the selected model supports fast mode. */
  supported: boolean;
  disabled?: boolean;
  onToggle: () => void;
};

/** Compact circular Zap toggle sitting right next to the ThinkingSlider (mirrors mobile's FastSwitch). */
export function FastSwitch({ effective, supported, disabled = false, onToggle }: FastSwitchProps) {
  const on = effective !== "off";
  const canChange = !disabled && fastCanChange(supported, effective);
  return (
    <div className="ts-fast-col">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Fast mode"
        disabled={!canChange}
        className={"ts-fast-btn" + (on ? " is-on" : "") + (!supported ? " is-unsupported" : "")}
        title={supported ? (on ? "Fast mode on" : "Turn on fast mode") : on ? "Turn off fast mode" : "Fast mode unavailable for this model"}
        onClick={onToggle}
      >
        <Zap size={20} strokeWidth={2.2} fill={on ? "currentColor" : "none"} aria-hidden="true" />
      </button>
      <span className={"ts-fast-label" + (on ? " is-on" : "")} aria-hidden="true">
        {on ? "Fast" : "Standard"}
      </span>
    </div>
  );
}
