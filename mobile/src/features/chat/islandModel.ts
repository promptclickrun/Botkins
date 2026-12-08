// The island (owner-approved redesign, 2026-12-07; mocks/tool-folder/video-match.html): every turn in a
// one-bot chat shows its work as the island under its newest text. Collapsed it is the chip: a thin
// spinner and the step the bot is on ("Reading the release notes"), or "<Bot> needs you" while it waits
// on the person, and "✓ Worked 42s · 9 steps" once the turn ends. Expanded it is the card: the bot,
// a status badge, the step it is on in a gray well, a progress bar with one segment per step sized by
// how long it took, the newest 3 finished steps (a tap opens an inspector), and a footer to the full
// activity. It starts expanded when Steps or Thinking is Open, and collapsed otherwise; a tap flips it.
// Group chats keep their old rule: the island only when Steps or Thinking is Open.
// No React Native imports, so tests/island.test.ts runs it. Island.tsx draws it.
import type { Run, Step } from "@/link/types";
import { isBridgeWrapperTool, isLookupStep, isStepCoveredByRail } from "./activityModel";
import { spentTime, stepCount } from "./fold";

type IslandPrefs = { steps: string; thinking: string };

/** The island is used in every one-bot chat. A group chat keeps the old rule: Open on Steps or Thinking. */
export const islandOn = ({ group, steps, thinking }: IslandPrefs & { group: boolean }): boolean => !group || steps === "show" || thinking === "show";

/**
 * Whether a turn's island starts as the card. Open on Steps or Thinking: yes. Steps on Failed only:
 * collapsed until a step fails, then expanded. Otherwise the chip. A tap on it overrides this per turn.
 */
export const islandExpandedByDefault = ({ steps, thinking, failed }: IslandPrefs & { failed: boolean }): boolean =>
  steps === "show" || thinking === "show" || (steps === "failed" && failed);

/** A turn's island is open: what the person chose for it, else the default. */
export const islandOpen = (chosen: boolean | undefined, byDefault: boolean): boolean => chosen ?? byDefault;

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

/**
 * The chip's and the "Now" row's words while the turn runs. Waiting on the person: "<Bot> needs you".
 * Else the running step's headline, else the newest thought's heading (`heading`), else "<Bot> is
 * working". A group chat, or a bot without a name, says it without one. Never a timer of made-up phases.
 */
export function islandLabel({ name, waiting, step, heading }: { name?: string; waiting: boolean; step?: string; heading?: string }): string {
  if (waiting) return name ? name + " needs you" : "Needs you";
  if (step) return step;
  if (heading) return heading;
  return name ? name + " is working" : "Working";
}

/** The heading to show while the bot only thinks: the newest line is a thought and no step runs. */
export function thinkingHeading(run: Pick<Run, "steps" | "reasoning"> | undefined): string | undefined {
  if (!run || run.steps?.some((step) => step.status === "Running")) return undefined;
  const thought = run.reasoning?.findLast((entry) => /\S/.test(entry.text));
  if (!thought) return undefined;
  const lastStep = run.steps?.at(-1);
  if (lastStep && lastStep.started > thought.started) return undefined;
  return thoughtParts(thought.text).heading || undefined;
}

/** "0:07", "1:05", "1:02:09": the island's clock. */
export function islandClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? hours + ":" + String(minutes).padStart(2, "0") + ":" + seconds : minutes + ":" + seconds;
}

/** How long the turn ran, from its own timestamps: to `finished` once it ended, else to `now`. */
export const turnElapsed = (run: Pick<Run, "time" | "finished">, now: number): number => Math.max(0, (run.finished ?? now) - run.time);

/** How a turn ended, as the run says it (`run.ending`, or turn.ts `endingOf` for an older computer). */
export type IslandEnding = "failed" | "timed-out" | "interrupted" | "stopped";

/**
 * Where the island stands: running, waiting on the person, finished, or ended without finishing.
 * Stopped, interrupted and timed out are amber ("stopped"); a failed turn is red. Never "Finished"
 * for a turn that didn't finish (desktop/src/island.ts islandStatus).
 */
