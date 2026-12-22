// A detail that belongs to the window (a bot's profile, the model sheet) borrows the open chat's work
// pane (src/SidePane.tsx). It lies over the item there, and closing it gives that item back as it
// was. With no chat on screen (a face held on Home) it shows as its owner draws it alone.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type HostedDetail = { title: string; close: () => void };
type Host = { open: (detail: HostedDetail) => void; drop: () => void };

let host: Host | undefined;
let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => { listeners.add(fn); return () => void listeners.delete(fn); };

/** The chat on the page takes hosted details while it is mounted. */
export function useDetailHost(open: Host["open"], drop: Host["drop"]) {
  const now = useRef<Host>({ open, drop });
  now.current = { open, drop };
  useLayoutEffect(() => {
    const mine: Host = { open: (detail) => now.current.open(detail), drop: () => now.current.drop() };
    host = mine;
    tell();
    return () => {
      if (host !== mine) return;
      host = undefined;
      tell();
    };
  }, []);
}

/** Whether a chat's pane would take a detail now. */
export const useHasDetailHost = () => useSyncExternalStore(subscribe, () => !!host);

/** Where the pane puts the hosted detail. */
export function DetailSlot() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const mine = ref.current;
    slot = mine;
    tell();
    return () => {
      if (slot !== mine) return;
      slot = null;
      tell();
    };
  }, []);
  return <div ref={ref} className="work-hosted" />;
}

export function WorkDetail({ title, close, style, children, alone }: {
  title: string;
  close: () => void;
  /** The owner's colors, for its own content. */
  style?: CSSProperties;
  children: ReactNode;
  /** How it looks with no chat to borrow from: the owner's own sheet around the same content. */
  alone: (content: ReactNode) => ReactNode;
}) {
  // Chosen once: a detail never jumps between the pane and a sheet of its own.
  const [mine] = useState(() => host);
  const here = useSyncExternalStore(subscribe, () => host);
  const at = useSyncExternalStore(subscribe, () => slot);
  const closing = useRef(close);
  closing.current = close;
  useEffect(() => {
    if (!mine) return;
    mine.open({ title, close: () => closing.current() });
    return () => mine.drop();
  }, [mine, title]);
  // Its chat went away: so does the detail.
  useEffect(() => { if (mine && here !== mine) closing.current(); }, [mine, here]);
  if (!mine) return <>{alone(children)}</>;
  return at && here === mine ? createPortal(<div className="work-hosted-content" style={style}>{children}</div>, at) : null;
}
