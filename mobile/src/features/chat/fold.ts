// Display choices and the words for a turn’s activity rail.
import type { Run, Step } from "@/link/types";
import { isBridgeWrapperTool, isLookupStep, toolKind } from "./activityModel";

/** Settings › Chat › Steps. folded (the default): one line per turn, the activity rail a tap deeper. show (Open): the live island (islandModel.ts). failed: failed steps only. */
export type StepsChoice = "folded" | "show" | "failed";
const CHOICES: readonly StepsChoice[] = ["folded", "show", "failed"];

/** Settings › Chat › Thinking. show (Open): the island's lines of thought. folded: the activity rail. hide: nowhere. */
export type ThinkingChoice = "show" | "folded" | "hide";

/*
 * Which choice a saved record means. Folded, one quiet line per turn with the full activity one tap
 * deeper, is the default for Steps and for Thinking (quiet turns, 2026-12-05); Open, the island, is
 * a choice a person makes in Settings › Chat:
 * - Steps: a choice counts once `stepsPicked` is set (setChatPrefs sets it). Without it, whatever is
 *   saved was a default, so it becomes Folded. A picked value that is no longer a choice (the old
 *   "summary" or "hide") reads as Folded, which is what it looked like.
 * - Thinking: a choice counts once `thinkingPicked` is set. Without it, a saved "hide" stays (it was
 *   never a default); anything else was a default and becomes Folded.
 * A computer that already keeps a chat display sends its own choice, and that wins (settingsSync.ts).
 */
export function settleSteps(saved: { steps?: unknown; stepsPicked?: unknown }): StepsChoice {
  if (saved.stepsPicked !== true) return "folded";
  return CHOICES.includes(saved.steps as StepsChoice) ? (saved.steps as StepsChoice) : "folded";
}

export function settleThinking(saved: { thinking?: unknown; thinkingPicked?: unknown }): ThinkingChoice {
  const value = saved.thinking;
  if (saved.thinkingPicked === true) return value === "folded" || value === "hide" || value === "show" ? value : "show";
  return value === "hide" ? "hide" : "folded";
}

/** One thing in a fold, in the order it happened. */
export type FoldEntry =
  /** Text the bot wrote before it moved on (an interim message, or a piece the phone noted). */
  | { kind: "text"; key: string; text: string }
  | { kind: "thought"; key: string; text: string }
  | { kind: "step"; key: string; step: Step }
  /** Where the person steered or answered; their message itself stays in the chat. */
  | { kind: "person"; key: string; text: string };

/** "52s", "1m 15s", "1h 1m". */
export function spentTime(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return Math.floor(seconds / 3600) + "h " + Math.floor((seconds % 3600) / 60) + "m";
}

export const stepCount = (steps: number): string => steps ? steps + (steps === 1 ? " step" : " steps") : "";

type FoldFacts = { took?: number; steps: number; onlyThinking: boolean };

export function foldParts({ took, steps, onlyThinking }: FoldFacts): { lead: string; count: string } {
  const count = stepCount(steps);
  const lead = took && took > 0 ? (onlyThinking ? "Thought for " : "Worked for ") + spentTime(took) : "";
  return { lead: lead || (count ? "" : "Show work"), count };
}

export function foldLine(facts: FoldFacts): string {
  const { lead, count } = foldParts(facts);
  return [lead, count].filter(Boolean).join(" · ");
}

export const liveLine = (steps: number) => [statusLead(), stepCount(steps)].filter(Boolean).join(" · ");

/** The words beside the bot's face and its typing dots: what it says it is doing, else "Working…". The count is a pill of its own. */
export function statusLead(intent?: string): string {
  return intent?.trim() || "Working…";
}

/** Compact inline footer label for a finished folded turn: "42s · 7 steps". */
export function inlineFoldLabel(fold: { line: string; run: Run }): { label: string; failed: boolean } {
  const compact = fold.line.replace(/^Worked(?: for)?\s+/i, "").replace(/^Thought for\s+/i, "Thought ");
  const failedDispatches = (fold.run.teamwork ?? []).some((ask) => ask.status === "failed");
  return { label: compact || fold.line, failed: failedDispatches };
}

/** Summary for the always-on "Turn activity" entry in a held reply's menu; undefined when the run has no activity. */
export function runActivityMenuSummary(run: Run | undefined): { detail?: string; failed: boolean } | undefined {
  if (!run) return undefined;
  const steps = (run.steps ?? []).filter((step) => !isBridgeWrapperTool(step.name) && !(isLookupStep(step) && step.status !== "Failed"));
  const usedTools = (run.usedTools ?? []).filter((name) => toolKind(name) !== null);
  const thoughts = (run.reasoning ?? []).filter((entry) => entry.text.trim().length > 0);
  const hasActivity = steps.length > 0
    || thoughts.length > 0
    || !!run.agents?.length
    || !!run.todos?.length
    || !!run.teamwork?.length
    || !!run.taskHandoffs?.length
    || !!run.summary
    || usedTools.length > 0;
  if (!hasActivity) return undefined;
  const totalSteps = steps.length || usedTools.length;
  if (run.status === "Working") {
    return { detail: liveLine(totalSteps), failed: false };
  }
  const took = run.finished ? run.finished - run.time : run.usage?.durationMs;
  const timeText = took && took > 0 ? spentTime(took) : "";
  const parts = [timeText, stepCount(totalSteps)].filter(Boolean);
  return { detail: parts.join(" · ") || undefined, failed: false };
}
