// Escape unwinds one layer at a time (spec page 24): a drawer, menu or field takes it first, and only
// a press nothing nearer wanted leaves the page or chat (FaceEscape in FaceChat.tsx).

/** Where typing or an open control keeps Escape for itself. */
const OWN = "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog'], [role='menu'], [role='listbox'], .chathead-details[aria-expanded='true']";
/** Layers over the page, each closing on Escape. `data-escape` marks one that has no role of its own. */
const LAYERS = "dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true'], [role='menu'], [role='listbox'], [aria-haspopup][aria-expanded='true'], [data-escape], .face-menu-layer, .face-profile-layer";

type Press = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing" | "defaultPrevented" | "target">;
type Page = { querySelector(selector: string): unknown; querySelectorAll(selector: string): Iterable<{ checkVisibility(): boolean }> };

/** Whether a press is a plain Escape that belongs to nothing on the page. */
export function freeEscape(event: Press, page: Page): boolean {
  if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || event.defaultPrevented) return false;
  // Settings lies over the whole window and makes the shell inert: Escape is its own then.
  if (page.querySelector(".shell[inert]")) return false;
  if ((event.target as { closest?: (selector: string) => unknown } | null)?.closest?.(OWN)) return false;
  // Closed menus can stay in the page; only a layer that shows counts.
  return ![...page.querySelectorAll(LAYERS)].some((layer) => layer.checkVisibility());
}

/**
 * Calls `leave` for a free Escape. Who owns the press is settled on its way down, before any layer
 * has closed: by the time it comes back up, a drawer that just closed is already gone from the page.
 */
export function onFreeEscape(leave: () => void, target: Pick<Window, "addEventListener" | "removeEventListener"> = window, page: Page = document): () => void {
  let free: Event | undefined;
  const down = (event: KeyboardEvent) => { free = freeEscape(event, page) ? event : undefined; };
  const up = (event: KeyboardEvent) => {
    if (free !== event || event.defaultPrevented) return;
    event.preventDefault();
    leave();
  };
  target.addEventListener("keydown", down, true);
  target.addEventListener("keydown", up);
  return () => {
    target.removeEventListener("keydown", down, true);
    target.removeEventListener("keydown", up);
  };
}
