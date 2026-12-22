// Ripple: three dots throughout the working turn, with the marks of its active calls to their left.
// LiveSegment.tsx names it for screen readers, so the bubble itself is hidden from them. chat.css
// loops the dots' transform and opacity while the bubble has `data-moving`: only while it is on
// screen, the window shows and has focus, no sheet covers it and motion is on. live-tool.css moves
// the marks by the same rule. The dots never remount, so their beat holds as the marks change.
import { createContext, type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import { bubbleSize, type BubbleMarks, MARK_SETTLE_MS, markLeft, NO_MARKS } from "./shared/liveMark";
import type { Run } from "./types";
import { observeVisibleAnimation } from "./visibleAnimation";

/** A stream can arrive before the run, and a working run can outlive the stream. */
export function rippleShows(run: Pick<Run, "status"> | undefined, streaming: boolean, waiting: boolean) {
  return !waiting && (streaming || run?.status === "Working");
}

/** Moves the dots while someone can see them; returns what stops it. With `animate` off they rest. */
export function rippleMotion(bubble: HTMLElement, animate: boolean) {
  bubble.toggleAttribute("data-moving", false);
  if (!animate) return () => {};

  let seen = false;
  const list = bubble.closest(".messages");
  const composer = bubble.closest(".chat-main")?.querySelector<HTMLElement>(".composewrap");
  let aboveComposer = !list || !composer;
  // Inline confirmations also use role="alertdialog". Only a modal or inert view covers the chat.
  const covered = () => {
    const sheet = Array.from(document.querySelectorAll('dialog:modal, [aria-modal="true"]')).at(-1);
    return !!bubble.closest("[inert]") || (!!sheet && !sheet.contains(bubble));
  };
  const check = () => {
    bubble.toggleAttribute("data-moving", seen && aboveComposer && document.hasFocus() && !covered());
  };
  const selector = 'dialog, [aria-modal="true"]';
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

/** The marks, from LiveSegment to the bubble inside it. */
export const RippleMarks = createContext<BubbleMarks<ReactNode>>(NO_MARKS);

const onScreen = (element: HTMLElement | null) => {
  if (!element || document.visibilityState !== "visible") return false;
  const { top, bottom } = element.getBoundingClientRect();
  return bottom > 0 && top < window.innerHeight;
};

export function Ripple({ animate }: { animate: boolean }) {
  const bubble = useRef<HTMLDivElement>(null);
  const next = useContext(RippleMarks);
  const [marks, setMarks] = useState(next);
  const latest = useRef(next);
  const settled = marks.key === next.key;
  useLayoutEffect(() => {
    latest.current = next;
  });
  useLayoutEffect(() => {
    if (settled) return;
    const show = () => setMarks(latest.current);
    // One short wait for a quick change, and only where someone would see it flash.
    if (!onScreen(bubble.current)) return show();
    const timer = setTimeout(show, MARK_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settled]);
  useLayoutEffect(() => {
    const element = bubble.current;
    if (!element) return;
    return rippleMotion(element, animate);
  }, [animate]);
  return (
    <div ref={bubble} className="ripple" data-marks={marks.icons.length || undefined} aria-hidden="true"
      style={marks.icons.length ? { width: bubbleSize(marks.icons.length, marks.more).width } : undefined}>
      {marks.icons.map(({ key, icon }, index) => (
        <span className="ripple-mark" key={key} style={{ left: markLeft(index) }}><span>{icon}</span></span>
      ))}
      {marks.more > 0 && <span className="ripple-more" style={{ left: markLeft(marks.icons.length) }}>+{marks.more}</span>}
      <i />
      <i />
      <i />
    </div>
  );
}
