import { useFaces } from "./downloadedFaces";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { type AvatarState, botkinArt, botkinFace, clipDuration, colorOf, lookKey, lookOf } from "./botkins";
import { type FxPrimitive, isWorkingState, NEUTRAL_POSE, sampleAvatarFrame, STATE_META, typingDotSize } from "./avatarEngine";
import { IDLE_SLEEP_MS } from "../desktop/link/avatar-activity.mjs";
import { observeVisibleAnimation } from "./visibleAnimation";
import type { BotLook } from "./types";
import "./agents.css";

export { activityLabel, botActivity, chatActivity, type AvatarState } from "./botkins";

const AvatarAnimationSetting = createContext(true);
const blink = [[0, 1], [0.92, 1], [0.94, 0.09], [0.946, 0.09], [0.97, 1], [1, 1]].map(([offset, scale]) => ({
  offset, transform: `scaleY(${scale})`, easing: "ease-in-out",
}));

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function renderFxMarkup(items: readonly FxPrimitive[]): string {
  if (!items.length) return "";
  let out = "";
  for (const item of items) {
    if (item.opacity <= 0.01) continue;
    if (item.kind === "path") {
      out += `<path d="${item.d}" fill="${item.fill ?? "none"}"`
        + (item.stroke ? ` stroke="${item.stroke}"` : "")
        + (item.strokeWidth ? ` stroke-width="${item.strokeWidth}"` : "")
        + (item.dash ? ` stroke-dasharray="${item.dash}"` : "")
        + (item.lineCap ? ` stroke-linecap="${item.lineCap}" stroke-linejoin="round"` : "")
        + ` opacity="${item.opacity}"/>`;
    } else if (item.kind === "circle") {
      out += `<circle cx="${item.cx}" cy="${item.cy}" r="${item.r}" fill="${item.fill ?? "none"}"`
        + (item.stroke ? ` stroke="${item.stroke}"` : "")
        + (item.strokeWidth ? ` stroke-width="${item.strokeWidth}"` : "")
        + ` opacity="${item.opacity}"/>`;
    } else if (item.kind === "text") {
      const transform = item.rot ? ` transform="rotate(${item.rot} ${item.x} ${item.y})"` : "";
      out += `<text x="${item.x}" y="${item.y}" fill="${item.fill}" font-size="${item.fontSize}" font-weight="800" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" text-anchor="middle" dominant-baseline="central" opacity="${item.opacity}"${transform}>${escapeXml(item.text)}</text>`;
    }
  }
  return out;
}

