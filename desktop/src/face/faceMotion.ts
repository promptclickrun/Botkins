// The choreographed handoff between Home and a bot's Main chat (spec pages 37 and 38).
//
// One movement explains one consequence. Opening a face: the pressed band expands to the window,
// the other bands leave toward their nearest edge, the band settles into the chat's ambient wash and
// a single proxy of the face travels a curved path to the header, where the live avatar takes over.
// Returning reverses it to the exact roster anchor. Every flight is interruptible: a new one starts
// from the proxy's presentation bounds, never from where the old one meant to end.
//
// The flight is drawn on a detached overlay of cloned, inert nodes, so React can swap Home for the
// chat underneath without waiting and nothing in the overlay is focusable or announced. Nothing
// runs while the window is hidden, and with Reduce Motion the screens simply crossfade (face.css).

import { FACE_MOTION } from "../shared/face";

type Box = { x: number; y: number; w: number; h: number };
const boxOf = (r: DOMRect | Box): Box => ("w" in r ? r : { x: r.left, y: r.top, w: r.width, h: r.height });

/** Elements a flight hides until its proxy lands, and the overlay it draws on. */
type Flight = { layer: HTMLElement; proxy: HTMLElement | null; sheet: HTMLElement | null; hidden: Set<HTMLElement>; tinted: Set<HTMLElement>; animations: Animation[]; timers: number[] };
let active: Flight | null = null;

/** Whether a handoff is drawing right now; Home skips its own entrance while one lands on it. */
export const flying = () => active !== null;

