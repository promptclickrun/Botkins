import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { studioSize, type Split } from "./studioSize";

type Drag = { id: number; x: number; start: number; current: number };

// Only the divider and its CSS variable update during a drag. Keep the chat,
// live previews and device sessions mounted, even while crossing an iframe.
export function StudioDivider({ split, drawer }: { split: Split; drawer: boolean }) {
  const key = "botkins.width.v1." + split + (drawer ? ".drawer" : ".split");
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [space, measure] = useState(0);
  const [fraction, save] = useState<number | undefined>(() => {
    try { return Number(localStorage.getItem(key)) || undefined; } catch { return; }
  });
  const [preview, resize] = useState<number>();
  const { min, max, width, available, clamp } = studioSize(space, split, drawer, fraction);
  const actual = clamp(preview ?? width);

  useLayoutEffect(() => {
    const root = handle.current!.parentElement!;
    const update = () => measure(root.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--studio-size");
    };
  }, []);
  useLayoutEffect(() => {
    if (space) handle.current!.parentElement!.style.setProperty("--studio-size", actual + "px");
  }, [actual, space]);

  function commit(next?: number) {
    const ratio = next && available ? clamp(next) / available : undefined;
    save(ratio);
    try {
      if (ratio) localStorage.setItem(key, String(ratio));
      else localStorage.removeItem(key);
    } catch { /* A private window can still resize for this session. */ }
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
  return <div ref={handle} className="studio-divider" role="separator" aria-orientation="vertical"
    aria-label={split === "project" ? "Resize project chat" : "Resize Studio"}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={actual} aria-valuetext={actual + " pixels"}
    title="Drag or use the arrow keys to resize. Double-click or press Home to reset."
    tabIndex={min === max ? -1 : 0} data-resizing={preview !== undefined}
    onPointerDown={begin} onPointerMove={move} onPointerUp={e => end(e.pointerId)}
    onPointerCancel={e => end(e.pointerId, true)} onLostPointerCapture={e => end(e.pointerId, true)}
    onDoubleClick={() => commit()} onKeyDown={keys} />;
}
