// The one frame for a Face page (spec pages 6, 24 and 36): Bots, Channels, Flows, Marketplace and
// everything reached from them. A floating menu and a way back sit over the page's own title and
// content, in Face's type and color. The shell provides the menu and Home (FaceFrame), so a page
// gives only what is its own.
//
//   <FacePage title="Channels" back={{ label: "Home", go: home }} actions={<FaceAction …/>}>…</FacePage>

import { ChevronLeft, Menu } from "lucide-react";
import { createContext, useContext, useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { FaceColors } from "../shared/face";
import { FaceEscape, faceVars } from "./FaceChat";
import "./facePage.css";

/** What the window gives every Face page: its menu, and the way back to where the page was opened from (Home at the end). */
export const FaceFrame = createContext<{ menu: (trigger: HTMLElement) => void; back: { label: string; go: () => void } } | null>(null);

/** Where back goes, with the place's name for the button; a function alone reads “Back”. */
export type FaceBack = (() => void) | { label: string; go: () => void };

export type FacePageProps = {
  title: string;
  /** The way out, also Escape's. Without it the page goes back where it was opened from. `false` for a page with nothing behind it. */
  back?: FaceBack | false;
  /** The bot or channel Lead whose color the page wears (shared/face faceColors). */
  accent?: FaceColors;
  /** The page's own controls, at the trailing edge of the bar. */
  actions?: ReactNode;
  /** `wide` lets a board or canvas use the whole window rather than the reading column. */
  wide?: boolean;
  /** For content that scrolls or lays itself out in the whole window: it gets the room under the bar, where the title moves. */
  fill?: boolean;
  /** The content draws its own heading: the title is said, not shown. */
  quiet?: boolean;
  children: ReactNode;
};

export function FacePage({ title, back, accent, actions, wide, fill, quiet, children }: FacePageProps) {
  const frame = useContext(FaceFrame);
  const heading = useRef<HTMLHeadingElement>(null);
  const out = back === false ? undefined : typeof back === "function" ? { label: "", go: back } : back ?? frame?.back;
  const name = <h1 ref={heading} tabIndex={-1} className={quiet ? "visually-hidden" : undefined}>{title}</h1>;
  // A page opened from a menu or a link starts at its title, for a keyboard and a screen reader.
  useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className={"face-page" + (wide ? " wide" : "") + (fill ? " fill" : "")} data-accent={accent ? "" : undefined} aria-label={title}
      style={accent && faceVars(accent)}>
      {out && <FaceEscape home={out.go} />}
      <div className="face-page-bar">
        {frame && (
          <button type="button" className="face-round" aria-label="Menu" title="Menu" aria-haspopup="dialog" onClick={(e) => frame.menu(e.currentTarget)}>
            <Menu size={20} aria-hidden="true" />
          </button>
        )}
        {out && (
          <button type="button" className="face-pill" aria-label={out.label ? "Back to " + out.label : "Back"} onClick={out.go}>
            <ChevronLeft size={17} aria-hidden="true" />{out.label || "Back"}
          </button>
        )}
        {fill && name}
        {actions && <div className="face-page-actions">{actions}</div>}
      </div>
      {fill ? <div className="content face-page-fill">{children}</div> : (
        <div className="face-page-scroll">
          <div className="face-page-column">
            {name}
            {children}
          </div>
        </div>
      )}
    </section>
  );
}

/** A labeled action for the page's bar. `primary` for the one thing the page is mostly for. */
export function FaceAction({ primary, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type="button" {...props} className={"face-pill" + (className ? " " + className : "")} data-primary={primary ? "" : undefined} />;
}

export default FacePage;