export function motionAllowed(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (document.visibilityState !== "visible") return false;
  return !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** What a stopped flight had on screen: its face, and the color that was growing or shrinking. */
type Sample = { face: Box; clip?: string; color?: string };

/**
 * Ends the flight in progress and settles every element to its true state. Returns what it was
 * showing at that instant, so the next flight can continue from there.
 */
export function interruptFlight(): Sample | null {
  const flight = active;
  if (!flight) return null;
  active = null;
  const at = flight.proxy ? boxOf(flight.proxy.getBoundingClientRect()) : null;
  const sheet = flight.sheet && getComputedStyle(flight.sheet);
  const sample = at && at.w > 0 ? { face: at, ...(sheet && { clip: sheet.clipPath, color: sheet.backgroundColor }) } : null;
  for (const timer of flight.timers) window.clearTimeout(timer);
  for (const animation of flight.animations) animation.cancel();
  restore(flight);
  return sample;
}

function begin(): Flight {
  const layer = document.createElement("div");
  layer.className = "face-flight";
  layer.setAttribute("aria-hidden", "true");
  layer.inert = true;
  document.body.appendChild(layer);
  const flight: Flight = { layer, proxy: null, sheet: null, hidden: new Set(), tinted: new Set(), animations: [], timers: [] };
  active = flight;
  document.addEventListener("visibilitychange", whenHidden);
  return flight;
}

/** A window that goes away takes the flight with it: coming back shows where it was going. */
function whenHidden() {
  if (document.visibilityState !== "visible") interruptFlight();
}

function show(flight: Flight) {
  for (const el of flight.hidden) {
    el.style.removeProperty("visibility");
    el.removeAttribute("data-motion-held");
  }
  flight.hidden.clear();
}

function restore(flight: Flight) {
  document.removeEventListener("visibilitychange", whenHidden);
  show(flight);
  for (const el of flight.tinted) el.style.removeProperty("background-color");
  flight.layer.remove();
}

function finish(flight: Flight) {
  if (active !== flight) return;
  active = null;
  restore(flight);
}

/** Colors the gaps behind returning bands for the length of the flight. */
function tint(flight: Flight, el: HTMLElement, color: string) {
  el.style.backgroundColor = color;
  flight.tinted.add(el);
}

function hide(flight: Flight, el: HTMLElement | null | undefined) {
  if (!el) return;
  el.style.visibility = "hidden";
  // The proxy stands in for it, so the face underneath doesn't move either (visibleAnimation.ts).
  el.setAttribute("data-motion-held", "");
  flight.hidden.add(el);
}

function track(flight: Flight, animation: Animation) {
  flight.animations.push(animation);
  return animation;
}

/**
 * A still, inert copy of an avatar at `from`. Only one proxy flies at a time. A proxy that grows is
 * made at its final size from the larger face and flown with `arcInto`, so it is never a small
 * drawing scaled up.
 */
function makeProxy(flight: Flight, source: Element, from: Box): HTMLElement {
  const proxy = document.createElement("div");
  proxy.className = "face-proxy";
  Object.assign(proxy.style, { left: from.x + "px", top: from.y + "px", width: from.w + "px", height: from.h + "px" });
  const copy = source.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  copy.style.removeProperty("visibility");
  proxy.appendChild(copy);
  flight.layer.appendChild(proxy);
  flight.proxy = proxy;
  return proxy;
}

/** Keyframes along a gentle arc from `from` to `to`, scaling the proxy rather than reflowing it. */
function arc(from: Box, to: Box, lift: number): Keyframe[] {
  const s = to.w / Math.max(1, from.w);
  const dx = to.x - from.x, dy = to.y - from.y;
  const mid = { x: dx * 0.55, y: dy * 0.5 - lift, s: 1 + (s - 1) * 0.6 };
  return [
    { transform: "translate(0px, 0px) scale(1)" },
    { transform: `translate(${mid.x}px, ${mid.y}px) scale(${mid.s})`, offset: 0.55 },
    { transform: `translate(${dx}px, ${dy}px) scale(${s})` },
  ];
}

/** Keyframes for a proxy already laid out at `to` that starts where `from` is. */
function arcInto(from: Box, to: Box, lift: number): Keyframe[] {
  const s = from.w / Math.max(1, to.w);
  const dx = from.x - to.x, dy = from.y - to.y;
  return [
    { transform: `translate(${dx}px, ${dy}px) scale(${s})` },
    { transform: `translate(${dx * 0.45}px, ${dy * 0.5 - lift}px) scale(${s + (1 - s) * 0.4})`, offset: 0.45 },
    { transform: "translate(0px, 0px) scale(1)" },
  ];
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** The offset that takes a box fully out of `frame` through its nearest edge. */
function exitVector(box: Box, frame: Box): [number, number] {
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const distances = [
    { d: cx - frame.x, v: [-(box.x + box.w - frame.x) - 24, 0] as [number, number] },
    { d: frame.x + frame.w - cx, v: [frame.x + frame.w - box.x + 24, 0] as [number, number] },
    { d: cy - frame.y, v: [0, -(box.y + box.h - frame.y) - 24] as [number, number] },
    { d: frame.y + frame.h - cy, v: [0, frame.y + frame.h - box.y + 24] as [number, number] },
  ];
  distances.sort((a, b) => a.d - b.d);
  return distances[0].v;
}

/** Polls for an element for a few frames: the destination screen mounts after the press. */
function whenFound(flight: Flight, find: () => HTMLElement | null, then: (el: HTMLElement | null) => void, within = 900) {
  const started = performance.now();
  const look = () => {
    if (active !== flight) return;
    const el = find();
    if (el && el.getBoundingClientRect().width > 0) return then(el);
    if (performance.now() - started > within) return then(null);
    requestAnimationFrame(look);
  };
  look();
}

const inset = (b: Box, frame: Box) =>
  `inset(${b.y - frame.y}px ${frame.x + frame.w - (b.x + b.w)}px ${frame.y + frame.h - (b.y + b.h)}px ${b.x - frame.x}px)`;

export type EnterFlight = {
  /** Home's roster element, cloned so the exit can play while the chat mounts underneath. */
  roster: HTMLElement;
  /** The band that was pressed. */
  band: HTMLElement;
  /** The face on that band. */
  face: HTMLElement;
  fill: string;
  wash: string;
  /** Finds the live avatar in the chat header once it has mounted. */
  target: () => HTMLElement | null;
};

/** Home → Main: about 480 ms from press to a live header (recognition, expansion, settle, ready). */
export function flyIntoChat({ roster, band, face, fill, wash, target }: EnterFlight): void {
  const resumed = interruptFlight();
  if (!motionAllowed()) return;
  const flight = begin();
  const ease = FACE_MOTION.ease;
  const frame = boxOf(roster.getBoundingClientRect());
  const bandBox = boxOf(band.getBoundingClientRect());
  const faceBox = resumed?.face ?? boxOf(face.getBoundingClientRect());

  // A frozen copy of the roster, laid exactly over the real one.
  const copy = roster.cloneNode(true) as HTMLElement;
  copy.classList.add("face-flight-roster");
  copy.removeAttribute("id");
  // The gaps the leaving bands open show the pressed band's color, which is about to fill the window.
  Object.assign(copy.style, { left: frame.x + "px", top: frame.y + "px", width: frame.w + "px", height: frame.h + "px", background: fill });
  flight.layer.appendChild(copy);
  copy.scrollTop = roster.scrollTop;
  const id = band.dataset.faceBand;
  for (const other of copy.querySelectorAll<HTMLElement>("[data-face-band]")) {
    if (other.dataset.faceBand === id) {
      other.style.visibility = "hidden";
      continue;
    }
    const from = boxOf(other.getBoundingClientRect());
    // A long roster leaves only what was in view.
    if (!overlaps(from, frame)) continue;
    const [x, y] = exitVector(from, frame);
    track(flight, other.animate([{ transform: "translate(0,0)" }, { transform: `translate(${x}px, ${y}px)` }],
      { duration: 280, delay: 70, easing: ease, fill: "forwards" }));
  }

  // The pressed band grows to the window and settles into the wash.
  const sheet = document.createElement("div");
  sheet.className = "face-flight-sheet";
  Object.assign(sheet.style, { left: frame.x + "px", top: frame.y + "px", width: frame.w + "px", height: frame.h + "px", background: fill });
  flight.layer.appendChild(sheet);
  flight.sheet = sheet;
  track(flight, sheet.animate([{ clipPath: resumed?.clip ?? inset(bandBox, frame) }, { clipPath: "inset(0px 0px 0px 0px)" }],
    { duration: 300, easing: ease, fill: "forwards" }));
  track(flight, sheet.animate([{ backgroundColor: resumed?.color ?? fill }, { backgroundColor: wash }],
    { duration: 250, delay: 190, easing: "ease-out", fill: "forwards" }));

  // The face lifts and travels to the header; the live avatar appears where it lands.
  const proxy = makeProxy(flight, face, faceBox);
  const guess: Box = { x: frame.x + frame.w / 2 - 30, y: frame.y + 14, w: 60, h: 60 };
  let flightAnimation = track(flight, proxy.animate(arc(faceBox, guess, 60), { duration: 420, easing: ease, fill: "forwards" }));
  whenFound(flight, target, (live) => {
    if (live) {
      hide(flight, live);
      const to = boxOf(live.getBoundingClientRect());
      // Redirect from wherever the proxy is now if the guess was off.
      const now = boxOf(proxy.getBoundingClientRect());
      const left = Math.max(120, (flightAnimation.effect?.getComputedTiming().endTime as number ?? 420) - (Number(flightAnimation.currentTime) || 0));
      if (Math.abs(now.x - to.x) + Math.abs(now.y - to.y) > 2 || Math.abs(now.w - to.w) > 2) {
        flightAnimation.cancel();
        Object.assign(proxy.style, { left: now.x + "px", top: now.y + "px", width: now.w + "px", height: now.h + "px" });
        flightAnimation = track(flight, proxy.animate(arc(now, to, 24), { duration: left, easing: ease, fill: "forwards" }));
      }
    }
    flightAnimation.finished.then(() => {
      if (active !== flight) return;
      // Hand control back: the live avatar is visible before the overlay goes.
      show(flight);
      const out = flight.layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: "ease-out", fill: "forwards" });
      track(flight, out);
      out.finished.then(() => finish(flight), () => {});
    }, () => {});
  });
}

