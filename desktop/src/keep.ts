// What a chat says when Botkins kept the work moving (desktop/keep-moving.mjs). The phone says the same
// words (mobile/src/features/chat/keep.ts); test/keep-moving-ui.test.mjs holds both to them.
import type { Run } from "./types";

/** The line on a question whose turn went on without an answer. */
export const DETACHED_LINE = "Waiting for your answer. Your reply starts a new turn.";

/** "↻ Kept going: 3 plan steps were open", for a run that Botkins gave more turns by itself. Nothing for any other. */
export function keptLine(run: Pick<Run, "continued"> | null | undefined): string | undefined {
  const kept = run?.continued;
  if (!kept || typeof kept.count !== "number" || kept.count < 1) return undefined;
  if (kept.reason === "next-step") return "↻ Kept going: the next step was not done yet";
  const open = kept.open;
  if (typeof open !== "number" || open < 1) return "↻ Kept going";
  return "↻ Kept going: " + open + (open === 1 ? " plan step was open" : " plan steps were open");
}
