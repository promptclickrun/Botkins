// In-memory LRU cache for custom bot HTML frames (`link.frame.page`), shared between
// HtmlFrame and callers that prefetch while a route or sheet transition is animating in.
import { api } from "@/state/link";
import { onComputerChange } from "@/state/store";

export type LoadedFrame = { html: string; data: unknown };

export const FRAME_CACHE_LIMIT = 24;

// A view's page never changes (a new page gets a new id), so recent ones stay warm in memory
// while the app runs and clear whenever the paired computer changes.
const pages = new Map<string, Promise<LoadedFrame>>();
onComputerChange(() => pages.clear());

export function pageOf(frame: string): Promise<LoadedFrame> {
  let page = pages.get(frame);
  if (page) {
    // Refresh recency in LRU order.
    pages.delete(frame);
    pages.set(frame, page);
    return page;
  }
  page = api["link.frame.page"](frame);
  pages.set(frame, page);
  page.catch(() => pages.get(frame) === page && pages.delete(frame));
  if (pages.size > FRAME_CACHE_LIMIT) pages.delete(pages.keys().next().value!);
  return page;
}

/** Warms a custom view's HTML payload while the route or sheet transition is still animating in. */
export function prefetchFrame(frame: string | undefined) {
  if (!frame) return;
  void pageOf(frame).catch(() => {});
}

/** Test helper: inspect how many frames are currently cached. */
export function cachedFrameCount(): number {
  return pages.size;
}
