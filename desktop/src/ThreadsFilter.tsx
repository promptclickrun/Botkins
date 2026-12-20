// The Threads view picker: one glass pill over a chat list (the Threads page and the list beside an
// open chat) that opens a menu of every view, All, Running, Unread, Archived and each section, in
// the person's order with their counts and a check on the one shown. The menu scrolls up and down
// however many sections there are. The first view is the one Threads opens on.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Check, ChevronDown, Repeat, Star } from "lucide-react";
import { chipOrderMoved, chipOrderWith, type ChatChip, type ChatFilter } from "./chatSections";

/** Keeps the menu this far inside the window, and this far from its pill. */
const MARGIN = 8;
const GAP = 6;

const countOf = (chip: ChatChip) => (chip.count ? " · " + chip.count : "");

/**
 * The pill and its menu. Picking a view shows it and closes the menu. A view is dragged into order,
 * Alt+Up / Alt+Down move the focused one, and Make default view, Move up and Move down move the one
 * shown; those keep the menu open so the new order is in view. `saveOrder` gets the whole order to
 * keep (`settings.chatChipOrder`, synced to the phone). `routines` adds "Show routine chats".
 */
export function ThreadsFilter({
  chips,
  filter,
  setFilter,
  saved,
  saveOrder,
  routines,
}: {
  chips: ChatChip[];
  filter: ChatFilter;
  setFilter: (f: ChatFilter) => void;
  saved?: readonly string[];
  saveOrder: (order: string[]) => void;
  routines?: { on: boolean; toggle: () => void };
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });
  const [dragged, setDragged] = useState<ChatFilter | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [said, setSaid] = useState("");
  const pill = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const current = chips.find((chip) => chip.value === filter) ?? chips[0];
  const at = current ? chips.indexOf(current) : -1;

  const close = (refocus = true) => {
    setOpen(false);
    setPlace({ visibility: "hidden" });
    setDragged(null);
    setOver(null);
    if (refocus) pill.current?.focus();
  };
  const moveTo = (value: ChatFilter, index: number) => {
    const order = chipOrderWith(chips, value, index, saved);
    if (!order) return;
    const label = chips.find((chip) => chip.value === value)?.label ?? "";
    setSaid(index === 0 ? label + " is now the default view." : label + " moved to place " + (index + 1) + ".");
    saveOrder(order);
  };
  const moveBy = (value: ChatFilter, by: -1 | 1) => {
    const from = chips.findIndex((chip) => chip.value === value);
    if (chipOrderMoved(chips, value, by, saved)) moveTo(value, from + by);
  };

  // Placed under the pill, or over it when there is more room there; taller lists scroll inside.
  useLayoutEffect(() => {
    if (!open || !pill.current || !box.current) return;
    const anchor = pill.current.getBoundingClientRect();
    const menu = box.current;
    const views = menu.firstElementChild as HTMLElement;
    const width = menu.offsetWidth;
    // Its whole height, though the views may already be scrolling inside it.
    const height = menu.scrollHeight - views.clientHeight + views.scrollHeight;
    const left = Math.max(MARGIN, Math.min(anchor.left, innerWidth - width - MARGIN));
    const below = innerHeight - anchor.bottom - GAP - MARGIN;
    const above = anchor.top - GAP - MARGIN;
    if (below >= Math.min(height, 220) || below >= above) setPlace({ left, top: anchor.bottom + GAP, maxHeight: below, minWidth: anchor.width });
    else setPlace({ left, top: anchor.top - GAP - Math.min(height, above), maxHeight: above, minWidth: anchor.width });
  }, [open, chips.length, !!routines]);

  // The shown view has the focus once the menu is placed, scrolled into view.
  const focused = useRef(false);
  useEffect(() => {
    if (!open) focused.current = false;
    if (!open || focused.current || place.visibility === "hidden") return;
    focused.current = true;
    const checked = box.current?.querySelector<HTMLElement>('[role=menuitemradio][aria-checked="true"]');
    checked?.focus({ preventScroll: true });
    checked?.scrollIntoView({ block: "nearest" });
  }, [open, place]);

  // A press outside, the window losing focus or resizing, or the page scrolling under it closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (target: EventTarget | null) => !box.current?.contains(target as Node) && !pill.current?.contains(target as Node);
    const away = (e: PointerEvent) => outside(e.target) && close(false);
    const scrolled = (e: Event) => e.target !== box.current && !box.current?.contains(e.target as Node) && close(false);
    const dismiss = () => close(false);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [open]);

  function keys(e: ReactKeyboardEvent<HTMLDivElement>) {
    // A move the view can't make is aria-disabled, not disabled, so the focus stays on it.
    const items = [...box.current!.querySelectorAll<HTMLButtonElement>("[role^=menuitem]")];
    const now = items.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (i: number) => {
      const item = items[(i + items.length) % items.length];
      item?.focus();
      item?.scrollIntoView({ block: "nearest" });
    };
    const view = (document.activeElement as HTMLElement | null)?.dataset.view as ChatFilter | undefined;
    if (e.altKey && view && (e.key === "ArrowUp" || e.key === "ArrowDown")) moveBy(view, e.key === "ArrowUp" ? -1 : 1);
    else if (e.key === "ArrowDown") focus(now + 1);
    else if (e.key === "ArrowUp") focus(now - 1);
    else if (e.key === "Home") focus(0);
    else if (e.key === "End") focus(items.length - 1);
    else if (e.key === "Escape") close();
    else if (e.key === "Tab") {
      // The menu is portaled to the end of the page. Continue native tab order from the pill.
      close();
      e.stopPropagation();
      return;
    }
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  if (!current) return null;
  const end = () => {
    setDragged(null);
    setOver(null);
  };
  return (
    <div className="threads-filter">
      <button
        ref={pill}
        type="button"
        className="threads-filter-pill"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={"Show chats: " + current.label + (current.count ? ", " + current.count : "")}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(e) => {
          if (open || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
          e.preventDefault();
          setOpen(true);
        }}
      >
        <span className="threads-filter-label">{current.label}</span>
        {!!current.count && <small className="threads-filter-count">{current.count}</small>}
        <ChevronDown size={14} className="threads-filter-chevron" aria-hidden="true" />
      </button>
      <span className="threads-filter-said" aria-live="polite">
        {said}
      </span>
      {open &&
        createPortal(
          <div
            ref={box}
            className="agent-menu threads-filter-menu"
            role="menu"
            aria-label="Show chats"
            style={place}
            onKeyDown={keys}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="threads-filter-views" role="group" aria-label="Views">
              {chips.map((chip, i) => {
                const target = over === i && dragged !== null && dragged !== chip.value;
                return (
                  <button
                    key={chip.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={chip === current}
                    aria-label={chip.label + countOf(chip) + (i === 0 ? ", default view" : "")}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    data-view={chip.value}
                    title={i === 0 ? "Default view. Drag to reorder." : "Drag to reorder. The first view is the default."}
                    className={"threads-filter-row" + (dragged === chip.value ? " dragging" : "") + (target ? " drop-target" : "")}
                    draggable={chips.length > 1}
                    onClick={() => {
                      setFilter(chip.value);
                      close();
                    }}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", chip.value);
                      setDragged(chip.value);
                    }}
                    onDragOver={(e) => {
                      if (dragged === null) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (over !== i) setOver(i);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      // Dropped on a view, the dragged one takes its place.
                      if (dragged !== null && dragged !== chip.value) moveTo(dragged, i);
                      end();
                    }}
                    onDragEnd={end}
                  >
                    <Check size={15} className="threads-filter-check" aria-hidden="true" />
                    <span>{chip.label}</span>
                    {i === 0 && chips.length > 1 && <Star size={12} className="threads-filter-default" aria-hidden="true" />}
                    {!!chip.count && <small className="threads-filter-count">{chip.count}</small>}
                  </button>
                );
              })}
            </div>
            {routines && (
              <>
                <hr />
                <button type="button" role="menuitemcheckbox" aria-checked={routines.on} onClick={routines.toggle}>
                  <Repeat size={15} aria-hidden="true" />
                  <span>Show routine chats</span>
                  {routines.on && <Check size={15} className="threads-filter-on" aria-hidden="true" />}
                </button>
              </>
            )}
            {chips.length > 1 && (
              <>
                <hr />
                <button type="button" role="menuitem" aria-disabled={at === 0} onClick={() => at > 0 && moveTo(current.value, 0)}>
                  <Star size={15} aria-hidden="true" />
                  <span>Make default view</span>
                </button>
                <button type="button" role="menuitem" aria-disabled={at === 0} onClick={() => at > 0 && moveBy(current.value, -1)}>
                  <ArrowUp size={15} aria-hidden="true" />
                  <span>Move up</span>
                </button>
                <button type="button" role="menuitem" aria-disabled={at === chips.length - 1} onClick={() => at < chips.length - 1 && moveBy(current.value, 1)}>
                  <ArrowDown size={15} aria-hidden="true" />
                  <span>Move down</span>
                </button>
              </>
            )}
          </div>,
          pill.current?.closest("dialog") ?? document.body,
        )}
    </div>
  );
}
