// The Usage screen's custom range, kept while the app is open, so the range sheet (its own route)
// can hand the picked range back to the screen.
import { create } from "zustand";
import type { TimeRange } from "./view";

type RangeState = {
  /** A custom range in place of the days, or null for 7, 30 or 90 days. */
  range: TimeRange | null;
  /** When it was picked as "the last N", that span in ms, so a saved view keeps meaning "the last N". */
  last: number | null;
  set: (range: TimeRange | null, last?: number | null) => void;
};

export const useUsageRange = create<RangeState>((set) => ({
  range: null,
  last: null,
  set: (range, last = null) => set({ range, last: range ? last : null }),
}));
