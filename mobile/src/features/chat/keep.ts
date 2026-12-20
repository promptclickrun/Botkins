// Match the desktop app's `keptLine` in desktop/src/keep.ts.
import type { Run } from "@/link/types";

/**
 * The quiet line in the timeline of a run the computer gave more turns by itself: "↻ Kept going: 3 plan
 * steps were open". Nothing for a run that wasn't continued, and for a computer that sends no such field.
 */
export function keptLine(run: Pick<Run, "continued"> | null | undefined): string | undefined {
  const kept = run?.continued;
  if (!kept || typeof kept.count !== "number" || kept.count < 1) return undefined;
  if (kept.reason === "next-step") return "↻ Kept going: the next step was not done yet";
  const open = kept.open;
  if (typeof open !== "number" || open < 1) return "↻ Kept going";
  return "↻ Kept going: " + open + (open === 1 ? " plan step was open" : " plan steps were open");
}
