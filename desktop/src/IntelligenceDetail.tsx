import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { State } from "./types";
import "./intelligence.css";

/** Null is local; a missing selection in unified mode must not fall back to local. */
export function settingsComputer(state: State) {
  const remote = state.remote;
  if (!remote?.unified) return remote?.using ?? null;
  if (!remote.settingsHost || remote.settingsHost === "local") return null;
  return remote.unifiedHosts?.find((h) => h.id === remote.settingsHost);
}

/** Keep drill-downs local to their Settings pane. Return focus to the exact row that opened one. */
export function useDetail() {
  const [page, setPage] = useState("");
  const previous = useRef("");
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const pane = root.current;
    const target = page
      ? pane?.querySelector<HTMLElement>("[data-detail-back]")
      : Array.from(pane?.querySelectorAll<HTMLElement>("[data-detail]") ?? []).find((el) => el.dataset.detail === previous.current);
    previous.current = page;
    target?.focus();
    target?.scrollIntoView({ block: page ? "start" : "nearest" });
  }, [page]);
  const back = () => setPage("");
  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!page || e.key !== "Escape" || e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
    // Let the native dialog dispatch cancel before a containing page handles Escape.
    if (e.target instanceof Element && e.target.closest("dialog[open]")) return;
    if (e.target instanceof HTMLInputElement && e.target.type === "search" && e.target.value) return;
    e.preventDefault();
    e.stopPropagation();
    back();
  }
  return { page, open: setPage, back, pane: { ref: root, onKeyDown: keyDown } };
}

export function DetailBack({ to, back }: { to: string; back: () => void }) {
  return (
    <button type="button" className="set-link intelligence-back" data-detail-back onClick={back}>
      <ChevronLeft size={16} aria-hidden="true" />
      Back to {to}
    </button>
  );
}

export function DetailRow({
  id,
  title,
  detail,
  leading,
  open,
  disabled,
}: {
  id: string;
  title: string;
  detail?: string;
  leading?: ReactNode;
  open: (page: string) => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="set-row set-row-link" data-detail={id} onClick={() => open(id)} disabled={disabled}>
      {leading}
      <span className="set-label">
        <span className="set-name">{title}</span>
        {detail && <small>{detail}</small>}
      </span>
      <ChevronRight size={16} aria-hidden="true" className="set-chevron" />
    </button>
  );
}
