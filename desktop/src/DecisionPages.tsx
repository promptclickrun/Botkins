import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import "./decisionPages.css";

// Keep the actual controls mounted: a page change must not clear native fields,
// drop them from FormData, or copy secure input into React state.
export function DecisionPages({ children, onLastPage, className = "", label = "Request details", review = false }: {
  children: ReactNode;
  onLastPage?: (last: boolean) => void;
  className?: string;
  label?: string;
  review?: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  const navigate = useRef<(index: number) => void>(() => {});
  const [page, setPage] = useState({ index: 0, total: 1, more: false });

  useLayoutEffect(() => {
    const root = body.current!;
    const dock = root.closest<HTMLElement>(".composewrap");
    let rows: HTMLElement[] = [];
    let pages: HTMLElement[][] = [];
    let current = -1;
    let first: HTMLElement | undefined;
    const update = () => {
      const more = review && root.scrollTop + root.clientHeight < root.scrollHeight - 1;
      setPage(old => old.index === current && old.total === pages.length && old.more === more ? old : { index: current, total: pages.length, more });
      onLastPage?.(!more && current === pages.length - 1);
    };
    const show = (index: number) => {
      if (!pages[index]) return;
      const visible = new Set(pages[index]);
      for (const row of rows) row.toggleAttribute("data-off-page", !visible.has(row));
      if (first !== pages[index][0]) root.scrollTop = 0;
      first = pages[index][0];
      current = index;
      update();
    };
    navigate.current = index => {
      show(index);
      root.focus({ preventScroll: true });
    };
    const measure = () => {
      const anchor = rows.find(row => row.contains(document.activeElement)) ?? first;
      // Leave room for the actual composer (including attachments) and controls.
      if (dock) {
        const room = dock.getBoundingClientRect().bottom - dock.offsetHeight + root.offsetHeight;
        const reserve = root.nextElementSibling?.matches(".decision-nav") ? 0 : 34;
        root.style.setProperty("--decision-room", `${Math.max(90, Math.floor(room - reserve - 18))}px`);
      }
      const limit = parseFloat(getComputedStyle(root).maxHeight);
      let used = 0;
      pages = [[]];
      for (const row of rows) {
        const height = Math.ceil(row.getBoundingClientRect().height);
        if (used && used + height > limit) {
          pages.push([]);
          used = 0;
        }
        pages[pages.length - 1].push(row);
        used += height;
      }
      show(anchor ? Math.max(0, pages.findIndex(p => p.includes(anchor))) : 0);
    };
    const reveal = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (event.type === "invalid" && root.querySelector(":invalid") !== target) return;
      const index = pages.findIndex(p => p.some(row => row.contains(target)));
      if (index !== -1 && index !== current) show(index);
    };
    const observer = new ResizeObserver(measure);
    const collect = () => {
      observer.disconnect();
      rows = Array.from(root.querySelectorAll<HTMLElement>(":scope > :not([data-page-group]), :scope > [data-page-group] > *"));
      rows.forEach(row => observer.observe(row));
      if (dock) observer.observe(dock);
      measure();
    };
    collect();
    const changes = new MutationObserver(collect);
    changes.observe(root, { childList: true, subtree: true });
    window.addEventListener("resize", measure);
    root.addEventListener("invalid", reveal, true);
    if (review) root.addEventListener("scroll", update);
    root.addEventListener("decision-reveal", reveal);
    return () => {
      observer.disconnect();
      changes.disconnect();
      window.removeEventListener("resize", measure);
      root.removeEventListener("invalid", reveal, true);
      root.removeEventListener("scroll", update);
      root.removeEventListener("decision-reveal", reveal);
    };
  }, [onLastPage, review]);

  return <>
    <div ref={body} className={`decision-pages ${className}`} role="group" aria-label={label} tabIndex={0}>{children}</div>
    {(page.total > 1 || page.more) && <div className="decision-nav">
      <button type="button" aria-label="Previous page" disabled={!page.index} onClick={() => navigate.current(page.index - 1)}><ChevronLeft size={16} />Previous</button>
      <span role="status">{page.more ? "Scroll to review the rest" : `Page ${page.index + 1} of ${page.total}`}</span>
      <button type="button" aria-label="Next page" disabled={page.more || page.index === page.total - 1} onClick={() => navigate.current(page.index + 1)}>Next<ChevronRight size={16} /></button>
    </div>}
  </>;
}

export function focusDecisionField(field?: HTMLElement | null) {
  field?.dispatchEvent(new Event("decision-reveal", { bubbles: true }));
  field?.focus();
}

// Keep line endings, including blank lines, so a script is shown verbatim.
export function DecisionCode({ text }: { text: string }) {
  const parts = text.match(/(?:[^\n]*\n|[^\n]+$){1,4}/g);
  return <pre data-page-group="">{parts?.map((part, i) => <span key={i}>{part}</span>)}</pre>;
}

export function RequestDetails({ text, expanded }: { text: string; expanded: boolean }) {
  const [open, setOpen] = useState(expanded);
  return <>
    <button type="button" className="ask-context-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} className={open ? "open" : undefined} aria-hidden="true" /> Full request
    </button>
    {open && <DecisionCode text={text} />}
  </>;
}
