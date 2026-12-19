import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, CircleAlert, X } from "lucide-react";
import "./frost.css";

const launchers = new WeakMap<Element, () => void>();

/** Only additions to a continuously visible live chat may present. History never supplies IDs. */
export function useLiveResponses(main: RefObject<HTMLElement | null>, target: string, online: boolean, liveIds: string[]) {
  const tracking = useRef({ target: "", online: false, known: new Set<string>(), queue: [] as string[] });
  const ids = JSON.stringify(liveIds);
  useLayoutEffect(() => {
    const root = main.current;
    if (!root) return;
    const state = tracking.current;
    const visible = () => online && document.visibilityState === "visible" && document.hasFocus() && root.isConnected &&
      root.checkVisibility({ visibilityProperty: true }) && !root.closest('[inert], [aria-hidden="true"]') &&
      (!document.activeElement?.closest(".chat-main") || root.contains(document.activeElement));
    const next = new Set<string>(JSON.parse(ids));
    if (state.target !== target) state.known.clear();
    if (state.target !== target || !state.online || !visible()) state.queue = [];
    else {
      state.queue = state.queue.filter(id => next.has(id));
      for (const id of next) if (!state.known.has(id)) state.queue.push(id);
    }
    for (const id of next) state.known.add(id);
    state.target = target;
    state.online = online;
    if (!state.queue.length) return;
    const observer = new MutationObserver(() => present());
    const clear = () => {
      state.queue = [];
      observer.disconnect();
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
    };
    const present = () => {
      if (!visible()) return clear();
      // The Inbox chat itself is a modal. Only a different overlay blocks its requests.
      const chatSheet = root.closest('.inbox-chat[role="dialog"]');
      if (Array.from(document.querySelectorAll('dialog[open], [role="alertdialog"], [aria-modal="true"]')).some(el => el !== chatSheet)) return;
      const buttons = Array.from(root.querySelectorAll<HTMLElement>("[data-response-id]"));
      while (state.queue.length) {
        const id = state.queue.shift();
        const button = buttons.find(el => el.dataset.responseId === id);
        if (!button || !button.checkVisibility() || button.getAttribute("aria-expanded") === "true") continue;
        const open = launchers.get(button);
        if (open) { open(); break; }
      }
      if (!state.queue.length) clear();
    };
    present();
    if (!state.queue.length) return;
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "aria-modal"] });
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      observer.disconnect();
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, [main, target, online, ids]);
}

export function FrostSheet({ title, close, children, open = true }: { title: string; close: () => void; children: ReactNode; open?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (open) dialog.showModal();
    return () => dialog.close();
  }, [open]);
  return createPortal(
    <dialog className="frost-sheet" ref={ref} aria-label={title} onCancel={event => {
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
      <button type="button" className="frost-close" aria-label="Close review" onClick={close}><X size={18} /></button>
      {children}
    </dialog>, document.body,
  );
}

export function FrostCard({ title, children, autoOpen = false, action = "Respond", keepDraft = false, onMinimize, liveId }: {
  liveId?: string;
  title: string; children: ReactNode | ((close: () => void) => ReactNode); autoOpen?: boolean; action?: string; keepDraft?: boolean; onMinimize?: () => void;
}) {
  const [open, setOpen] = useState(autoOpen);
  const trigger = useRef<HTMLButtonElement>(null);
  const interrupted = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!button || !liveId) return;
    launchers.set(button, () => {
      const current = document.activeElement;
      interrupted.current = current instanceof HTMLElement && current.matches("input,textarea,[contenteditable=true]") ? current : null;
      setOpen(true);
    });
    return () => { launchers.delete(button); };
  }, [liveId]);
  const close = () => {
    setOpen(false);
    onMinimize?.();
    const previous = interrupted.current;
    interrupted.current = null;
    requestAnimationFrame(() => {
      if (!document.hasFocus() || document.querySelector("dialog[open]")) return;
      const target = previous?.isConnected && previous.checkVisibility() ? previous : trigger.current;
      if (document.activeElement === document.body || document.activeElement === previous || document.activeElement === trigger.current)
        target?.focus({ preventScroll: true });
    });
  };
  return <>
    {action === "Respond" && liveId ? <div className="frost-launcher inline-response">
      <button ref={trigger} type="button" className="frost-trigger response-line" data-response-id={liveId}
        aria-label={action} aria-description={title} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <CircleAlert size={17} aria-hidden="true" /><span>{title}</span><ChevronRight size={15} aria-hidden="true" />
      </button>
    </div> : <div className="frost-launcher">
      {action === "Respond" ? <span className="response-line"><CircleAlert size={17} aria-hidden="true" />{title}</span> : <span>{title}</span>}
      <button ref={trigger} type="button" className="frost-trigger primary" data-response-id={liveId} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{action}</button>
    </div>}
    {(open || keepDraft) && <FrostSheet title={title} open={open} close={close}>
      {typeof children === "function" ? children(close) : children}
    </FrostSheet>}
  </>;
}
