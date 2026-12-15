import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import "./decisionPages.css";

export function DecisionPages({ children, onLastPage, className = "", label = "Request details", review = false }: {
  children: ReactNode;
  onLastPage?: (last: boolean) => void;
  className?: string;
  label?: string;
  review?: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const root = body.current!;
    const update = () => {
      const remaining = review && (!root.clientHeight || root.scrollTop + root.clientHeight < root.scrollHeight - 1);
      setMore(remaining);
      onLastPage?.(!remaining);
    };
    update();
    if (!review) return;
    const observer = new ResizeObserver(update);
    observer.observe(root);
    observer.observe(root.firstElementChild!);
    root.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", update);
    };
  }, [onLastPage, review]);
  return <>
    <div ref={body} className={`decision-pages ${className}`} role="group" aria-label={label} tabIndex={0}>
      <div className="decision-content">{children}</div>
    </div>
    {review && <small className="decision-hint" role="status">{more ? "Scroll to review the rest" : "End of review"}</small>}
  </>;
}

export function focusDecisionField(field?: HTMLElement | null) {
  field?.focus();
}

export function DecisionCode({ text }: { text: string }) {
  return <pre>{text}</pre>;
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
