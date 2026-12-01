import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export type NavItem = {
  key: string;
  title: string;
  subtitle?: ReactNode;
  leading?: ReactNode;
  /** A short value before the chevron: a count. */
  count?: number;
  /** What the count is, read after it by a screen reader ("turns today"). */
  countLabel?: string;
};

/**
 * Rows that each open a page one level deeper, drawn as a grouped list (a title, a line under it,
 * a count and a chevron). Like Tanrei's List, the list is one tab stop (a roving tabindex) that the
 * arrow keys, Home, End and typeahead move without wrapping, and each row is one pressable target.
 * `focusKey` focuses that row when the list mounts: the row a page was opened from, on Back.
 */
export function NavList({
  label,
  items,
  focusKey,
  onOpen,
}: {
  label: string;
  items: NavItem[];
  focusKey?: string | null;
  onOpen: (key: string) => void;
}) {
  const start = Math.max(0, items.findIndex((item) => item.key === focusKey));
  const [tabStop, setTabStop] = useState(start);
  const rows = useRef<(HTMLButtonElement | null)[]>([]);
  const stop = Math.min(tabStop, items.length - 1);

  useLayoutEffect(() => {
    if (focusKey && items[start]?.key === focusKey) rows.current[start]?.focus();
    // Only on mount: Back remounts the list.
  }, []);

  const move = (to: number) => {
    const next = Math.max(0, Math.min(items.length - 1, to));
    setTabStop(next);
    rows.current[next]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowDown") move(index + 1);
    else if (e.key === "ArrowUp") move(index - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(items.length - 1);
    else if (e.key.length === 1 && /\S/.test(e.key)) {
      const letter = e.key.toLowerCase();
      const hit = items.map((_, i) => (index + 1 + i) % items.length).find((i) => items[i].title.toLowerCase().startsWith(letter));
      if (hit === undefined) return;
      move(hit);
    } else return;
    e.preventDefault();
  };

  return (
    <div role="list" aria-label={label} className="nav-list">
      {items.map((item, index) => (
        <div role="listitem" key={item.key} className="set-row nav-item">
          <NavRow
            item={item}
            tabIndex={index === stop ? 0 : -1}
            buttonRef={(el) => {
              rows.current[index] = el;
            }}
            onFocus={() => setTabStop(index)}
            onKeyDown={(e) => onKeyDown(e, index)}
            onPress={() => onOpen(item.key)}
          />
        </div>
      ))}
    </div>
  );
}

function NavRow({
  item,
  tabIndex,
  buttonRef,
  onFocus,
  onKeyDown,
  onPress,
}: {
  item: NavItem;
  tabIndex: number;
  buttonRef: (el: HTMLButtonElement | null) => void;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  onPress: () => void;
}) {
  const id = useId();
  const described = [item.subtitle != null && id + "-sub", item.count != null && id + "-count"].filter(Boolean).join(" ");
  return (
    <button
      ref={buttonRef}
      type="button"
      className="nav-row"
      data-key={item.key}
      tabIndex={tabIndex}
      aria-labelledby={id + "-name"}
      aria-describedby={described || undefined}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={onPress}
    >
      {item.leading && <span className="nav-row-leading">{item.leading}</span>}
      <span className="set-label nav-row-text">
        <span id={id + "-name"} className="set-name nav-row-title" title={item.title}>
          {item.title}
        </span>
        {item.subtitle != null && (
          <small id={id + "-sub"} className="nav-row-sub">
            {item.subtitle}
          </small>
        )}
      </span>
      <span className="nav-row-trailing">
        {item.count != null && (
          <span id={id + "-count"} className="nav-row-count">
            {item.count}
            {item.countLabel && <span className="visually-hidden"> {item.countLabel}</span>}
          </span>
        )}
        <ChevronRight size={16} aria-hidden="true" className="nav-row-chevron" />
      </span>
    </button>
  );
}

/**
 * A page one level under a NavList: a Back button and a heading that takes focus when the page
 * opens. Escape goes back too, before it reaches what would close Settings.
 */
export function NavPage({
  back,
  title,
  onBack,
  headingRef,
  children,
}: {
  back: string;
  title: string;
  onBack: () => void;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  children: ReactNode;
}) {
  const own = useRef<HTMLHeadingElement>(null);
  const heading = headingRef ?? own;
  useLayoutEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div
      className="nav-page"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        onBack();
      }}
    >
      <div>
        <button type="button" className="nav-back" onClick={onBack}>
          <ChevronLeft size={15} aria-hidden="true" />
          {back}
        </button>
      </div>
      <h3 ref={heading} tabIndex={-1} className="nav-page-title">
        {title}
      </h3>
      {children}
    </div>
  );
}
