// The two controls of a dismissal, wherever what needs you is listed: put one aside, and bring it back.
import { X } from "lucide-react";
import { useEffect, useRef } from "react";
import { DISMISSED_LINE } from "../shared/dismissals";
import type { Dismissals } from "../useDismissals";
import "./dismissed.css";

export function DismissButton({ item, title, by }: { item: { ref?: string }; title: string; by: Dismissals }) {
  const { ref } = item;
  if (!ref) return null;
  return (
    <button type="button" className="face-dismiss" aria-label={"Dismiss " + title + " for today"} title="Dismiss for today, on this device" onClick={() => by.dismiss(ref)}>
      <X size={17} aria-hidden="true" />
    </button>
  );
}

/** Undo right after, then "Restore dismissed". `items` are the ones this list would show; with `undoOnly` it leaves with Undo. */
export function Dismissed({ items, by, undoOnly }: { items: readonly { ref?: string }[]; by: Dismissals; undoOnly?: boolean }) {
  const refs = items.flatMap((item) => item.ref ?? []);
  const undo = refs.filter((ref) => by.undo.includes(ref));
  const button = useRef<HTMLButtonElement>(null);
  // The Dismiss that was pressed went with its row, so the keyboard goes on from Undo.
  useEffect(() => {
    if (undo.length && document.activeElement === document.body) button.current?.focus({ preventScroll: true });
  }, [undo.join("\n")]);
  if (undo.length) return (
    <div className="face-dismissed" role="status">
      <span>{DISMISSED_LINE}</span>
      <button ref={button} type="button" onClick={() => by.restore(undo)}>Undo</button>
    </div>
  );
  if (!refs.length || undoOnly) return null;
  return <div className="face-dismissed"><button type="button" onClick={() => by.restore(refs)}>Restore dismissed ({refs.length})</button></div>;
}
