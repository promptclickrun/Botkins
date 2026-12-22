// The work pane beside a chat (src/SidePane.tsx draws it), as pure rules: when there is room to
// split (Face spec pages 15, 24 and 25), how the space is shared, and what is on top of what.
// The pane holds one work item (a panel, a file, a pull request, a screen…). Details (the profile,
// the model, a turn's activity) lie over it for a while; closing them gives the same item back.

/** Room for the chat and the work side by side: the conversation's own size, never the window's. */
export const SPLIT_WIDTH = 720;
export const SPLIT_HEIGHT = 500;
/** Below this width a sheet's margins are worth more to its content. */
const PAGE_WIDTH = 560;

export type WorkLayout = "split" | "sheet" | "page";

/**
 * Where the work goes for a conversation of this size. One exact edge with no memory: the pane never
 * changes the size it is measured by, so resizing across the edge can't make it flap. A size of zero
 * (a minimized window) is no answer, and the last one stands.
 */
export function workLayout(width: number, height: number, last: WorkLayout = "sheet"): WorkLayout {
  const w = Math.floor(width), h = Math.floor(height);
  if (!(w > 0 && h > 0)) return last;
  if (w >= SPLIT_WIDTH && h >= SPLIT_HEIGHT) return "split";
  return h < SPLIT_HEIGHT || w < PAGE_WIDTH ? "page" : "sheet";
}

/** The work's share of the space before the person moves the divider: 42 / 58. */
export const WORK_SHARE = 0.58;
const CHAT_MIN = 300;
const WORK_MIN = 340;

/** The work's width in a split `space` wide, for a remembered share of it. */
export function workSize(space: number, share: number = WORK_SHARE) {
  const max = Math.max(0, space - CHAT_MIN);
  const min = Math.min(max, WORK_MIN);
  const clamp = (width: number) => Math.round(Math.min(max, Math.max(min, width)));
  const fair = Number.isFinite(share) && share > 0 && share < 1 ? share : WORK_SHARE;
  return { min, max, clamp, width: clamp(space * fair) };
}

/* ------------------------------------------------------------------ what shows */

/** Views the app keeps beside the panels bots opened. `file` is one file; the others name themselves. */
export type WorkItem = "file" | "files" | "artifacts" | "pdf" | "pull" | "app" | "computer";
export type WorkDetailId = "chat" | "plan" | "activity" | "crew" | "route" | "agents" | "file" | "hosted";

export type WorkState = {
  /** The item in the pane: a panel's id, or one of WorkItem. */
  item?: string;
  /** What lies over it, innermost last. */
  details: readonly WorkDetailId[];
};

export const NO_WORK: WorkState = { details: [] };
export const workShown = (work: WorkState) => work.item !== undefined || work.details.length > 0;
/** The view in front, and whether it only covers an item. */
export const workFront = (work: WorkState): string | undefined => work.details.at(-1) ?? work.item;

/** Opening an item is a choice: details that lay over the last one go. */
export const openItem = (_work: WorkState, item: string): WorkState => ({ item, details: [] });
/** From the chat: this detail alone, over whatever item is open. */
export const openDetail = (work: WorkState, detail: WorkDetailId): WorkState => ({ ...work, details: [detail] });
/** From inside a detail: one step further in. Going to one already underneath goes back to it. */
export function enterDetail(work: WorkState, detail: WorkDetailId): WorkState {
  const at = work.details.indexOf(detail);
  return { ...work, details: at < 0 ? [...work.details, detail] : work.details.slice(0, at + 1) };
}
export const backDetail = (work: WorkState): WorkState => ({ ...work, details: work.details.slice(0, -1) });
/** The close button and Escape: the details first, then the item. */
export const closeTop = (work: WorkState): WorkState => work.details.length ? { ...work, details: [] } : NO_WORK;
/** The hosted detail (a profile, the model) closed by whoever owns it. */
export const dropDetail = (work: WorkState, detail: WorkDetailId): WorkState =>
  work.details.includes(detail) ? { ...work, details: work.details.filter((d) => d !== detail) } : work;

type Panel = { id: string; kind: string };
const live = (panel: Panel) => panel.kind === "screen" || panel.kind === "device";
/** The panel to open when nobody named one: the one in front, else the newest that isn't a live screen. */
export function frontPanel<T extends Panel>(panels: readonly T[], active?: string | null): T | undefined {
  return panels.find((p) => p.id === active) ?? panels.filter((p) => !live(p)).at(-1) ?? panels.at(-1);
}

/* ------------------------------------------------------------------ authors */

export type Author = { id: string; name: string };
/** Who a part of the work names as its author: an id, or a name when only one member has it. */
export function authorIn<T extends Author>(members: readonly T[], said: unknown): T | undefined {
  if (typeof said !== "string" || !said.trim()) return undefined;
  const word = said.trim();
  const exact = members.find((m) => m.id === word);
  if (exact) return exact;
  const named = members.filter((m) => m.name.localeCompare(word, undefined, { sensitivity: "accent" }) === 0);
  return named.length === 1 ? named[0] : undefined;
}
