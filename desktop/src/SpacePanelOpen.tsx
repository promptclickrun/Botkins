// A panel opened as a full-screen app: edge-to-edge content with zero header bar and a floating
// glass pill of actions in the top-right corner. The panel keeps its saved state and its notes.
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { ChevronLeft, Menu, X } from "lucide-react";
import {
  isPanelFullscreenShortcut,
  isRepeatedPanelEscape,
  panelCancelAction,
  trustedFrameKeyAction,
} from "./panelOpen";
import { MOD } from "./places";

const FULLSCREEN_HINT = MOD === "⌘" ? "⇧⌘F" : "Ctrl+Shift+F";

function isTopOpenedPanel(dialog: HTMLDialogElement | null): dialog is HTMLDialogElement {
  if (!dialog?.open) return false;
  if (dialog.querySelector("dialog[open]")) return false;
  for (const other of document.querySelectorAll("dialog:modal")) {
    if (other !== dialog) return false;
  }
  return true;
}

function isFocusInPanelFrame(dialog: HTMLDialogElement): boolean {
  const active = document.activeElement;
  return active instanceof HTMLIFrameElement && dialog.contains(active) && active.closest("dialog[open]") === dialog;
}

export default function OpenedPanel({
  title,
  children,
  actions,
  navigation,
  frameIds = [],
  close,
}: {
  title: string;
  /** The full-screen app content. */
  children: ReactNode;
  /** Optional extra controls rendered inside the floating glass pill before Close. */
  actions?: ReactNode;
  navigation?: ReactNode;
  /** Active custom HTML frame ids inside this opened panel, if any. */
  frameIds?: string[];
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const closedRef = useRef(false);
  const frameKey = frameIds.join(",");

  const finishClose = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    window.botkins.setPanelOpen?.([]);
    closeRef.current();
  };

  const requestClose = () => {
    const dialog = ref.current;
    if (dialog?.open) dialog.close();
    else finishClose();
  };

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useLayoutEffect(() => {
    if (closedRef.current) return;
    window.botkins.setPanelOpen?.(frameKey ? frameKey.split(",") : []);
    return () => {
      window.botkins.setPanelOpen?.([]);
    };
  }, [frameKey]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const dialog = ref.current;
      if (!isTopOpenedPanel(dialog)) return;
      if (isFocusInPanelFrame(dialog)) return;
      if (!isPanelFullscreenShortcut(e)) return;
      const targetDialog = e.target instanceof Element ? e.target.closest("dialog[open]") : null;
      if (targetDialog && targetDialog !== dialog) return;
      const activeDialog = document.activeElement instanceof Element ? document.activeElement.closest("dialog[open]") : null;
      if (activeDialog && activeDialog !== dialog) return;
      e.preventDefault();
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const off = window.botkins.onPanelKey?.((data) => {
      const dialog = ref.current;
      if (!isTopOpenedPanel(dialog) || !isFocusInPanelFrame(dialog)) return;
      if (trustedFrameKeyAction(data?.key) === "close") requestClose();
    });
    return () => off?.();
  }, []);

  return (
    <dialog
      ref={ref}
      className="space-opened fullscreen"
      aria-label={title}
      onKeyDown={(e) => {
        const targetDialog = e.target instanceof Element ? e.target.closest("dialog[open]") : null;
        if (targetDialog && targetDialog !== e.currentTarget) return;
        if (isRepeatedPanelEscape(e)) e.preventDefault();
      }}
      onCancel={(e) => {
        if (panelCancelAction(e.target === e.currentTarget) === "ignore") e.preventDefault();
      }}
      onClose={(e) => {
        if (e.target !== e.currentTarget) return;
        finishClose();
      }}
    >
      {navigation && <>
        <div className="space-opened-actions app-back">
          <button aria-label="Menu" title="Menu" onClick={() => drawer.current?.showModal()}><Menu size={18} /></button>
          <button aria-label="Back to Spaces" title="Back to Spaces" onClick={requestClose}><ChevronLeft size={18} /><span>Spaces</span></button>
        </div>
        <dialog className="app-drawer" ref={drawer} aria-label="Side menu" onClick={event => {
          if (event.target === event.currentTarget || (event.target instanceof Element && event.target.closest("button[data-close]"))) drawer.current?.close();
        }}>
          <div><div className="sectionhead"><h2>Botkins</h2><button aria-label="Close menu" data-close><X size={18} /></button></div>{navigation}</div>
        </dialog>
      </>}
      <div className="space-opened-actions">
        {actions}
        {!navigation && <button
          type="button"
          className="space-opened-close"
          aria-label="Close"
          title={"Close (" + FULLSCREEN_HINT + ")"}
          onClick={requestClose}
        >
          <X size={17} aria-hidden="true" />
        </button>}
      </div>
      <div className="space-opened-panel">{children}</div>
    </dialog>
  );
}
