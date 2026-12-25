// An HTML file at full size, as plain logic: the box it is drawn in, what the device calls itself, and
// its source as the Code button shows it. No React Native imports, so the tests run it.
import { type PageScreen, pageScreen } from "../../../../desktop/src/shared/pagePreview";
import { chatHeaderEdges, type WindowBox } from "../../ui/duoLayout";
import type { Rect } from "../../ui/shape";
import type { FaceLayout } from "../face/layout/geometry";
import { sizeWords, TEXT_LIMIT } from "./logic";

export type PageArea = {
  /** Where the page and its buttons go, in the window. It reaches the window's edges, never past a rail or a fold. */
  rect: Rect;
  /** Room at the top for the status bar or a camera. */
  top: number;
  /** Room at the bottom for the home indicator or the system's buttons. */
  foot: number;
  /** From the area's bottom to the window's: a keyboard covers that much less of it. */
  below: number;
};

/** The room an HTML file has: the whole window, or one side of the fold, or the pane beside a chat. */
export function pageArea(box: WindowBox, layout: FaceLayout, duo: boolean): PageArea {
  const { usable, work } = layout;
  const side = work ?? usable;
  const top = box.insets.top + chatHeaderEdges(box, duo).top;
  const table = !!work && layout.kind === "table";
  const height = table ? work.y + work.height : box.height;
  return {
    rect: { x: side.x, y: 0, width: side.width, height },
    top,
    foot: table ? 0 : box.height - usable.y - usable.height,
    below: box.height - height,
  };
}

/** What this device is called to a bot that checks its page. */
export function screenLabel({ ios, tablet, duo, width, height, folded }: { ios: boolean; tablet: boolean; duo: boolean; width: number; height: number; folded: boolean }): string {
  if (duo) return folded ? "iPhone Duo half open" : Math.max(width, height) >= 800 ? "iPhone Duo open" : "iPhone Duo folded";
  if (ios) return tablet ? "iPad" : "iPhone";
  return tablet ? "Android tablet" : "Android phone";
}

/** The width a card's picture is drawn at: this phone's, and never wider than a phone, so its text can be read. */
export const cardWidth = (usable: number) => Math.round(Math.max(320, Math.min(430, usable)));
export const cardScreen = (label: string, usable: number): PageScreen | undefined => pageScreen(label, cardWidth(usable), cardWidth(usable) * 1.25);

/** Pictures and fonts written into a page are long runs no one reads: each is its start and its size. */
const INLINE_DATA = /(\bdata:[\w.+-]+\/[\w.+-]+[^,"'`)\s<>]{0,80},)([^"'`)\s<>]{240,})/g;

/** A page's source to read: its inline files shortened, then at most `TEXT_LIMIT` of it. */
export function pageSource(html: string): { text: string; cut: boolean } {
  const text = html.replace(INLINE_DATA, (_all, start: string, data: string) => start + "…" + sizeWords(data.length));
  return text.length > TEXT_LIMIT ? { text: text.slice(0, TEXT_LIMIT), cut: true } : { text, cut: false };
}

/** A page's own color (`rgb(…)`) as #rrggbb. None when it is see-through. */
export function pageColor(color: string): string | undefined {
  const [r, g, b, a = 1] = (color.match(/[\d.]+/g) ?? []).map(Number);
  if (r === undefined || g === undefined || b === undefined || a < 0.5) return undefined;
  return "#" + [r, g, b].map((c) => Math.round(Math.min(255, c)).toString(16).padStart(2, "0")).join("");
}

/** What is said when a new version took the open page's place. */
export const updatedNote = (before: number | undefined, versions: number | undefined) => (versions && versions > (before ?? 1) ? "Updated to version " + versions : "Page updated");
