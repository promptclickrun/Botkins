import { useEffect, useLayoutEffect, useRef } from "react";
import { ChevronsUp, X } from "lucide-react";

/** Only the sheet chrome. The existing ChatView stays mounted in the same place when expanded. */
export default function InboxSheet({ main, close, expand }: { main: boolean; close: () => void; expand: () => void }) {
  const label = main ? "Main chat" : "chat";
  const grip = useRef<HTMLButtonElement>(null);
  const origin = useRef<number | undefined>(undefined);
  const dragged = useRef(false);
  useLayoutEffect(() => {
    const prior = document.activeElement;
    const sheet = grip.current?.closest(".inbox-chat");
    (sheet?.querySelector<HTMLElement>(".composer-body textarea") ?? grip.current)?.focus({ preventScroll: true });
    return () => {
      if (prior instanceof HTMLElement) requestAnimationFrame(() => {
        if (prior.isConnected && !prior.closest("[inert]")) prior.focus({ preventScroll: true });
      });
    };
  }, []);
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing ||
          document.querySelector('dialog[open], [role="menu"], [role="listbox"], .settings-host, .side-pane.drawer')) return;
      e.preventDefault();
      close();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);
  return <div className="inbox-sheet-head">
    <button type="button" className="inbox-grip" aria-label={`Expand ${label}`} title={`Expand ${label}`}
      ref={grip} onClick={e => { if (!e.detail || !dragged.current) expand(); }}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        dragged.current = false;
        e.currentTarget.setPointerCapture(e.pointerId);
        origin.current = e.clientY;
      }}
      onPointerMove={e => {
        if (origin.current == null || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        if (Math.abs(origin.current - e.clientY) > 6) dragged.current = true;
        const lift = Math.min(80, Math.max(0, origin.current - e.clientY));
        e.currentTarget.closest<HTMLElement>(".inbox-chat")?.style.setProperty("--lift", `${lift}px`);
      }}
      onPointerCancel={e => {
        origin.current = undefined;
        e.currentTarget.closest<HTMLElement>(".inbox-chat")?.style.removeProperty("--lift");
      }}
      onPointerUp={e => {
        e.currentTarget.closest<HTMLElement>(".inbox-chat")?.style.removeProperty("--lift");
        if (origin.current != null && Math.abs(origin.current - e.clientY) > 6) dragged.current = true;
        if (origin.current != null && origin.current - e.clientY > 48) expand();
        origin.current = undefined;
      }}>
      <ChevronsUp size={16} /> {main ? "Main chat" : "Chat"}
    </button>
    <button type="button" className="inbox-tool" aria-label={`Close ${label}`} onClick={close}><X size={18} /></button>
  </div>;
}
