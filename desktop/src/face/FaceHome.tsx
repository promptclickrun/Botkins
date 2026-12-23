// Face Home: a full-window portrait of the person's team (spec pages 4, 24 and 26).
//
// Each bot is a band in its own color, with its name, one short state and its face. Pressing a band
// opens that bot's Main chat; holding it for 460 ms, right-clicking it, or Shift+Enter opens its
// profile instead. The roster keeps the person's order whatever the window's shape (shared/face's
// rosterPlan), and arrow keys walk the same single list.
//
// A face in view blinks and makes one small movement for what its bot is doing (shared/faceMoves);
// one that is off screen, behind a window or under a sheet has no timer at all. Every band of a long
// roster stays in the page, so arrow keys, find and screen readers reach all of it in order, but only
// the ones near the window hold a drawing. The face under the pointer or keyboard focus wakes from a
// doze and glances toward the pointer.

import { Menu } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { BotAvatar } from "../Avatar";
import type { AvatarState } from "../botkins";
import { FACE_MOTION, nameSize, rosterPlan, type FaceColors, type FaceStatus, type RosterPlan, wordEms } from "../shared/face";
import { faceBusy, SMILE_MS } from "../shared/faceMoves";
import { bandInk } from "../shared/faceTokens";
import { flying, motionAllowed } from "./faceMotion";
import { useFaceMotion } from "./useFaceMotion";
import type { Bot } from "../types";

export type FaceEntry = { bot: Bot; colors: FaceColors; status: FaceStatus; pose: AvatarState };

type Size = { w: number; h: number };

/** Bands that hold a drawing before the window has said which ones are near it. */
const FIRST = 12;
/** Where Home was scrolled when it was last left, so a chat's way back lands on the same band. */
let left = 0;

