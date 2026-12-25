// A bot's page in the work pane (PageView.tsx), as pure rules: the box each size draws it in, and
// what is said when the bot changes it while it is open.

export type PageSize = "phone" | "tablet" | "full";

const DEVICE = { phone: { width: 393, height: 852 }, tablet: { width: 834, height: 1194 } } as const;
/** Room around a phone or a tablet. */
const MARGIN = 16;

export type PageBox = { width: number; height: number; scale: number; left: number; top: number };

/**
 * Where the page is drawn in a pane this large: its own width and height in CSS pixels, then scaled
 * down (never up) and centered. Full is the pane itself.
 */
export function pageBox(size: PageSize, width: number, height: number): PageBox {
  if (size === "full") return { width, height, scale: 1, left: 0, top: 0 };
  const device = DEVICE[size];
  const w = Math.max(1, width - 2 * MARGIN), h = Math.max(1, height - 2 * MARGIN);
  const scale = Math.min(1, w / device.width);
  const tall = Math.min(device.height, Math.round(h / scale));
  return { width: device.width, height: tall, scale, left: (width - device.width * scale) / 2, top: Math.max(MARGIN, (height - tall * scale) / 2) };
}

/** What the pane shows of a file: which saved version (null: the file as it is now) and its bytes' version. */
export type PageShown = { at: number | null; version: string };

/** What to say when `next` takes the place of `last`: only a page that changed under the person is news. */
export function updateNote(last: PageShown | undefined, next: PageShown, versions: number | undefined): string {
  if (!last || last.at !== null || next.at !== null || last.version === next.version) return "";
  return versions && versions > 1 ? "Updated to version " + versions : "Updated";
}
