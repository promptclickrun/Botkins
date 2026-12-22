import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { workLayout, type WorkLayout } from "./workPane";

/** Where the work goes in the conversation `root` is: read from its own size, once per frame at most. */
export function useWorkLayout(root: RefObject<HTMLElement | null>): WorkLayout {
  const [layout, setLayout] = useState<WorkLayout>("split");
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => setLayout((last) => workLayout(el.clientWidth, el.clientHeight, last));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [root]);
  return layout;
}

/**
 * The text selected in the item, given back when what covered it closes. The press that opens a
 * detail clears a selection first, so one lost a moment before still counts.
 */
export function useKeptSelection(item: RefObject<HTMLElement | null>, covered: boolean) {
  const last = useRef<{ range: Range; lostAt?: number } | undefined>(undefined);
  const hidden = useRef(covered);
  hidden.current = covered;
  useEffect(() => {
    const changed = () => {
      if (hidden.current) return;
      const selection = getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : undefined;
      if (range && item.current?.contains(range.commonAncestorContainer)) last.current = { range: range.cloneRange() };
      else if (last.current) last.current.lostAt ??= performance.now();
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, [item]);
  useLayoutEffect(() => {
    if (!covered) return;
    const held = last.current;
    const range = held && (held.lostAt === undefined || performance.now() - held.lostAt < 1000) ? held.range : undefined;
    return () => {
      if (!range || !item.current?.contains(range.commonAncestorContainer)) return;
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
  }, [covered, item]);
}