export default function FaceHome({ entries, open, profile, menu, focusBot, focusKey }: {
  /** The roster in the person's order; the first is the primary. */
  entries: FaceEntry[];
  /** Opens the bot's Main chat. `band` and `face` are where the handoff starts. */
  open: (bot: Bot, band: HTMLElement, face: HTMLElement) => void;
  /** Opens the bot's profile from its face. */
  profile: (bot: Bot, face: HTMLElement) => void;
  menu: (trigger: HTMLElement) => void;
  /** The band to focus on arrival, such as the bot whose chat was just left. */
  focusBot?: string;
  /** Changes each time focus should go back to `focusBot`, even for the same bot. */
  focusKey?: number;
}) {
  const root = useRef<HTMLElement>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setSize((s) => (Math.abs(s.w - r.width) < 1 && Math.abs(s.h - r.height) < 1 ? s : { w: r.width, h: r.height }));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The roster rises in, in order, when Home opens on its own; a return flight brings it back instead.
  const [arriving, setArriving] = useState(() => motionAllowed() && !flying());
  useEffect(() => {
    if (!arriving) return;
    const timer = window.setTimeout(() => setArriving(false), 900);
    return () => window.clearTimeout(timer);
  }, []);

  // Out of the front window or under a sheet, whatever was still sliding into place is there.
  const front = useFaceMotion(root);
  useLayoutEffect(() => {
    const el = root.current;
    if (!front || !el) return;
    return () => {
      for (const animation of el.getAnimations({ subtree: true })) if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish();
    };
  }, [front]);

  const ids = useMemo(() => entries.map((e) => e.bot.id), [entries]);
  const plan: RosterPlan = useMemo(() => rosterPlan(ids, size.w || 1200, size.h || 800), [ids.join("\n"), size.w, size.h]);
  const byId = useMemo(() => new Map(entries.map((e) => [e.bot.id, e])), [entries]);

  // Back where it was, before the return flight looks for its band.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !size.h) return;
    el.scrollTop = left;
    return () => {
      left = el.scrollTop;
    };
  }, [!size.h]);

  // Return focus to the band of the bot whose chat was just left.
  useLayoutEffect(() => {
    if (!focusBot || !size.h) return;
    const band = root.current?.querySelector<HTMLElement>(`[data-face-band="${CSS.escape(focusBot)}"]`);
    band?.focus({ preventScroll: true });
    band?.scrollIntoView({ block: "nearest" });
  }, [focusBot, focusKey, !size.h]);

  // The bands within a window's height of being seen.
  const [near, setNear] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const el = root.current;
    if (!el || !plan.scrolls) return setNear(null);
    const seen = new Set<string>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.faceBand!;
        if (entry.isIntersecting) seen.add(id);
        else seen.delete(id);
      }
      setNear(new Set(seen));
    }, { root: el, rootMargin: "100% 0px" });
    for (const band of el.querySelectorAll("[data-face-band]")) observer.observe(band);
    return () => observer.disconnect();
  }, [plan]);

  // One rAF-coalesced pointer listener moves the glance of the band under the pointer.
  const glance = useRef<{ frame: number; band: HTMLElement | null; x: number; y: number }>({ frame: 0, band: null, x: 0, y: 0 });
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== "mouse" || !motionAllowed()) return;
    const band = (event.target as HTMLElement).closest<HTMLElement>("[data-face-band]");
    const g = glance.current;
    if (g.band && g.band !== band) g.band.style.removeProperty("--gx"), g.band.style.removeProperty("--gy");
    g.band = band;
    g.x = event.clientX;
    g.y = event.clientY;
    if (g.frame || !band) return;
    g.frame = requestAnimationFrame(() => {
      g.frame = 0;
      if (!g.band) return;
      const r = g.band.getBoundingClientRect();
      const gx = Math.max(-1, Math.min(1, ((g.x - r.left) / r.width) * 2 - 1));
      const gy = Math.max(-1, Math.min(1, ((g.y - r.top) / r.height) * 2 - 1));
      g.band.style.setProperty("--gx", gx.toFixed(3));
      g.band.style.setProperty("--gy", gy.toFixed(3));
    });
  };
  const onPointerLeave = () => {
    const g = glance.current;
    if (g.frame) cancelAnimationFrame(g.frame);
    g.frame = 0;
    g.band?.style.removeProperty("--gx");
    g.band?.style.removeProperty("--gy");
    g.band = null;
  };

  const move = (from: string, by: number) => {
    const at = ids.indexOf(from);
    const next = ids[Math.max(0, Math.min(ids.length - 1, at + by))];
    root.current?.querySelector<HTMLElement>(`[data-face-band="${CSS.escape(next)}"]`)?.focus();
  };

  const shortSide = (grow: number, count: number, total: number) => {
    // An estimate of a band's short side for its type size; CSS handles the rest.
    if (!size.w) return 200;
    const along = plan.axis === "rows" ? size.h : size.w;
    const across = plan.axis === "rows" ? size.w : size.h;
    const main = plan.scrolls ? Math.max(along / Math.max(1, plan.groups.length), 160) : (along * grow) / total;
    return Math.min(main, across / count);
  };
  const totalGrow = plan.groups.reduce((sum, g) => sum + g.grow, 0) || 1;

  return (
    <section ref={root} className={"face-home kind-" + plan.kind + (plan.scrolls ? " scrolls" : "") + (arriving ? " arriving" : "")} data-face-roster
      aria-label="Your bots" onPointerMove={onPointerMove} onPointerLeave={onPointerLeave}>
      <h1 className="visually-hidden">Home</h1>
      <div className="face-roster" role="list" style={{ flexDirection: plan.axis === "rows" ? "column" : "row" } as CSSProperties}>
        {plan.groups.map((group, gi) => (
          <div key={group.ids.join("|")} className="face-group" role="none"
            style={{ flexGrow: group.grow, flexDirection: plan.axis === "rows" ? "row" : "column" } as CSSProperties}>
            {group.ids.map((id) => {
              const entry = byId.get(id)!;
              const primary = gi === 0 && id === ids[0] && ids.length > 1;
              return (
                <FaceBand key={id} entry={entry} drawn={!plan.scrolls || (near ? near.has(id) : ids.indexOf(id) < FIRST)} primary={primary || ids.length === 1} index={ids.indexOf(id)}
                  name={nameSize(shortSide(group.grow, group.ids.length, totalGrow), primary || ids.length === 1)}
                  open={open} profile={profile} move={move} />
              );
            })}
          </div>
        ))}
      </div>
      {entries[0] && (
        <button type="button" className="face-menu-trigger" aria-label="Menu" title="Menu" aria-haspopup="dialog"
          style={{ "--band-ink": entries[0].colors.ink, "--band-ink-more": bandInk(entries[0].colors, true) } as CSSProperties}
          onClick={(e) => menu(e.currentTarget)}>
          <Menu size={22} aria-hidden="true" />
        </button>
      )}
    </section>
  );
}

