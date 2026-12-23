// The Face menu: Home and five places (spec page 6). Home is the roster; the menu is a route
// to management and shared work. The primary bot is a shortcut on Home, never a sixth destination.

import { ChevronRight, Hash, House, LayoutGrid, Search, SlidersHorizontal, Smartphone, Store, Workflow, X, type LucideIcon } from "lucide-react";
import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from "react";
import { MOD } from "../places";
import { FACE_MOTION } from "../shared/face";

export type FacePlace = "Bots" | "Channels" | "Flows" | "Marketplace" | "Settings";
const ICONS: Record<FacePlace, LucideIcon> = { Bots: LayoutGrid, Channels: Hash, Flows: Workflow, Marketplace: Store, Settings: SlidersHorizontal };
const ORDER: FacePlace[] = ["Bots", "Channels", "Flows", "Marketplace", "Settings"];

export default function FaceMenu({ places, notes, search, home, pair, close, returnFocus }: {
  /** The places this person may open, by name. */
  places: Partial<Record<FacePlace, () => void>>;
  /** How many things wait in a place, such as a team request in Settings. */
  notes?: Partial<Record<FacePlace, number>>;
  /** Opens search: the pointer's way to ⌘K / Ctrl+K. */
  search?: () => void;
  /**
   * Pair a phone, while no phone is paired yet: a control, not a sixth place (Face spec, Five
   * places). It goes once a phone is paired; Settings › Devices › Phone stays its home.
   */
  pair?: () => void;
  /** Home, first in the list when the menu was opened somewhere else. */
  home?: () => void;
  close: () => void;
  /** Gets focus back when the menu closes without going anywhere. */
  returnFocus?: HTMLElement | null;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const closing = useRef(false);

  useEffect(() => {
    (panel.current?.querySelector<HTMLElement>("button.face-menu-row") ?? panel.current?.querySelector<HTMLElement>("button"))?.focus();
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, []);

  // Closing slides the sheet back out; leaving for a place switches at once.
  const dismiss = () => {
    if (closing.current) return;
    closing.current = true;
    const el = panel.current?.parentElement;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return close();
    el.setAttribute("data-closing", "");
    window.setTimeout(close, FACE_MOTION.panel * 0.6);
  };
  const leave = (run: () => void) => {
    close();
    run();
  };

  // A modal sheet keeps focus inside it; Escape unwinds it.
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      dismiss();
      return;
    }
    if (event.key !== "Tab") return;
    const items = [...(panel.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="face-menu-layer" onKeyDown={key}>
      <div className="face-menu-scrim" onClick={dismiss} aria-hidden="true" />
      <div ref={panel} className="face-menu" role="dialog" aria-modal="true" aria-labelledby="face-menu-title">
        <header>
          <h2 id="face-menu-title">Botkins</h2>
          {search && <button type="button" className="face-menu-close" aria-label="Search" title={"Search (" + MOD + "K)"} onClick={() => leave(search)}><Search size={19} aria-hidden="true" /></button>}
          <button type="button" className="face-menu-close" aria-label="Close menu" onClick={dismiss}><X size={20} aria-hidden="true" /></button>
        </header>
        <nav aria-label="Places">
          {home && (
            <button type="button" className="face-menu-row" style={{ "--i": 0 } as CSSProperties} onClick={() => leave(home)}>
              <House size={21} aria-hidden="true" />
              <span>Home</span>
              <ChevronRight size={18} aria-hidden="true" className="face-menu-chev" />
            </button>
          )}
          {ORDER.filter((p) => places[p]).map((place, i) => {
            const Icon = ICONS[place];
            return (
              <button key={place} type="button" className="face-menu-row" style={{ "--i": home ? i + 1 : i } as CSSProperties} onClick={() => leave(places[place]!)}>
                <Icon size={21} aria-hidden="true" />
                <span>{place}</span>
                {!!notes?.[place] && <small className="face-num" aria-label={notes[place] + " waiting"}>{notes[place]}</small>}
                <ChevronRight size={18} aria-hidden="true" className="face-menu-chev" />
              </button>
            );
          })}
        </nav>
        {pair && (
          <button type="button" className="face-menu-pair" onClick={() => leave(pair)}>
            <Smartphone size={17} aria-hidden="true" />
            Pair a phone
          </button>
        )}
      </div>
    </div>
  );
}
