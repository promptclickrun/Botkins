// Ripple: three dots throughout the working turn. The rail over the message box stays the turn's
// status (LiveSegment.tsx), so the bubble is hidden from screen readers. The timing is the phone's
// (src/shared/ripple.ts): one timer, started only while the bubble is on screen, the window shows and
// has focus, no sheet covers it and motion is on. Each step writes the dots' transform and opacity
// directly, so it neither renders React nor moves layout.
import { useLayoutEffect, useRef } from "react";
import { rippleLift, startRipple } from "./shared/ripple";
import type { Run } from "./types";
import { observeVisibleAnimation } from "./visibleAnimation";

/** A stream can arrive before the run, and a working run can outlive the stream. */
export function rippleShows(run: Pick<Run, "status"> | undefined, streaming: boolean, waiting: boolean) {
  return !waiting && (streaming || run?.status === "Working");
}

/** Moves the dots while someone can see them; returns what stops it. With `animate` off they rest. */
export function rippleMotion(bubble: HTMLElement, dots: readonly HTMLElement[], animate: boolean) {
  const paint = (phase: number) => {
    dots.forEach((dot, i) => {
      const lift = rippleLift(phase, i);
      dot.style.transform = lift ? `translateY(-${lift}px)` : "";
      dot.style.opacity = phase !== 0 && lift === 0 ? "0.72" : "";
    });
  };
  paint(0);
  if (!animate) return () => {};

  let seen = false;
  const list = bubble.closest(".messages");
  const composer = bubble.closest(".chat-main")?.querySelector<HTMLElement>(".composewrap");
  let aboveComposer = !list || !composer;
  let stop: (() => void) | undefined;
  // An intersecting bubble can still be under a sheet or in a view made inert behind one.
  const covered = () => {
    const sheet = Array.from(document.querySelectorAll('dialog:modal, [aria-modal="true"], [role="alertdialog"]')).at(-1);
    return !!bubble.closest("[inert]") || (!!sheet && !sheet.contains(bubble));
  };
  const check = () => {
    const go = seen && aboveComposer && document.hasFocus() && !covered();
    if (go && !stop) stop = startRipple(paint);
    else if (!go && stop) {
      stop();
      stop = undefined;
    }
  };
  const selector = 'dialog, [aria-modal="true"], [role="alertdialog"]';
  const sheetIn = (node: Node) => node instanceof Element && (node.matches(selector) || node.querySelector(selector));
  const sheets = new MutationObserver(records => {
    if (records.some(r => r.type === "attributes" || [...r.addedNodes, ...r.removedNodes].some(sheetIn))) check();
  });
  // The transcript scrolls behind the floating composer. Its own intersection alone isn't enough.
  let clear: IntersectionObserver | undefined;
  let capsule: HTMLElement | null = null;
  let inset = -1;
  const measure = () => {
    if (!composer || !list || !seen) return;
    const rail = composer.querySelector<HTMLElement>(".cw-rail-capsule");
    if (rail !== capsule) {
      if (capsule) sizes?.unobserve(capsule);
      capsule = rail;
      if (rail) sizes?.observe(rail);
    }
    // A centered pill doesn't cover the left edge of a wide transcript. Only exclude its
    // height if the pill reaches the dots, or if there is other content above the pill.
    let height = composer.offsetHeight;
    const field = composer.querySelector<HTMLElement>(".composer-glass:not([hidden])");
    if (rail && field) {
      const chip = rail.getBoundingClientRect(), wrap = composer.getBoundingClientRect();
      const rect = bubble.getBoundingClientRect();
      if (chip.top <= wrap.top + 5 && (rect.right <= chip.left || rect.left >= chip.right)) {
        height = Math.ceil(wrap.bottom - field.getBoundingClientRect().top);
      }
    }
    if (inset === height) return;
    inset = height;
    clear?.disconnect();
    clear = new IntersectionObserver((entries, source) => {
      if (source !== clear) return;
      aboveComposer = entries.at(-1)?.intersectionRatio === 1;
      check();
    }, { root: list, rootMargin: `0px 0px -${inset}px 0px`, threshold: 1 });
    clear.observe(bubble);
  };
  const sizes: ResizeObserver | undefined = composer && list ? new ResizeObserver(measure) : undefined;
  const watch = (on: boolean) => {
    if (on) {
      if (composer) sizes?.observe(composer);
      sheets.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open", "inert", "aria-modal"], childList: true });
      window.addEventListener("focus", check);
      window.addEventListener("blur", check);
    } else {
      sizes?.disconnect();
      capsule = null;
      inset = -1;
      clear?.disconnect();
      clear = undefined;
      aboveComposer = !list || !composer;
      sheets.disconnect();
      window.removeEventListener("focus", check);
      window.removeEventListener("blur", check);
    }
  };
  const unwatch = observeVisibleAnimation(bubble, (state) => {
    const next = state === "running";
    const changed = next !== seen;
    seen = next;
    if (changed) watch(next);
    check();
  });
  return () => {
    unwatch?.();
    seen = false;
    watch(false);
    check();
  };
}

export function Ripple({ animate }: { animate: boolean }) {
  const bubble = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = bubble.current;
    if (!element) return;
    return rippleMotion(element, Array.from(element.children) as HTMLElement[], animate);
  }, [animate]);
  return (
    <div ref={bubble} className="ripple" aria-hidden="true">
      <i />
      <i />
      <i />
    </div>
  );
}
