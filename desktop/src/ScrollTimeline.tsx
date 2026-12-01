import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import {
  anchorIndexToTickIndex,
  computeRailLayout,
  computeTickMetrics,
  DESKTOP_WAVE_CONFIG,
  extractTimelineAnchors,
  formatTimelineTimestamp,
  pointerYToTickPosition,
  resolveActiveAnchorIndex,
  sampleTimelineTicks,
  type TimelineAnchor,
} from "./scrollTimelineModel";
import type { Message } from "./types";
import "./scroll-timeline.css";

type ScrollTimelineProps = {
  chatId: string;
  messages: readonly Message[];
  loadedFrom: number;
  scrollerRef: RefObject<HTMLDivElement | null>;
  onJump: (anchor: TimelineAnchor, options: { highlight: boolean; instant?: boolean }) => void;
};

const POPOVER_EDGE_PAD = 28;

export function ScrollTimeline({ chatId, messages, loadedFrom, scrollerRef, onJump }: ScrollTimelineProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  const [availableHeight, setAvailableHeight] = useState(420);
  const [activeAnchorIndex, setActiveAnchorIndex] = useState(0);
  const [focusPos, setFocusPos] = useState<number | null>(null);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const draggingRef = useRef(false);
  const lastDragAnchorRef = useRef<number>(-1);

  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const anchors = useMemo(() => extractTimelineAnchors(messages, loadedFrom), [messages, loadedFrom]);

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
  }, [anchors.length >= 2]);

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
    if (!scroller || anchors.length < 2) return;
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
  }, [anchors, chatId, scrollerRef, syncActiveFromScroll]);

  // Reset transient hover/drag state when switching chats.
  useEffect(() => {
    setFocusPos(null);
    setKeyboardFocused(false);
    draggingRef.current = false;
    lastDragAnchorRef.current = -1;
  }, [chatId]);

  if (anchors.length < 2 || ticks.length < 2) return null;

  const activeTickIndex = anchorIndexToTickIndex(Math.min(activeAnchorIndex, anchors.length - 1), ticks);
  const focusedTickIndex = focusPos !== null ? Math.round(focusPos) : null;
  const focusedTick = focusedTickIndex !== null ? ticks[Math.max(0, Math.min(ticks.length - 1, focusedTickIndex))] : null;

  const posFromClientY = (clientY: number) => {
    const rect = ticksRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    return pointerYToTickPosition(clientY - rect.top, layout.pitch, ticks.length);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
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
    if (event.button !== 0) return;
    event.preventDefault();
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
    if (event.pointerType !== "mouse") {
      setFocusPos(null);
    }
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    lastDragAnchorRef.current = -1;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setFocusPos(null);
  };

  const handlePointerLeave = () => {
    if (draggingRef.current) return;
    setFocusPos(null);
  };

  const stepBy = (delta: number) => {
    const base = focusedTickIndex ?? activeTickIndex;
    const nextIdx = Math.max(0, Math.min(ticks.length - 1, base + delta));
    const tick = ticks[nextIdx];
    if (!tick) return;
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
    <div ref={containerRef} className="scroll-timeline" aria-hidden={false}>
      <div
        className="scroll-timeline-rail"
        role="slider"
        tabIndex={0}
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
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onFocus={() => setKeyboardFocused(true)}
        onBlur={() => {
          setKeyboardFocused(false);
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
