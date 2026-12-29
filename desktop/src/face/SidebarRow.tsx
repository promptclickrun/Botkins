import { ChevronDown, ChevronRight, Ellipsis } from "lucide-react";
import { useEffect, useRef, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { FACE_MOTION } from "../shared/face";

type Show = (event: MouseEvent<HTMLElement>) => void;

export function SidebarHeading({ name, collapsed, toggle, more }: {
  name: string; collapsed: boolean; toggle: () => void; more: Show;
}) {
  const Arrow = collapsed ? ChevronRight : ChevronDown;
  return <h2 className="bot-sidebar-heading">
    <button type="button" aria-label={(collapsed ? "Expand " : "Collapse ") + name} aria-expanded={!collapsed} onClick={toggle}>
      {name}<Arrow aria-hidden="true" size={16} />
    </button>
    <button type="button" className="menu-button" aria-label={"Manage " + name.toLowerCase()} aria-haspopup="menu" onClick={more}>
      <Ellipsis aria-hidden="true" size={18} />
    </button>
  </h2>;
}

/** One target opens the conversation. Disclosure and More are separate keyboard and touch targets. */
export function SidebarRow({ kind, name, active, open, more, threads, children }: {
  kind: "bot" | "thread" | "channel";
  name: string;
  active: boolean;
  open: () => void;
  more: Show;
  threads?: { collapsed: boolean; toggle: () => void };
  children: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const spent = useRef<number | null>(null);
  const cancel = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => cancel, []);
  const start = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    cancel();
    spent.current = null;
    const { pointerId, clientX: x, clientY: y } = event;
    hold.current = { x, y, timer: window.setTimeout(() => {
      cancel();
      spent.current = pointerId;
      button.current?.click();
    }, FACE_MOTION.hold) };
  };
  const track = (event: PointerEvent<HTMLButtonElement>) => {
    const point = hold.current;
    if (point && Math.hypot(event.clientX - point.x, event.clientY - point.y) > FACE_MOTION.slop) {
      cancel();
      spent.current = event.pointerId;
    }
  };
  const Arrow = threads?.collapsed ? ChevronRight : ChevronDown;
  return <div className="bot-sidebar-row" data-current={active || undefined} onContextMenu={e => {
    e.preventDefault();
    cancel();
    more(e);
  }}>
    <button type="button" className={"bot-sidebar-" + kind} title={name} aria-current={active ? "page" : undefined}
      onPointerDown={start} onPointerMove={track} onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
      onClick={event => {
        cancel();
        if (spent.current !== null && (event.nativeEvent as globalThis.PointerEvent).pointerId === spent.current) return;
        open();
      }}>
      {children}
    </button>
    <button type="button" ref={button} className="menu-button" aria-label={"More for " + name} aria-haspopup="menu" onClick={more}>
      <Ellipsis size={18} aria-hidden="true" />
    </button>
    {threads && <button type="button" className="bot-sidebar-disclosure" aria-expanded={!threads.collapsed}
      aria-label={(threads.collapsed ? "Show" : "Hide") + " recent threads for " + name} onClick={threads.toggle}>
      <Arrow size={15} aria-hidden="true" />
    </button>}
  </div>;
}