export type IslandStatus = { key: "run" | "wait" | "done" | "stopped" | "failed"; label: string };
export function islandStatus({ live, waiting, ending }: { live: boolean; waiting: boolean; ending?: IslandEnding | null }): IslandStatus {
  if (live) return waiting ? { key: "wait", label: "Needs you" } : { key: "run", label: "Running" };
  if (ending === "stopped") return { key: "stopped", label: "Stopped" };
  if (ending === "interrupted") return { key: "stopped", label: "Interrupted" };
  if (ending === "timed-out") return { key: "stopped", label: "Timed out" };
  if (ending === "failed") return { key: "failed", label: "Failed" };
  return { key: "done", label: "Finished" };
}

/**
 * The receipt under a finished turn's answer: "Worked 42s · 9 steps", "Thought 12s", or the count
 * alone. A turn that ended without finishing leads with how: "Stopped after 42s · 9 steps", or
 * "Stopped · 9 steps" with no time.
 */
export function receiptLine({ took, steps, onlyThinking, outcome }: { took?: number; steps: number; onlyThinking: boolean; outcome?: string }): string {
  const timed = !!took && took > 0;
  const lead = outcome ? (timed ? outcome + " after " + spentTime(took) : outcome) : timed ? (onlyThinking ? "Thought " : "Worked ") + spentTime(took) : "";
  return [lead, stepCount(steps)].filter(Boolean).join(" · ") || "Show work";
}

/** The words a screen reader hears first: the outcome, then the receipt, without saying it twice. */
export const outcomeFirst = (outcome: string, line: string): string => (line.startsWith(outcome) ? line : outcome + ", " + line);

/** "2.4s" under ten seconds, "14s" under a minute, "1m 5s" past it: how long one step took. */
export function tookText(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) return (Math.round(seconds * 10) / 10).toFixed(1) + "s";
  return seconds < 60 ? Math.round(seconds) + "s" : spentTime(ms);
}

export type Segment = { key: string; grow: number; tone: "current" | "waiting" | "done" | "failed" | "finished" };

/** The shortest a segment is drawn, in seconds, so a step that took no time still shows. */
const MIN_GROW = 0.4;

/**
 * The progress bar: one segment per step, each as wide as its share of the time (flex-grow = its
 * seconds). The running step is the current one (or waiting, amber, while the person is needed);
 * those done are gray, a failed one red; once the turn ends, every segment is green.
 */
export function progressSegments(steps: Step[], { now, waitingStepId, finished, ended = false }: { now: number; waitingStepId?: string; finished: boolean; /** It ended without finishing: no segment is current, and none turns green. */ ended?: boolean }): Segment[] {
  return steps.map((step) => {
    const end = step.finished ?? (finished || ended ? step.started : now);
    const grow = Math.max(MIN_GROW, (end - step.started) / 1000);
    const tone: Segment["tone"] = finished ? "finished" : step.status === "Failed" ? "failed" : ended ? "done" : step.status === "Running" ? (step.id === waitingStepId ? "waiting" : "current") : step.status === "Failed" ? "failed" : "done";
    return { key: step.id, grow: Math.round(grow * 10) / 10, tone };
  });
}

/** The newest `max` finished steps, newest first: the card's list. */
export const recentSteps = (steps: Step[], max = 3): Step[] => steps.filter((step) => step.status !== "Running").slice(-max).reverse();

/** The inspector's four cells for one step: when it started in the turn, how long it took, its share of the turn, and its state. */
export function stepFacts(step: Step, turn: { start: number; total: number }): { started: string; took: string; share: string; state: string } {
  const took = (step.finished ?? step.started) - step.started;
  const offset = Math.max(0, Math.floor((step.started - turn.start) / 1000));
  const share = turn.total > 0 ? Math.round((took / turn.total) * 100) : 0;
  return {
    started: "+" + Math.floor(offset / 60) + ":" + String(offset % 60).padStart(2, "0"),
    took: step.finished ? tookText(took) : "–",
    share: step.finished ? Math.min(100, share) + "%" : "–",
    state: step.status === "Done" || step.status === "Completed" ? "Done" : step.status,
  };
}

/**
 * The quiet status line over the message box while a turn runs. It shows only when the person has
 * scrolled up into history (away from the latest content, matching the carousel tuck) and any live
 * island is out of view, so it never says what an island in view already says.
 */
export const capsuleShown = ({ working, island, islandInView, away }: { working: boolean; island: boolean; islandInView: boolean; away: boolean }): boolean =>
  working && away && (!island || !islandInView);