export type ReturnFlight = {
  /** The live avatar in the chat header, captured before the chat unmounts. */
  from: HTMLElement;
  fill: string;
  wash: string;
  /** Finds the band and its face on Home once Home has mounted. */
  band: () => HTMLElement | null;
};

/** Main → Home in about 400 ms, back to the exact roster anchor. */
export function flyHome({ from, fill, wash, band }: ReturnFlight): void {
  const resumed = interruptFlight();
  if (!motionAllowed()) return;
  const flight = begin();
  const ease = FACE_MOTION.ease;
  const start = resumed?.face ?? boxOf(from.getBoundingClientRect());
  // Until Home has mounted, the header's face holds still over the wash.
  let proxy = makeProxy(flight, from, start);
  const sheet = document.createElement("div");
  sheet.className = "face-flight-sheet";
  Object.assign(sheet.style, { left: "0px", top: "0px", width: innerWidth + "px", height: innerHeight + "px", background: resumed?.color ?? wash, clipPath: resumed?.clip ?? "" });
  flight.layer.insertBefore(sheet, proxy);
  flight.sheet = sheet;
  whenFound(flight, band, (target) => {
    if (!target) return finish(flight);
    const roster = target.closest<HTMLElement>("[data-face-roster]");
    const frame = boxOf((roster ?? target).getBoundingClientRect());
    const to = boxOf(target.getBoundingClientRect());
    const face = target.querySelector<HTMLElement>("[data-face-art]");
    if (roster) tint(flight, roster, fill);
    Object.assign(sheet.style, { left: frame.x + "px", top: frame.y + "px", width: frame.w + "px", height: frame.h + "px" });
    track(flight, sheet.animate([{ clipPath: resumed?.clip ?? "inset(0px 0px 0px 0px)", backgroundColor: resumed?.color ?? wash }, { clipPath: inset(to, frame), backgroundColor: fill }],
      { duration: FACE_MOTION.reverse, easing: ease, fill: "forwards" }));
    // The rest of the roster returns from the edges it left through.
    if (roster) for (const other of roster.querySelectorAll<HTMLElement>("[data-face-band]")) {
      if (other === target) continue;
      const at = boxOf(other.getBoundingClientRect());
      if (!overlaps(at, frame)) continue;
      const [x, y] = exitVector(at, frame);
      track(flight, other.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0,0)" }],
        { duration: 340, delay: 40, easing: ease, fill: "backwards" }));
    }
    const end = face ? boxOf(face.getBoundingClientRect()) : to;
    // The face grows back into its band: fly Home's own large face, not the small header copy.
    if (face) {
      proxy.remove();
      proxy = makeProxy(flight, face, end);
      hide(flight, face);
    }
    const travel = track(flight, proxy.animate(face ? arcInto(start, end, -30) : arc(start, end, -30), { duration: FACE_MOTION.reverse, easing: ease, fill: "forwards" }));
    travel.finished.then(() => finish(flight), () => {});
  }, 1200);
}

/** Band → profile hero: the same avatar rises into the sheet (320 ms). */
export function flyToProfile(face: HTMLElement, target: () => HTMLElement | null): void {
  const resumed = interruptFlight();
  if (!motionAllowed()) return;
  const flight = begin();
  const start = resumed?.face ?? boxOf(face.getBoundingClientRect());
  const proxy = makeProxy(flight, face, start);
  whenFound(flight, target, (live) => {
    if (!live) return finish(flight);
    hide(flight, live);
    const to = boxOf(live.getBoundingClientRect());
    const travel = track(flight, proxy.animate(arc(start, to, 40), { duration: FACE_MOTION.panel, easing: FACE_MOTION.ease, fill: "forwards" }));
    travel.finished.then(() => finish(flight), () => {});
  }, 500);
}
