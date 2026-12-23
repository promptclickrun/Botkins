// The thinking slider: one of the five scenes (shared/thinkingScene.ts) drawn as boxes, its idle
// loops played by the browser while the slider can be seen. A drag, a click or an arrow key picks a
// level; the boxes then travel to their new places. Still (Reduce Motion) it is the same picture.
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Zap } from "lucide-react";
import { botkinArt } from "./botkins";
import { useFaceMotion } from "./face/useFaceMotion";
import { effortLabel } from "./providers";
import { sceneStopAt, thinkingScene, thinkingStyleOf, type Loop, type Paint, type Pose, type SceneNode, type Shape, type ThinkingStyle } from "./shared/thinkingScene";
import { fastCanChange, isOff, sliderIndex } from "./thinking";
import type { Appearance, FastMode } from "./types";
import "./thinking.css";

export const ThinkingAppearance = createContext<Pick<Appearance, "thinkingStyle" | "avatarAnimations">>({});

const paint = (color: Paint) => (color.startsWith("$") ? `var(--ts-${color.slice(1)})` : color);
const transform = (p: Pose) => `translate(${p.x ?? 0}px, ${p.y ?? 0}px) rotate(${p.r ?? 0}deg) scale(${p.sx ?? 1}, ${p.sy ?? 1})`;

function Art({ shape, radius }: { shape: Shape; radius?: number }) {
  if (shape.kind === "face") return <img className="ts-s" alt="" draggable={false} ref={botkinArt({ head: shape.head, palette: shape.palette })} />;
  if (shape.kind === "path") return (
    <svg className="ts-s">
      <path d={shape.d} fill={shape.fill ? paint(shape.fill) : "none"} stroke={shape.stroke && paint(shape.stroke)} strokeWidth={shape.width} strokeLinecap="round" />
    </svg>
  );
  if (shape.kind === "gradient") return <div className="ts-s" style={{ background: `linear-gradient(90deg, ${shape.stops.map(paint).join(", ")})` }} />;
  return <div className="ts-s" style={{ background: paint(shape.fill), borderRadius: shape.kind === "ellipse" ? "50%" : radius }} />;
}

function Box({ node, moving }: { node: SceneNode; moving: boolean }) {
  const inner = useRef<HTMLDivElement>(null);
  const playing = moving && node.loop ? JSON.stringify(node.loop) : "";
  useLayoutEffect(() => {
    if (!playing || !inner.current?.animate) return;
    const loop = JSON.parse(playing) as Loop;
    const animation = inner.current.animate(
      loop.frames.map((frame) => ({ offset: frame.at, transform: transform(frame), opacity: frame.o })),
      { duration: loop.ms, delay: loop.delay, iterations: Infinity, easing: "linear" },
    );
    return () => animation.cancel();
  }, [playing]);
  return (
    <div className="ts-n" style={{ left: node.x, top: node.y, width: node.w, height: node.h, ...(node.pose && { transform: transform(node.pose), opacity: node.pose.o }) }}>
      <div ref={inner} className="ts-i" style={{ borderRadius: node.radius, overflow: node.clip ? "hidden" : undefined }}>
        {node.shape && <Art shape={node.shape} radius={node.radius} />}
        {node.children?.map((child) => <Box key={child.key} node={child} moving={moving} />)}
      </div>
    </div>
  );
}

type SliderProps = {
  levels: readonly string[];
  value: string;
  defaultEffort?: string;
  disabled?: boolean;
  label?: string;
  preview?: ThinkingStyle;
  /** Write the level's name over the track, with this beside it. Left out, the caller names the level itself. */
  note?: string;
  /** What to call a value that is no level, instead of the level the thumb rests on. */
  unset?: string;
  onChange: (effort: string) => void;
};

