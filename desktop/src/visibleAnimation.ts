// Runs an animation only while someone can see it in the foreground (Face spec page 39, ENERGY.md).
// "running" means all of: the element is inside its scrollers and the window, the window shows and
// has focus, no modal or inert parent covers it, and the person has not asked for less motion.
// "paused" is anything else. The rule itself is faceMayMove (shared/faceTokens.ts).
//
// An element handed to `observeVisibleAnimation` gets `--visible-animation-state`, which its CSS
// reads as `animation-play-state`, and `--visible-animation-will-change`, which promotes it to its
// own layer only while it runs. A playback callback gives Web Animations, frame loops and timers the
// same answer. React components usually want `useFaceMotion` (face/useFaceMotion.ts) instead.
//
// One IntersectionObserver serves every element. The dialog watcher runs only while at least one
// element is on screen in the front window, and everything goes away with the last element.
//
// Use it as a ref callback: `ref={on ? observeVisibleAnimation : undefined}`. React 19 calls the
// cleanup it returns when the element leaves.
import { faceMayMove } from "./shared/faceTokens";

export type Playback = "running" | "paused" | "reduced";

interface Observed {
  element: HTMLElement | SVGElement;
  intersecting: boolean;
  /** The observer has answered at least once, so "paused" means hidden rather than not known yet. */
  known: boolean;
  /**
   * `visible` is whether the element is on screen in a window that shows, whatever has focus or
   * covers it: work such as loading or polling follows that, and only motion follows `state`.
   */
  playback?: (state: Playback, visible: boolean, known: boolean) => void;
}

const observed = new Map<Element, Observed>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let sheets: MutationObserver | null = null;
let top: Element | null = null;

const MODAL = 'dialog, [aria-modal="true"]';
/** Something else is drawing the element for now, such as a handoff's proxy (face/faceMotion.ts). */
const COVERED = "[inert], [data-motion-held]";

/** The window is the one the person is using. A focused <webview> is part of this window. */
function inFront() {
  return document.visibilityState === "visible" && (document.hasFocus() || document.activeElement?.tagName === "WEBVIEW");
}

/** The modal on top, if one is open: everything outside it is covered. */
function topSheet(): Element | null {
  const open = [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].filter((el) => el.checkVisibility?.() ?? true);
  return open.at(-1) ?? null;
}

function update(item: Observed) {
  const visible = item.intersecting && document.visibilityState === "visible";
  const covered = visible && (!!item.element.closest(COVERED) || (!!top && !top.contains(item.element)));
  const moves = faceMayMove({ foreground: inFront(), route: true, intersecting: item.intersecting, covered, allowed: !reducedMotion?.matches });
  const state: Playback = reducedMotion?.matches ? "reduced" : moves ? "running" : "paused";
  if (item.playback) item.playback(state, visible, item.known);
  else {
    item.element.style.setProperty("--visible-animation-state", state === "running" ? "running" : "paused");
    item.element.style.setProperty("--visible-animation-will-change", state === "running" ? "transform" : "auto");
  }
}

/** Watches for modals only while an element could move. */
function watchSheets() {
  const wanted = inFront() && [...observed.values()].some((item) => item.intersecting);
  if (wanted === !!sheets) return;
  if (!wanted) {
    sheets?.disconnect();
    sheets = null;
    return;
  }
  const holdsSheet = (node: Node) => node instanceof Element && (node.matches(MODAL) || !!node.querySelector(MODAL));
  sheets = new MutationObserver((records) => {
    if (!records.some((r) => r.type === "attributes" || [...r.addedNodes, ...r.removedNodes].some(holdsSheet))) return;
    top = topSheet();
    for (const item of [...observed.values()]) if (item.intersecting) update(item);
  });
  sheets.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open", "inert", "aria-modal", "data-motion-held"] });
  top = topSheet();
}

function updateAll() {
  watchSheets();
  for (const item of [...observed.values()]) update(item);
}

/** A playback callback gives Web Animations the same visibility and motion policy as CSS. */
export function observeVisibleAnimation(element: HTMLElement | SVGElement | null, playback?: Observed["playback"]) {
  if (element === null) return;
  const item: Observed = { element, intersecting: false, known: false, playback };
  update(item);
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAll);
    document.addEventListener("visibilitychange", updateAll);
    window.addEventListener("focus", updateAll);
    window.addEventListener("blur", updateAll);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      const changed: Observed[] = [];
      for (const entry of entries) {
        const item = observed.get(entry.target);
        if (!item) continue;
        item.intersecting = entry.isIntersecting;
        item.known = true;
        changed.push(item);
      }
      watchSheets();
      for (const item of changed) update(item);
    });
  }

  observed.set(element, item);
  observer.observe(element);

  return () => {
    if (observed.get(element) !== item) return;
    observed.delete(element);
    observer?.unobserve(element);
    item.intersecting = false;
    update(item);
    watchSheets();
    if (observed.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAll);
      reducedMotion = null;
      document.removeEventListener("visibilitychange", updateAll);
      window.removeEventListener("focus", updateAll);
      window.removeEventListener("blur", updateAll);
      top = null;
    }
  };
}
