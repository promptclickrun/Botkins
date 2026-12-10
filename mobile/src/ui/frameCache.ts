// In-memory LRU cache for custom bot HTML frames (`link.frame.page`), shared between
// HtmlFrame and callers that prefetch while a route or sheet transition is animating in.
// Keyed by `frame` + optional panel `rev` so versioned panel updates and rollbacks (which
// preserve `<frameId>`) always load fresh HTML instead of stale cache entries.
import { api } from "@/state/link";
import { onComputerChange } from "@/state/store";

export type LoadedFrame = { html: string; data: unknown };

export const FRAME_CACHE_LIMIT = 24;

const pages = new Map<string, Promise<LoadedFrame>>();
onComputerChange(() => pages.clear());

export function pageOf(frame: string, rev?: number): Promise<LoadedFrame> {
  const key = rev !== undefined ? `${frame}#${rev}` : frame;
  let page = pages.get(key);
  if (page) {
    // Refresh recency in LRU order.
    pages.delete(key);
    pages.set(key, page);
    return page;
  }
  page = api["link.frame.page"](frame);
  pages.set(key, page);
  page.catch(() => pages.get(key) === page && pages.delete(key));
  if (pages.size > FRAME_CACHE_LIMIT) pages.delete(pages.keys().next().value!);
  return page;
}

/** Warms a custom view's HTML payload while the route or sheet transition is still animating in. */
export function prefetchFrame(frame: string | undefined, rev?: number) {
  if (!frame) return;
  void pageOf(frame, rev).catch(() => {});
}

/** Test helper: inspect how many frames are currently cached. */
export function cachedFrameCount(): number {
  return pages.size;
}