export function ThinkingSlider({ levels, value, defaultEffort, disabled = false, label = "Thinking level", preview, note, unset, onChange }: SliderProps) {
  const appearance = useContext(ThinkingAppearance);
  const style = preview ?? thinkingStyleOf(appearance.thinkingStyle);
  const count = levels.length;
  const index = sliderIndex(levels, value, defaultEffort);
  const level = levels[index];
  const off = isOff(level);
  const track = useRef<HTMLDivElement>(null);
  const pointer = useRef<number | null>(null);
  const [width, setWidth] = useState(0);
  const moving = useFaceMotion(track, !disabled && count > 0 && appearance.avatarAnimations !== false);
  const scene = useMemo(() => thinkingScene(style, { width, count, index, off }), [style, width, count, index, off]);

  useLayoutEffect(() => {
    const element = track.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    return () => resize.disconnect();
  }, [count > 0]);

  function pick(i: number) {
    if (!disabled && levels[i] !== undefined && levels[i] !== value) onChange(levels[i]!);
  }
  function keys(e: KeyboardEvent) {
    const next = { ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1, Home: 0, End: count - 1 }[e.key];
    if (disabled || next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    pick(next);
  }
  function drag(e: PointerEvent<HTMLDivElement>) {
    if (disabled || e.pointerId !== pointer.current) return;
    const box = e.currentTarget.getBoundingClientRect();
    const next = sceneStopAt(style, e.clientX - box.left, count, box.width);
    if (next !== index) pick(next);
  }
  function release(e: PointerEvent<HTMLDivElement>) {
    if (pointer.current === e.pointerId) pointer.current = null;
  }
  if (!count) return null;
  return (
    <div className={"ts-wrap" + (disabled ? " is-disabled" : "")}>
      {note !== undefined && <div className="ts-head" aria-hidden="true"><b>{effortLabel(level!)}</b>{note && <span>{note}</span>}</div>}
      <div ref={track} className={"ts-track" + (moving ? " is-moving" : "")} role="slider" aria-label={label} tabIndex={disabled ? -1 : 0}
        aria-valuemin={0} aria-valuemax={count - 1} aria-valuenow={index} aria-valuetext={unset && !value ? unset : effortLabel(level!)}
        aria-disabled={disabled} onKeyDown={keys}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          pointer.current = e.pointerId;
          // A click on the level in force still counts as choosing it.
          const box = e.currentTarget.getBoundingClientRect();
          pick(sceneStopAt(style, e.clientX - box.left, count, box.width));
        }}
        onPointerMove={drag} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}>
        <div key={style} className="ts-scene" data-style={style} aria-hidden="true">
          {scene.map((node) => <Box key={node.key} node={node} moving={moving} />)}
        </div>
      </div>
    </div>
  );
}

/** A level that may be left unset, as a form's field: its name, the level or what unset is called, and the slider. */
export function ThinkingField({ title, unset, levels, value, defaultEffort, disabled = false, onChange }:
  { title: string; /** What no level is called here. */ unset: string; levels: readonly string[]; value: string; defaultEffort?: string; disabled?: boolean; onChange: (effort: string) => void }) {
  return (
    <div className="ts-field">
      <div className="ts-field-head">
        <span>{title}</span>
        <b>{value ? effortLabel(value) : unset}</b>
        {!!value && <button type="button" className="set-link" disabled={disabled} aria-label={title + ": " + unset} onClick={() => onChange("")}>{unset}</button>}
      </div>
      <ThinkingSlider levels={levels} value={value} defaultEffort={defaultEffort} label={title} unset={unset} disabled={disabled} onChange={onChange} />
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

/** The round Fast switch beside the thinking level (mirrors mobile's FastSwitch). */
export function FastSwitch({ effective, supported, disabled = false, onToggle }: FastSwitchProps) {
  const on = effective !== "off";
  const canChange = !disabled && fastCanChange(supported, effective);
  return (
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
      <Zap size={17} strokeWidth={2.2} fill={on ? "currentColor" : "none"} aria-hidden="true" />
    </button>
  );
}
