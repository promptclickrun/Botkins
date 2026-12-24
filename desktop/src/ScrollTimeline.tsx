import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import {
  anchorIndexToTickIndex,
  computeRailLayout,
  computeTickMetrics,
  createTimelineVisibilityController,
  DESKTOP_WAVE_CONFIG,
  extractTimelineAnchors,
  formatTimelineTimestamp,
  pointerYToTickPosition,
  resolveActiveAnchorIndex,
  sampleTimelineTicks,
  TIMELINE_IDLE_HIDE_MS,
  type TimelineAnchor,
  type TimelineVisibilityController,
} from "./scrollTimelineModel";
import type { Message } from "./types";
import "./scroll-timeline.css";

type ScrollTimelineProps = {
  chatId: string;
  messages: readonly Message[];
  loadedFrom: number;
  onVisible?: (visible: boolean) => void;
  scrollerRef: RefObject<HTMLDivElement | null>;
  onJump: (anchor: TimelineAnchor, options: { highlight: boolean; instant?: boolean }) => void;
};

const POPOVER_EDGE_PAD = 28;
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isInteractiveSpaceTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return !!target.closest("button, a[href], summary, [role='button'], [role='link'], [role='slider']");
}

export function ScrollTimeline({ chatId, messages, loadedFrom, scrollerRef, onJump, onVisible }: ScrollTimelineProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  const [availableHeight, setAvailableHeight] = useState(420);
  const [activeAnchorIndex, setActiveAnchorIndex] = useState(0);
  const [focusPos, setFocusPos] = useState<number | null>(null);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const [visible, setVisible] = useState(false);
  useEffect(() => { onVisible?.(visible); }, [visible, onVisible]);
  const draggingRef = useRef(false);
  const lastDragAnchorRef = useRef<number>(-1);
  const visibilityRef = useRef<TimelineVisibilityController | null>(null);
  if (!visibilityRef.current) {
    visibilityRef.current = createTimelineVisibilityController({
      idleMs: TIMELINE_IDLE_HIDE_MS,
      onChange: setVisible,
    });
  }
  const visibility = visibilityRef.current;

  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const anchors = useMemo(() => extractTimelineAnchors(messages, loadedFrom), [messages, loadedFrom]);
  const hasRail = anchors.length >= 2;

  useEffect(() => () => visibility.dispose(), [visibility]);

  // Measure the vertical room inside .messages-wrap between the header and the floating composer.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h > 0) setAvailableHeight(Math.max(80, Math.round(h * 0.72)));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRail]);

  const layout = useMemo(() => computeRailLayout(anchors.length, availableHeight), [anchors.length, availableHeight]);
  const ticks = useMemo(() => sampleTimelineTicks(anchors, layout.maxTicks), [anchors, layout.maxTicks]);

  const syncActiveFromScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || anchors.length < 2) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24;
    const atTop = scroller.scrollTop <= 8;
    const readingLine = scrollerRect.top + Math.min(scrollerRect.height * 0.32, 180);

    const next = resolveActiveAnchorIndex(
      anchors.length,
      (idx) => {
        const el = document.getElementById(`message-${chatId}-${anchors[idx].messageIndex}`);
        if (!el) return null;
        return el.getBoundingClientRect().top - readingLine;
      },
      { atBottom, atTop },
    );
    setActiveAnchorIndex((prev) => (prev === next ? prev : next));
  }, [anchors, chatId, scrollerRef]);

  // Keep active tick synchronized with the chat's scroll position and content resizes.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !hasRail) return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        syncActiveFromScroll();
      });
    };
    schedule();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", schedule);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [anchors, chatId, hasRail, scrollerRef, syncActiveFromScroll]);

  // Reveal the rail only when the user actually tries to scroll the chat (never on programmatic scroll).
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !hasRail) return;

    let touchStartY: number | null = null;
    let touchMoved = false;
    let touchMomentumUntil = 0;
    let keyScrollUntil = 0;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaY === 0) return;
      visibility.poke();
    };

    const onTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null;
      touchMoved = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (touchStartY === null || y === undefined) return;
      if (!touchMoved && Math.abs(y - touchStartY) >= 4) {
        touchMoved = true;
        visibility.hold("touch");
      }
    };

    const onTouchEnd = () => {
      touchStartY = null;
      if (touchMoved) {
        touchMoved = false;
        touchMomentumUntil = Date.now() + 900;
        visibility.release("touch");
      }
    };

    const onScrollerScroll = () => {
      const now = Date.now();
      if (now < touchMomentumUntil) {
        touchMomentumUntil = now + 300;
        visibility.poke();
      } else if (now < keyScrollUntil) {
        visibility.poke();
      }
    };

    const onScrollEnd = () => {
      touchMomentumUntil = 0;
    };

    const onScrollerPointerDown = (event: globalThis.PointerEvent) => {
      if (event.target !== scroller) return;
      if (scroller.offsetWidth <= scroller.clientWidth) return;
      const rect = scroller.getBoundingClientRect();
      const onRightBar = event.clientX >= rect.left + scroller.clientLeft + scroller.clientWidth;
      const onLeftBar = event.clientX < rect.left + scroller.clientLeft;
      if (onRightBar || onLeftBar) {
        visibility.hold("scrollbar");
      }
    };

    const onWindowPointerEnd = () => {
      visibility.release("scrollbar");
    };

    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!SCROLL_KEYS.has(event.key)) return;
      if (isEditableTarget(event.target)) return;
      if (event.key === " " && isInteractiveSpaceTarget(event.target)) return;
      const targetNode = event.target instanceof Node ? event.target : null;
      if (targetNode && scroller.contains(targetNode)) {
        visibility.poke();
      } else {
        keyScrollUntil = Date.now() + 250;
      }
    };

    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });
    scroller.addEventListener("touchcancel", onTouchEnd, { passive: true });
    scroller.addEventListener("scroll", onScrollerScroll, { passive: true });
    scroller.addEventListener("scrollend", onScrollEnd, { passive: true });
    scroller.addEventListener("pointerdown", onScrollerPointerDown);
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);
    window.addEventListener("keydown", onWindowKeyDown);

    return () => {
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("touchcancel", onTouchEnd);
      scroller.removeEventListener("scroll", onScrollerScroll);
      scroller.removeEventListener("scrollend", onScrollEnd);
      scroller.removeEventListener("pointerdown", onScrollerPointerDown);
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      window.removeEventListener("keydown", onWindowKeyDown);
      visibility.release("touch");
      visibility.release("scrollbar");
    };
  }, [chatId, hasRail, scrollerRef, visibility]);

  // Reset visibility and transient hover/drag state when switching chats or losing the rail.
  useEffect(() => {
    visibility.hide();
    setFocusPos(null);
    setKeyboardFocused(false);
    draggingRef.current = false;
    lastDragAnchorRef.current = -1;
  }, [chatId, hasRail, visibility]);

  // Clear transient hover/focus state once the rail auto-hides.
  useEffect(() => {
    if (visible) return;
    setFocusPos(null);
    setKeyboardFocused(false);
    draggingRef.current = false;
    lastDragAnchorRef.current = -1;
  }, [visible]);

  if (!hasRail || ticks.length < 2) return null;

  const activeTickIndex = anchorIndexToTickIndex(Math.min(activeAnchorIndex, anchors.length - 1), ticks);
  const focusedTickIndex = focusPos !== null ? Math.round(focusPos) : null;
  const focusedTick = focusedTickIndex !== null ? ticks[Math.max(0, Math.min(ticks.length - 1, focusedTickIndex))] : null;

  const posFromClientY = (clientY: number) => {
    const rect = ticksRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    return pointerYToTickPosition(clientY - rect.top, layout.pitch, ticks.length);
  };

  const handlePointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    if (!visible) return;
    if (event.pointerType !== "touch") visibility.hold("hover");
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!visible && !draggingRef.current) return;
    if (event.pointerType !== "touch") visibility.hold("hover");
    const pos = posFromClientY(event.clientY);
    setFocusPos(pos);
    if (draggingRef.current) {
      const tickIdx = Math.round(pos);
      const tick = ticks[tickIdx];
      if (tick && tick.anchorIndex !== lastDragAnchorRef.current) {
        lastDragAnchorRef.current = tick.anchorIndex;
        setActiveAnchorIndex(tick.anchorIndex);
        onJump(tick.anchor, { highlight: false, instant: true });
      }
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !visible) return;
    event.preventDefault();
    visibility.hold("drag");
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const pos = posFromClientY(event.clientY);
    setFocusPos(pos);
    draggingRef.current = true;
    const tick = ticks[Math.round(pos)];
    if (tick) {
      lastDragAnchorRef.current = tick.anchorIndex;
      setActiveAnchorIndex(tick.anchorIndex);
      onJump(tick.anchor, { highlight: false });
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const pos = posFromClientY(event.clientY);
    const tick = ticks[Math.round(pos)];
    lastDragAnchorRef.current = -1;
    if (tick) {
      setActiveAnchorIndex(tick.anchorIndex);
      onJump(tick.anchor, { highlight: true });
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const insideRail =
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom;
    if (event.pointerType !== "mouse" || !insideRail) {
      setFocusPos(null);
      visibility.release("hover");
    }
    visibility.release("drag");
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    lastDragAnchorRef.current = -1;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setFocusPos(null);
    visibility.release("hover");
    visibility.release("drag");
  };

  const handlePointerLeave = () => {
    if (draggingRef.current) return;
    setFocusPos(null);
    visibility.release("hover");
  };

  const stepBy = (delta: number) => {
    const base = focusedTickIndex ?? activeTickIndex;
    const nextIdx = Math.max(0, Math.min(ticks.length - 1, base + delta));
    const tick = ticks[nextIdx];
    if (!tick) return;
    visibility.poke();
    setFocusPos(nextIdx);
    setActiveAnchorIndex(tick.anchorIndex);
    onJump(tick.anchor, { highlight: true });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      stepBy(-1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      stepBy(1);
    } else if (event.key === "PageUp") {
      event.preventDefault();
      stepBy(-5);
    } else if (event.key === "PageDown") {
      event.preventDefault();
      stepBy(5);
    } else if (event.key === "Home") {
      event.preventDefault();
      stepBy(-ticks.length);
    } else if (event.key === "End") {
      event.preventDefault();
      stepBy(ticks.length);
    } else if (event.key === "Escape") {
      setFocusPos(null);
      visibility.release("focus");
      event.currentTarget.blur();
    }
  };

  const activeTick = ticks[activeTickIndex] ?? ticks[0];
  const shownPopover = focusedTick ?? (keyboardFocused ? activeTick : null);
  const shownTime = shownPopover ? formatTimelineTimestamp(shownPopover.anchor.time) : "";
  const rawPopoverTop = (focusedTickIndex ?? activeTickIndex) * layout.pitch;
  const popoverTop =
    layout.railHeight > POPOVER_EDGE_PAD * 2
      ? Math.max(POPOVER_EDGE_PAD, Math.min(layout.railHeight - POPOVER_EDGE_PAD, rawPopoverTop))
      : rawPopoverTop;

  return (
    <div ref={containerRef} className={"scroll-timeline" + (visible ? " visible" : "")} aria-hidden={!visible}>
      <div
        className="scroll-timeline-rail"
        role="slider"
        tabIndex={visible ? 0 : -1}
        aria-label="Chat scroll timeline"
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={ticks.length}
        aria-valuenow={(focusedTickIndex ?? activeTickIndex) + 1}
        aria-valuetext={
          (shownPopover ?? activeTick)
            ? `${(shownPopover ?? activeTick).anchor.label}${formatTimelineTimestamp((shownPopover ?? activeTick).anchor.time) ? `, ${formatTimelineTimestamp((shownPopover ?? activeTick).anchor.time)}` : ""}`
            : undefined
        }
        onPointerEnter={handlePointerEnter}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onFocus={() => {
          setKeyboardFocused(true);
          visibility.hold("focus");
        }}
        onBlur={() => {
          setKeyboardFocused(false);
          visibility.release("focus");
          if (!draggingRef.current) setFocusPos(null);
        }}
        onKeyDown={handleKeyDown}
      >
        <div ref={ticksRef} className="scroll-timeline-ticks" style={{ height: Math.max(layout.railHeight, 12) }}>
          {ticks.map((tick, idx) => {
            const metrics = computeTickMetrics(idx, activeTickIndex, focusPos, DESKTOP_WAVE_CONFIG, reducedMotion);
            return (
              <span
                key={tick.anchor.key}
                className={
                  "scroll-timeline-tick" +
                  (metrics.active ? " active" : "") +
                  (metrics.focused ? " focused" : "")
                }
                style={{
                  top: idx * layout.pitch,
                  width: metrics.width,
                  height: metrics.height,
                  opacity: metrics.opacity,
                }}
              />
            );
          })}
          {shownPopover && (
            <div
              className="scroll-timeline-popover"
              role="tooltip"
              style={{ top: popoverTop }}
            >
              <div className="scroll-timeline-preview">{shownPopover.anchor.label}</div>
              {shownTime && <div className="scroll-timeline-time">{shownTime}</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
