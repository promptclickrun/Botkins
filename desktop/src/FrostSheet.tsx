import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import "./frost.css";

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

export function FrostCard({ title, children, autoOpen = false, action = "Review", keepDraft = false, onMinimize }: {
  title: string; children: ReactNode | ((close: () => void) => ReactNode); autoOpen?: boolean; action?: string; keepDraft?: boolean; onMinimize?: () => void;
}) {
  const [open, setOpen] = useState(autoOpen);
  const close = () => { setOpen(false); onMinimize?.(); };
  return <>
    <button type="button" className="frost-trigger" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span>{title}</span><strong>{action}</strong>
    </button>
    {(open || keepDraft) && <FrostSheet title={title} open={open} close={close}>
      {typeof children === "function" ? children(close) : children}
    </FrostSheet>}
  </>;
}
