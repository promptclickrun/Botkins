import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { workSize } from "./workPane";

const KEY = "botkins.work.share.v1";
type Drag = { id: number; x: number; start: number; current: number };

/**
 * The edge between the chat and its work. Only this handle and one CSS variable change during a
 * drag, so the chat, a live page or a device never mounts again. What is remembered is the work's
 * share of the space, so another window size or display keeps the proportion.
 */
export function WorkDivider({ label }: { label: string }) {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [space, measure] = useState(0);
  const [share, keep] = useState<number | undefined>(() => {
    try { return Number(localStorage.getItem(KEY)) || undefined; } catch { return; }
  });
  const [preview, resize] = useState<number>();
  const { min, max, width, clamp } = workSize(space, share);
  const actual = clamp(preview ?? width);
  const percent = space ? Math.round(actual / space * 100) : 0;

  useLayoutEffect(() => {
    const root = handle.current!.parentElement!;
    const update = () => { if (root.clientWidth) measure(root.clientWidth); };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--work-size");
    };
  }, []);
  useLayoutEffect(() => {
    if (space) handle.current!.parentElement!.style.setProperty("--work-size", actual + "px");
  }, [actual, space]);

  function commit(next?: number) {
    const ratio = next && space ? clamp(next) / space : undefined;
    keep(ratio);
    try {
      if (ratio) localStorage.setItem(KEY, String(ratio));
      else localStorage.removeItem(KEY);
    } catch { /* A private window still resizes for this session. */ }
  }
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0 || drag.current) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, start: actual, current: actual };
    resize(actual);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const at = drag.current;
    if (at?.id !== e.pointerId) return;
    at.current = clamp(at.start + at.x - e.clientX);
    resize(at.current);
  }
  function end(id: number, cancel = false) {
    const at = drag.current;
    if (!at || at.id !== id) return;
    drag.current = null;
    resize(undefined);
    if (handle.current?.hasPointerCapture(id)) handle.current.releasePointerCapture(id);
    if (!cancel && at.current !== at.start) commit(at.current);
  }
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "Escape" && drag.current) end(drag.current.id, true);
    else if (drag.current) return;
    else if (e.key === "Home") commit();
    else if (e.key === "End") commit(max);
    else if (e.key === "ArrowLeft") commit(actual + step);
    else if (e.key === "ArrowRight") commit(actual - step);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  const least = space ? Math.round(min / space * 100) : 0, most = space ? Math.round(max / space * 100) : 0;
  return <div ref={handle} className="work-divider" role="separator" aria-orientation="vertical" aria-label={"Resize " + label}
    aria-valuemin={least} aria-valuemax={most} aria-valuenow={percent} aria-valuetext={`Chat ${100 - percent}%, work ${percent}%`}
    title="Drag or use the arrow keys to resize. Double-click or press Home to reset."
    tabIndex={min === max ? -1 : 0} data-resizing={preview !== undefined}
    onPointerDown={begin} onPointerMove={move} onPointerUp={e => end(e.pointerId)}
    onPointerCancel={e => end(e.pointerId, true)} onLostPointerCapture={e => end(e.pointerId, true)}
    onDoubleClick={() => commit()} onKeyDown={keys} />;
}
