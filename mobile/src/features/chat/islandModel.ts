// What is left of the island (2026-12-07), which direction C of the work display replaced on
// 2026-12-09: a turn's lines in order (thoughts and steps, for the Activity rows and tests), the
// steps a turn counts, a thought's heading, and the heading the rail's live segment says while the
// bot only thinks (LiveSegment.tsx). No React Native imports, so tests/island.test.ts runs it.
import type { Run, Step } from "@/link/types";
import { foregroundStep } from "../../../../desktop/src/shared/contextRail";
import { isBridgeWrapperTool, isLookupStep, isStepCoveredByRail, stepHeadline } from "./activityModel";

export type IslandLine =
  | { kind: "step"; key: string; step: Step }
  | { kind: "thought"; key: string; id: string; heading: string; snippet: string };

const flat = (text: string) => text.replace(/\*\*|__|`/g, "").replace(/^#{1,6}\s+/gm, "").replace(/\s+/g, " ").trim();

/**
 * A thought as a row: its heading ("Comparing fares") and what follows. Models that summarize their
 * reasoning start a part with a bold heading or a Markdown one; otherwise the first sentence stands in.
 */
export function thoughtParts(text: string): { heading: string; snippet: string } {
  const body = text.trim();
  const marked = /^\*\*(.+?)\*\*[ \t]*\n?/.exec(body) ?? /^#{1,6}\s+(.+)\n?/.exec(body);
  if (marked) return { heading: flat(marked[1]), snippet: flat(body.slice(marked[0].length)) };
  const line = flat(body);
  const end = /^(.{8,60}?)[.!?:](\s|$)/.exec(line);
  if (end) return { heading: end[1], snippet: line.slice(end[0].length).trim() };
  if (line.length <= 48) return { heading: line, snippet: "" };
  const cut = line.lastIndexOf(" ", 44);
  return { heading: line.slice(0, cut > 16 ? cut : 44) + "…", snippet: line.slice(cut > 16 ? cut + 1 : 44) };
}

/**
 * Every line of a turn in the order it happened. `steps`: its tool steps; `thoughts`: its thoughts
 * with words in them. A thought and a step that started together read thought first.
 */
export function islandLines(run: Pick<Run, "steps" | "reasoning" | "teamwork" | "taskHandoffs"> | undefined, { steps, thoughts }: { steps: boolean; thoughts: boolean }): IslandLine[] {
  if (!run) return [];
  const lines: { at: number; order: number; line: IslandLine }[] = [];
  if (steps) for (const step of islandSteps(run)) lines.push({ at: step.started, order: 1, line: { kind: "step", key: "s:" + step.id, step } });
  if (thoughts)
    for (const thought of run.reasoning ?? []) {
      if (!/\S/.test(thought.text)) continue;
      lines.push({ at: thought.started, order: 0, line: { kind: "thought", key: "r:" + thought.id, id: thought.id, ...thoughtParts(thought.text) } });
    }
  lines.sort((a, b) => a.at - b.at || a.order - b.order);
  return lines.map((entry) => entry.line);
}

/** The steps the island counts and draws: not those a helper's rail covers, bridge wrappers, or quiet lookups that went fine. */
export function islandSteps(run: Pick<Run, "steps" | "teamwork" | "taskHandoffs">): Step[] {
  return (run.steps ?? []).filter((step) => !isStepCoveredByRail(step, run) && !isBridgeWrapperTool(step.name) && !(isLookupStep(step) && step.status !== "Failed"));
}

/** The heading to show while the bot only thinks: the newest line is a thought and no step runs. */
export function thinkingHeading(run: Pick<Run, "steps" | "reasoning"> | undefined): string | undefined {
  if (!run || foregroundStep(run.steps)) return undefined;
  const thought = run.reasoning?.findLast((entry) => /\S/.test(entry.text));
  if (!thought) return undefined;
  const lastStep = run.steps?.at(-1);
  if (lastStep && lastStep.started > thought.started) return undefined;
  return thoughtParts(thought.text).heading || undefined;
}

/** What the bot is doing now: its running step, else (with Work in chat on) its newest thought's heading, else what the computer says. */
export function liveDoing(run: Run | undefined, label: string, thoughts: boolean): string | undefined {
  const running = foregroundStep(run?.steps);
  if (running) return stepHeadline(running);
  return (thoughts ? thinkingHeading(run) : undefined) || label || undefined;
}