/** What the face shows: a brief smile when its bot finishes while it is being watched, else its state. */
function usePose(pose: AvatarState, watched: boolean): AvatarState {
  const [was, setWas] = useState(pose);
  const [smiling, setSmiling] = useState(false);
  if (was !== pose) {
    setWas(pose);
    setSmiling(watched && faceBusy(was) && pose === "idle");
  } else if (smiling && !watched) setSmiling(false);
  useEffect(() => {
    if (!smiling) return;
    const timer = window.setTimeout(() => setSmiling(false), SMILE_MS);
    return () => window.clearTimeout(timer);
  }, [smiling]);
  return smiling ? "completed" : pose;
}

const FaceBand = memo(function FaceBand({ entry, drawn, primary, index, name, open, profile, move }: {
  entry: FaceEntry;
  /** Near enough to the window to hold a drawing. */
  drawn: boolean;
  primary: boolean;
  index: number;
  name: number;
  open: (bot: Bot, band: HTMLElement, face: HTMLElement) => void;
  profile: (bot: Bot, face: HTMLElement) => void;
  move: (from: string, by: number) => void;
}) {
  const { bot, colors, status, pose } = entry;
  const band = useRef<HTMLButtonElement>(null);
  const face = useRef<HTMLSpanElement>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const [alive, setAlive] = useState(false);
  const moves = useFaceMotion(face, drawn);
  const shown = usePose(pose, moves);
  // The pointer whose press was a hold or a drag, not a tap: the click that ends it opens nothing.
  // That click may never come (the release can land on the profile), so it is told by its pointer,
  // and a click from the keyboard, which has none, always opens the chat.
  const spent = useRef<number | null>(null);

  const cancelHold = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
    band.current?.removeAttribute("data-holding");
  };
  useEffect(() => cancelHold, []);

  const showProfile = () => {
    if (face.current) profile(bot, face.current);
  };
  const start = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    cancelHold();
    spent.current = null;
    const pointer = event.pointerId;
    band.current?.setAttribute("data-holding", "");
    hold.current = {
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        cancelHold();
        spent.current = pointer;
        navigator.vibrate?.(8);
        showProfile();
      }, FACE_MOTION.hold),
    };
  };
  const track = (event: PointerEvent<HTMLButtonElement>) => {
    const h = hold.current;
    if (h && Math.hypot(event.clientX - h.x, event.clientY - h.y) > FACE_MOTION.slop) {
      spent.current = event.pointerId;
      cancelHold();
    }
  };
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    const ended = spent.current;
    spent.current = null;
    cancelHold();
    if (ended !== null && (event.nativeEvent as globalThis.PointerEvent).pointerId === ended) return;
    if (band.current && face.current) open(bot, band.current, face.current);
  };
  const key = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === "Enter" && event.shiftKey) || event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      showProfile();
    } else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      move(bot.id, 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      move(bot.id, -1);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      move(bot.id, event.key === "Home" ? -1e6 : 1e6);
    }
  };

  return (
    <div role="listitem" className="face-cell" style={{ "--i": Math.min(index, FIRST) } as CSSProperties}>
    <button ref={band} type="button" className={"face-band tone-" + status.tone + (primary ? " hero" : "")}
      data-face-band={bot.id}
      aria-label={[bot.name, bot.role, status.label].filter(Boolean).join(", ")}
      aria-description="Opens Main chat. Hold, or press Shift+Enter, for the profile."
      aria-keyshortcuts="Shift+Enter"
      style={{ "--band": colors.fill, "--band-ink": colors.ink, "--band-ink-more": bandInk(colors, true), "--band-soft": colors.soft, "--name-size": name + "px", "--name-ems": wordEms(bot.name) } as CSSProperties}
      onPointerDown={start} onPointerMove={track} onPointerUp={cancelHold} onPointerCancel={cancelHold}
      onPointerEnter={() => setAlive(true)} onPointerLeave={() => { cancelHold(); setAlive(false); }}
      onFocus={() => setAlive(true)} onBlur={() => setAlive(false)}
      onClick={click} onKeyDown={key}
      onContextMenu={(e) => {
        e.preventDefault();
        cancelHold();
        showProfile();
      }}>
      <span className="face-band-light" aria-hidden="true" />
      <span className="face-art" ref={face} data-face-art aria-hidden="true">
        {drawn && <BotAvatar bot={bot} state={alive && shown === "sleeping" ? "idle" : shown} size={primary ? 360 : 220} calm={moves} />}
      </span>
      <span className="face-words">
        <span className="face-name">{bot.name}</span>
        <span className="face-state">{status.tone === "needs" && <i aria-hidden="true" />}{status.label}</span>
      </span>
      <span className="face-hold" aria-hidden="true" />
    </button>
    </div>
  );
});