/** One desktop-wide setting for every Botkin drawn in the window. */
export function AvatarAnimations({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <AvatarAnimationSetting.Provider value={enabled}>{children}</AvatarAnimationSetting.Provider>;
}

/** Whether the person left animations on (Settings › Appearance). */
export const useAvatarAnimations = () => useContext(AvatarAnimationSetting);

export type BotAvatarProps = {
  /** A bot (its saved look, or its default character), or a look by itself. */
  bot?: { id?: string; look?: BotLook };
  look?: BotLook;
  /** What the bot is doing; the Botkin acts it out. */
  state?: AvatarState;
  /** Width and height in CSS pixels. */
  size?: number;
  /**
   * Moving or still; still unless asked. The agent you're with moves; lists hold still (the owner's
   * rule, 2026-11-24, the phone's too): only its profile, its chat's header, its chat's details
   * panel, the live line while a turn runs and live voice pass it. Everything else (Home, the side
   * bar, Chats, routines, tasks, pickers, message rows) holds its state's pose.
   */
  animated?: boolean;
  /** Kept so older callers compile; corner badges have been removed. */
  badge?: boolean;
  /** Set to expose the avatar to assistive tech; otherwise it is decorative. */
  label?: string;
};

/** The kit's still shell and expression move together around its pivot with depth-sorted 3D FX. */
export const BotAvatar = memo(function BotAvatar({ bot, look: given, state = "idle", size = 52, animated, label }: BotAvatarProps) {
  const installed = useFaces();
  const look = given ?? lookOf(bot ?? {});
  const animationsOn = useContext(AvatarAnimationSetting);
  const moving = useContext(AvatarAnimationSetting) && animated === true;
  const working = isWorkingState(state);
  const dots = working ? typingDotSize(size) : null;
  const meta = STATE_META[state] ?? STATE_META.idle;
  const drawing = lookKey(look) + (installed.has(look.head) ? "|installed" : "");
  const art = useMemo(() => botkinArt(look), [drawing]);
  const face = useMemo(() => botkinFace(look, state), [drawing, state]);
  const accent = useMemo(() => colorOf({ look }), [drawing]);
  const head = useRef<HTMLSpanElement>(null);
  const faceRef = useRef<SVGSVGElement>(null);
  const backFxRef = useRef<SVGSVGElement>(null);
  const frontFxRef = useRef<SVGSVGElement>(null);
  const blushRef = useRef<SVGGElement>(null);

  useLayoutEffect(() => {
    const body = head.current;
    if (!body) return;
    const clearVisuals = () => {
      body.style.transform = "";
      if (backFxRef.current) backFxRef.current.innerHTML = "";
      if (frontFxRef.current) frontFxRef.current.innerHTML = "";
      if (blushRef.current) blushRef.current.setAttribute("opacity", "0");
      const eyeGroup = faceRef.current?.querySelector<SVGGElement>('[data-layer="eyes"]');
      if (eyeGroup) eyeGroup.removeAttribute("transform");
    };
    if (!moving) {
      clearVisuals();
      return;
    }

    let rafId = 0;
    let blinkTracks: Animation[] = [];
    let running = false;
    let elapsed = 0;
    let lastNow = 0;

    const applyFrame = (ms: number, reduced = false) => {
      const frame = sampleAvatarFrame(state, ms, { accent, seed: face.seed, reducedMotion: reduced });
      const { pose } = frame;
      body.style.transform =
        `translate(${(pose.tx / 256) * 100}%, ${(pose.ty / 256) * 100}%) `
        + `rotate(${pose.rot.toFixed(2)}deg) `
        + `scale(${pose.scaleX.toFixed(4)}, ${pose.scaleY.toFixed(4)})`;

      // Living gaze & subtle 3D parallax on the eyes layer.
      const eyeGroup = faceRef.current?.querySelector<SVGGElement>('[data-layer="eyes"]');
      if (eyeGroup) {
        const cx = (face.eyeAnchors.left + face.eyeAnchors.right) * 0.5;
        const cy = face.eyeAnchors.y;
        const hasScale = Math.abs(pose.eyeScaleX - 1) > 0.002 || Math.abs(pose.eyeScaleY - 1) > 0.002;
        if (Math.abs(pose.eyeX) > 0.05 || Math.abs(pose.eyeY) > 0.05 || hasScale) {
          eyeGroup.setAttribute(
            "transform",
            hasScale
              ? `translate(${(pose.eyeX + cx).toFixed(2)} ${(pose.eyeY + cy).toFixed(2)}) scale(${pose.eyeScaleX.toFixed(3)} ${pose.eyeScaleY.toFixed(3)}) translate(${(-cx).toFixed(2)} ${(-cy).toFixed(2)})`
              : `translate(${pose.eyeX.toFixed(2)} ${pose.eyeY.toFixed(2)})`,
          );
        } else {
          eyeGroup.removeAttribute("transform");
        }
      }

      if (blushRef.current) {
        blushRef.current.setAttribute("opacity", pose.blush > 0.01 ? pose.blush.toFixed(3) : "0");
      }

      if (backFxRef.current) backFxRef.current.innerHTML = renderFxMarkup(frame.back);
      if (frontFxRef.current) frontFxRef.current.innerHTML = renderFxMarkup(frame.front);
      return frame;
    };

    const stopRaf = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      running = false;
    };

    const stopBlinks = () => {
      for (const track of blinkTracks) track.cancel();
      blinkTracks = [];
    };

    const startBlinks = () => {
      if (blinkTracks.length) {
        for (const track of blinkTracks) if (track.playState === "paused") track.play();
        return;
      }
      for (const eye of body.querySelectorAll('[data-layer="eyes"] ellipse')) {
        blinkTracks.push(eye.animate(blink, { duration: face.blinkDuration, delay: face.blinkDelay, iterations: Infinity }));
      }
    };

    const tick = (now: number) => {
      if (!running) return;
      if (lastNow > 0) elapsed += Math.min(64, Math.max(0, now - lastNow));
      lastNow = now;
      const frame = applyFrame(elapsed);
      if (frame.settled) {
        // One-shot outcome/reaction completed its choreography; hold settled pose at 0% CPU.
        stopRaf();
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    const startRaf = () => {
      if (running) return;
      const initial = applyFrame(elapsed);
      if (initial.settled) return;
      running = true;
      lastNow = performance.now();
      rafId = requestAnimationFrame(tick);
    };

    const unobserve = observeVisibleAnimation(body.parentElement, (playback) => {
      if (playback === "reduced") {
        stopRaf();
        stopBlinks();
        clearVisuals();
      } else if (playback === "paused") {
        stopRaf();
        for (const track of blinkTracks) if (track.playState === "running") track.pause();
      } else {
        startBlinks();
        startRaf();
      }
    });

    return () => {
      unobserve?.();
      stopRaf();
      stopBlinks();
      clearVisuals();
    };
  }, [moving, state, face, accent]);

  const { left, right, y } = face.eyeAnchors;
  const idleTransform = `translate(${NEUTRAL_POSE.tx}%, ${NEUTRAL_POSE.ty}%)`;

  return (
    <span
      className="bot-avatar"
      data-state={state}
      data-moving={moving || undefined}
      style={{ "--avatar-size": `${size}px` } as CSSProperties}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : "true"}
    >
      <span className="botkin-stage">
        {moving && <svg className="botkin-fx botkin-fx-back" ref={backFxRef} viewBox="0 0 256 256" aria-hidden="true" />}
        <span className="botkin-head" ref={head} style={{ transform: idleTransform }}>
          <img className="botkin-art" ref={art} alt="" draggable={false} />
          <svg className="botkin-face" ref={faceRef} viewBox="0 0 256 256" aria-hidden="true">
            <g dangerouslySetInnerHTML={{ __html: face.expression }} />
            <g transform={face.placement} ref={blushRef} opacity="0">
              <ellipse cx={left - 13} cy={y + 18} rx="12" ry="7.5" fill="#F2728C" />
              <ellipse cx={right + 13} cy={y + 18} rx="12" ry="7.5" fill="#F2728C" />
            </g>
          </svg>
        </span>
        {moving && <svg className="botkin-fx botkin-fx-front" ref={frontFxRef} viewBox="0 0 256 256" aria-hidden="true" />}
      </span>
      {dots && (
        <span
          className={`botkin-typing${!animationsOn ? " static" : ""}`}
          style={{
            "--dot-size": `${dots.dot}px`,
            "--dot-gap": `${dots.gap}px`,
            color: meta.fxPrimary,
          } as CSSProperties}
          aria-hidden="true"
        >
          <span className="botkin-typing-dot" />
          <span className="botkin-typing-dot" />
          <span className="botkin-typing-dot" />
        </span>
      )}
    </span>
  );
});

/**
 * Shows an outcome for a moment after work ends: the Botkin's Completed (or Error) clip, then idle
 * (or "sleeping" when a chat has been quiet for 15+ minutes, or "listening" while composing).
 * `activity` is what the bot is doing now; `failed` says how the work that just ended went.
 */
export function useOutcome(
  activity: AvatarState,
  failed = false,
  opts?: { idleSince?: number; composerTyping?: boolean },
): AvatarState {
  const [shown, setShown] = useState<{ after: AvatarState; outcome: AvatarState | null }>({ after: activity, outcome: null });
  if (shown.after !== activity) {
    const worked = isWorkingState(shown.after) || shown.after === "talking";
    setShown({ after: activity, outcome: activity === "idle" && worked ? (failed ? "error" : "completed") : null });
  }
  const outcome = shown.outcome;
  useEffect(() => {
    if (!outcome) return;
    const timer = setTimeout(() => setShown((s) => ({ ...s, outcome: null })), clipDuration(outcome) + 1800);
    return () => clearTimeout(timer);
  }, [outcome, shown.after]);

  const idleSince = opts?.idleSince;
  const [sleepTick, setSleepTick] = useState(0);
  useEffect(() => {
    if (activity !== "idle" || outcome || !idleSince) return;
    const remaining = IDLE_SLEEP_MS - (Date.now() - idleSince);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setSleepTick((n) => n + 1), remaining + 250);
    return () => clearTimeout(timer);
  }, [activity, outcome, idleSince, sleepTick]);

  if (activity !== "idle") return activity;
  if (outcome) return outcome;
  if (opts?.composerTyping) return "listening";
  if (idleSince && Date.now() - idleSince >= IDLE_SLEEP_MS) return "sleeping";
  return "idle";
}
