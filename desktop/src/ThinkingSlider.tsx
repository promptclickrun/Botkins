import { createContext, useContext, useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { Zap } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { hasHead } from "./botkins";
import { useFaces } from "./downloadedFaces";
import { effortLabel } from "./providers";
import { IDLE_MS, sceneSpeed, thinkingStyleOf, type ThinkingStyle } from "./shared/thinkingScene";
import { fastCanChange, heatOf, isOff, moodAt, scrub, shortEffort, sliderIndex, SLIDER, stopAt, stopX } from "./thinking";
import { paintScene } from "./thinkingCanvas";
import type { Appearance, Bot, FastMode } from "./types";
import { observeVisibleAnimation } from "./visibleAnimation";

export const ThinkingAppearance = createContext<Pick<Appearance, "thinkingStyle" | "avatarAnimations">>({});

// An intersecting picker can still be underneath another sheet. Only watch for
// changes to the dialog stack while the track is on screen and motion is on.
function watchScene(element: HTMLElement, change: (running: boolean) => void) {
  const selector = 'dialog, [aria-modal="true"]';
  const check = () => {
    const sheet = Array.from(document.querySelectorAll('dialog:modal, [aria-modal="true"]')).at(-1);
    change(!element.closest("[inert]") && (!sheet || sheet.contains(element)));
  };
  const containsSheet = (node: Node) => node instanceof Element && (node.matches(selector) || node.querySelector(selector));
  const sheets = new MutationObserver((records) => {
    if (records.some((r) => r.type === "attributes" || [...r.addedNodes, ...r.removedNodes].some(containsSheet))) check();
  });
  const unwatch = observeVisibleAnimation(element, (state) => {
    if (state === "running") {
      sheets.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open", "inert", "aria-modal"], childList: true });
      check();
    } else {
      sheets.disconnect();
      change(false);
    }
  });
  return () => { sheets.disconnect(); unwatch?.(); };
}

type SliderProps = {
  levels: readonly string[];
  value: string;
  defaultEffort?: string;
  bot?: Pick<Bot, "id" | "look">;
  disabled?: boolean;
  label?: string;
  preview?: ThinkingStyle;
  onChange: (effort: string) => void;
};

export function ThinkingSlider({ levels, value, defaultEffort, bot, disabled = false, label = "Thinking level", preview, onChange }: SliderProps) {
  const appearance = useContext(ThinkingAppearance);
  useFaces();
  const style = preview ?? thinkingStyleOf(appearance.thinkingStyle);
  const count = levels.length;
  const enabled = !disabled && count > 0 && appearance.avatarAnimations !== false;
  const index = sliderIndex(levels, value, defaultEffort);
  const target = heatOf(index, count);
  const track = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<number | null>(null);
  const motion = useRef({ position: target, target, tilt: 0, velocity: 0, phase: 0, sparkle: 1, movedAt: 0, paint: () => {} });

  useLayoutEffect(() => {
    const element = track.current, thumb = knob.current, picture = canvas.current;
    const c = picture?.getContext("2d");
    if (!element || !thumb || !picture || !c) return;
    const m = motion.current;
    let width = 0, height = 0, running = false, last = 0, frame = 0, timer = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      last = 0;
    };
    function draw() {
      if (!width || !height || !c || !thumb) return;
      const position = Math.max(0, Math.min(m.position, 1));
      const x = stopX(position * (count - 1), count, width);
      thumb.style.transform = `translate(-50%, -50%) translateX(${x}px) rotate(${m.tilt}deg)`;
      thumb.style.setProperty("--gaze", `${(position - 0.5) * 3.8}px`);
      paintScene(c, width, height, style, count, position, m.phase, m.sparkle);
    }
    function tick(now: number) {
      const dt = last ? Math.min(0.06, Math.max(0, now - last) / 1000) : 0;
      last = now;
      m.phase += dt * sceneSpeed(style, m.position);
      m.sparkle = Math.min(1, m.sparkle + dt / 0.42);
      m.tilt *= Math.exp(-dt * 13);
      if (pointer.current === null) {
        // Short integration steps keep the spring stable after an idle frame.
        for (let left = dt; left > 0; left -= 0.008) {
          const step = Math.min(0.008, left);
          m.velocity += ((m.target - m.position) * 385 - m.velocity * 32) * step;
          m.position += m.velocity * step;
        }
        if (Math.abs(m.velocity) + Math.abs(m.position - m.target) < 0.001) {
          m.position = m.target;
          m.velocity = 0;
        }
      }
      draw();
      const moving = Math.abs(m.tilt) > 0.01 || m.sparkle < 1 || (pointer.current === null && m.position !== m.target);
      if (moving) frame = requestAnimationFrame(tick);
      else timer = window.setTimeout(() => { frame = requestAnimationFrame(tick); }, IDLE_MS);
    }
    m.paint = () => {
      stop();
      if (!running) {
        m.velocity = m.tilt = 0;
        m.sparkle = 1;
        if (pointer.current === null) m.position = m.target;
      }
      draw();
      if (running) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    const measure = () => {
      width = element.clientWidth;
      height = element.clientHeight;
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      picture.width = Math.round(width * scale);
      picture.height = Math.round(height * scale);
      c.setTransform(scale, 0, 0, scale, 0, 0);
      m.paint();
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    const unwatch = enabled ? watchScene(element, (next) => {
      if (running === next) return;
      running = next;
      m.paint();
    }) : undefined;
    return () => {
      resize.disconnect();
      unwatch?.();
      stop();
      m.paint = () => {};
    };
  }, [style, enabled, count]);

  useLayoutEffect(() => {
    const m = motion.current;
    if (target !== m.target) m.sparkle = 0;
    m.target = target;
    m.paint();
  }, [target]);

  function pick(i: number) {
    if (!disabled && levels[i] !== undefined && levels[i] !== value) onChange(levels[i]);
  }
  function keys(e: KeyboardEvent) {
    const next = { ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1, Home: 0, End: count - 1 }[e.key];
    if (disabled || next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    pick(next);
  }
  function drag(e: PointerEvent<HTMLDivElement>) {
    if (disabled || e.pointerId !== pointer.current || count < 2) return;
    const box = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - box.left;
    const m = motion.current;
    const position = scrub(x, box.width);
    const speed = m.movedAt ? (position - m.position) * box.width / Math.max(4, e.timeStamp - m.movedAt) : 0;
    m.tilt = Math.max(-10, Math.min(10, speed * 12));
    m.movedAt = e.timeStamp;
    m.velocity = 0;
    m.position = position;
    m.paint();
    const next = stopAt(x, count, box.width);
    if (next !== index) pick(next);
  }
  function finish(e: PointerEvent<HTMLDivElement>) {
    if (pointer.current !== e.pointerId) return;
    pointer.current = null;
    motion.current.movedAt = 0;
    motion.current.paint();
  }
  if (!count) return null;
  const level = levels[index];
  return (
    <div className={"ts-wrap" + (disabled ? " is-disabled" : "")}>
      <div ref={track} className="ts-track" role="slider" aria-label={label} tabIndex={disabled ? -1 : 0}
        aria-valuemin={0} aria-valuemax={count - 1} aria-valuenow={index} aria-valuetext={effortLabel(level)}
        aria-disabled={disabled} onKeyDown={keys}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          pointer.current = e.pointerId;
          drag(e);
        }}
        onPointerMove={drag} onPointerUp={(e) => { drag(e); finish(e); }} onPointerCancel={finish} onLostPointerCapture={finish}>
        <canvas ref={canvas} aria-hidden="true" />
        <div className="ts-knob" ref={knob} aria-hidden="true">
          {appearance.avatarAnimations !== false && bot?.look && hasHead(bot.look.head) && (
            <BotAvatar bot={bot} state={moodAt(target, isOff(level))} size={SLIDER.face} badge={false} />
          )}
        </div>
      </div>
      <div className="ts-stops">
        {levels.map((s, i) => (
          <button key={s} type="button" tabIndex={-1} disabled={disabled} aria-label={effortLabel(s)} aria-pressed={i === index}
            className={"ts-stop" + (i === index ? " is-selected" : "")} onClick={() => { pick(i); track.current?.focus({ preventScroll: true }); }}>
            {shortEffort(s)}
          </button>
        ))}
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
