// Escape unwinds one layer at a time (spec page 24): a drawer, menu or field takes it first, and only
// a press nothing nearer wanted leaves the page or chat (FaceEscape in FaceChat.tsx).

/** Where typing or an open control keeps Escape for itself. */
const OWN = "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog'], [role='menu'], [role='listbox'], .pdf-studio";
/** Layers over the page, each closing on Escape. `data-escape` marks one that has no role of its own. */
const LAYERS = "dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true'], [role='menu'], [role='listbox'], [aria-haspopup][aria-expanded='true'], [data-escape], .face-menu-layer, .face-profile-layer";

type Press = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing" | "defaultPrevented" | "target">;
/** A layer that asks for itself (the work pane), so neither it nor a list it shows holds the press. */
type Mine = { contains(node: never): boolean };
type Page = { querySelector(selector: string): unknown; querySelectorAll(selector: string): Iterable<{ checkVisibility(): boolean }> };

/** Whether a press is a plain Escape that belongs to nothing on the page, or to nothing over `mine`. */
export function freeEscape(event: Press, page: Page, mine?: Mine | null): boolean {
  const ours = (el: unknown) => !!mine && (el === mine || ((el as Partial<Element>).role === "listbox" && mine.contains(el as never)));
  if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || event.defaultPrevented) return false;
  // Settings lies over the whole window and makes the shell inert: Escape is its own then.
  if (page.querySelector(".shell[inert]")) return false;
  const own = (event.target as { closest?: (selector: string) => unknown } | null)?.closest?.(OWN);
  if (own && !ours(own)) return false;
  // Closed menus can stay in the page; only a layer that shows counts.
  return ![...page.querySelectorAll(LAYERS)].some((layer) => !ours(layer) && layer.checkVisibility());
}

/**
 * Calls `leave` for a free Escape. Who owns the press is settled on its way down, before any layer
 * has closed: by the time it comes back up, a drawer that just closed is already gone from the page.
 */
export function onFreeEscape(leave: () => void, target: Pick<Window, "addEventListener" | "removeEventListener"> = window, page: Page = document, mine?: () => Mine | null): () => void {
  let free: Event | undefined;
  const down = (event: KeyboardEvent) => { free = freeEscape(event, page, mine?.()) ? event : undefined; };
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
