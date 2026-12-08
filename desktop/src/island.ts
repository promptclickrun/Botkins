// What the activity island shows (ActivityIsland.tsx): every one-bot turn's work, as a chip
// (collapsed) or a card (expanded). The chip is one line: a spinner and the label of what the bot
// does now, then "Worked 42s · 9 steps". The card adds the Now row, a progress bar of one segment
// per step sized by its duration, the newest three finished steps and a step inspector. Kept
// apart from React so the rules are tested alone.
import type { Reasoning, Step } from "./types";

export type IslandLine =
  | { kind: "step"; key: string; step: Step }
  | { kind: "thought"; key: string; heading: string; snippet: string; text: string }
  | { kind: "update"; key: string; text: string };

/** What the bot wrote before it moved on, for a finished turn's receipt. */
export type IslandUpdate = { key: string; at: number; text: string };

/** "12s", "1m 51s" or "1h 4m". */
export function duration(ms: number) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m " + (s % 60) + "s";
  return Math.floor(m / 60) + "h " + (m % 60) + "m";
}

/** Reasoning summaries mark their headings with Markdown bold; the island shows plain text. */
function plain(text: string) {
  return text.replace(/\*\*(.+?)\*\*/g, "$1");
}

/**
 * A thought as one row: its heading and a snippet of what follows. A summary that starts with a
 * bold heading uses it; otherwise the first sentence (or line) is the heading.
 */
export function thoughtParts(text: string): { heading: string; snippet: string } {
  const value = text.trim();
  const bold = /^\*\*(.+?)\*\*\s*/.exec(value);
  let heading: string;
  let rest: string;
  if (bold) {
    heading = bold[1];
    rest = value.slice(bold[0].length);
  } else {
    const line = value.split("\n")[0];
    const sentence = /^(.{8,80}?[.!?])(\s|$)/.exec(line);
    heading = sentence ? sentence[1] : line;
    rest = value.slice(heading.length);
  }
  return { heading: plain(heading).trim().replace(/[.:]$/, ""), snippet: plain(rest).replace(/\s+/g, " ").trim() };
}

/**
 * The turn's lines in the order they happened: its steps and, when `thoughts`, its thoughts.
 * `keep` leaves out steps the chat never shows (a tool's quiet bookkeeping).
 */
export function islandLines(
  run: { steps?: Step[]; reasoning?: Reasoning[] },
  { thoughts, keep = () => true, updates = [] }: { thoughts: boolean; keep?: (step: Step) => boolean; updates?: IslandUpdate[] },
): IslandLine[] {
  const timed: { at: number; order: number; line: IslandLine }[] = [];
  if (thoughts) {
    (run.reasoning ?? []).forEach((reasoning, index) => {
      if (!reasoning.text.trim()) return;
      timed.push({ at: reasoning.started, order: index, line: { kind: "thought", key: "thought-" + reasoning.id, text: reasoning.text, ...thoughtParts(reasoning.text) } });
    });
  }
  // A finished turn's updates, where they came. One that came with a step reads first, as in the chat.
  const offset = timed.length;
  updates.forEach((update, index) => {
    if (update.text.trim()) timed.push({ at: update.at, order: offset + index, line: { kind: "update", key: "update-" + update.key, text: update.text.trim() } });
  });
  const stepsFrom = offset + updates.length;
  (run.steps ?? []).forEach((step, index) => {
    if (keep(step)) timed.push({ at: step.started, order: stepsFrom + index, line: { kind: "step", key: "step-" + step.id, step } });
  });
  // A thought and a step that start together: the thought led to the step.
  return timed.sort((a, b) => a.at - b.at || a.order - b.order).map((item) => item.line);
}

/**
 * The label of the chip and the card's Now row, always from the run itself. Waiting on the person
 * comes first; then the running step's headline; then, while the bot only thinks (its newest line is
 * a thought), that thought's heading; otherwise "<Bot> is working". `lines` are every line in order,
 * with the thoughts only when the person shows thinking. `headline` names a step (stepHeadline).
 */
export function islandLabel({ who, waiting, lines, headline = (step) => step.label }: { who: string; waiting: boolean; lines: IslandLine[]; headline?: (step: Step) => string }): string {
  if (waiting) return who + " needs you";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.kind === "step" && line.step.status === "Running") return headline(line.step) || who + " is working";
  }
  const last = lines.at(-1);
  if (last?.kind === "thought" && last.heading) return last.heading;
  return who + " is working";
}

export type IslandStatus = { key: "run" | "wait" | "done" | "failed"; label: string };

/** The card's badge: Running (blue), Needs you (amber), Finished (green), or how it ended. */
export function islandStatus({ live, waiting, failed, ending }: { live: boolean; waiting: boolean; failed?: boolean; ending?: "failed" | "timed-out" | "interrupted" | "stopped" }): IslandStatus {
  if (live) return waiting ? { key: "wait", label: "Needs you" } : { key: "run", label: "Running" };
  if (ending === "stopped") return { key: "failed", label: "Stopped" };
  if (ending === "interrupted") return { key: "failed", label: "Interrupted" };
  if (ending === "timed-out") return { key: "failed", label: "Timed out" };
  if (failed || ending === "failed") return { key: "failed", label: "Failed" };
  return { key: "done", label: "Finished" };
}

/** Starts as the card (expanded) when Steps or Thinking is Open, else as the chip. */
export function islandExpandedByDefault({ steps, thinking }: { steps?: string; thinking?: string }): boolean {
  return steps === "open" || thinking === "open";
}

/** "0:07", "1:42" or "1:02:05": the card's clock and the inspector's offsets. */
export function clock(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? h + ":" + String(m).padStart(2, "0") + ":" + s : m + ":" + s;
}

/** When a step started, from the start of its turn: "+0:04". */
export function startedOffset(step: Pick<Step, "started">, turnStart: number) {
  return "+" + clock(step.started - turnStart);
}

/** How long a step ran, in ms: to `now` while it runs. */
export function stepMs(step: Pick<Step, "started" | "finished">, now: number) {
  return Math.max(0, (step.finished ?? now) - step.started);
}

/** A step's share of its whole turn, as a whole percent (0 to 100). */
export function stepShare(step: Pick<Step, "started" | "finished">, turnMs: number, now: number) {
  if (!(turnMs > 0)) return 0;
  return Math.min(100, Math.max(0, Math.round((stepMs(step, now) / turnMs) * 100)));
}

export type SegmentTone = "done" | "current" | "wait" | "failed" | "finished";
export type Segment = { key: string; grow: number; tone: SegmentTone };

/** The shortest a segment grows, so a quick step still shows. */
const MIN_SEGMENT_MS = 400;

/**
 * The card's progress bar: one segment per step, its flex-grow the step's duration. The running
 * step is current (or waiting, amber, while the bot waits on the person), finished ones are done
 * (or failed), and a finished turn is all green. Before the first step one segment stands in.
 */
export function progressSegments(steps: Step[], { now, waiting, finished }: { now: number; waiting: boolean; finished: boolean }): Segment[] {
  if (!steps.length) return [{ key: "none", grow: 1, tone: finished ? "finished" : waiting ? "wait" : "current" }];
  return steps.map((step) => {
    const grow = Math.max(MIN_SEGMENT_MS, stepMs(step, now));
    const tone: SegmentTone = finished ? "finished" : step.status === "Running" ? (waiting ? "wait" : "current") : step.status === "Failed" ? "failed" : "done";
    return { key: step.id, grow, tone };
  });
}

/** The newest finished steps, newest first: the card lists three. */
export function recentSteps(steps: Step[], count = 3): Step[] {
  return steps.filter((step) => step.status !== "Running").slice(-count).reverse();
}

/** A receipt keeps the outcome even if the run has no recorded duration. */
export function receiptLabel(ms: number | undefined, steps: number, outcome?: string) {
  const count = steps ? steps + (steps === 1 ? " step" : " steps") : "";
  const heading = ms === undefined ? outcome : (outcome ? outcome + " after " : "Worked ") + duration(ms);
  return [heading, count].filter(Boolean).join(" · ") || "Worked";
}

/**
 * Compact summary for the always-on "Turn activity" message menu item, independent of Steps/Thinking display settings.
 * Returns undefined when the run has no inspectable activity.
 */
export function runActivityMenuSummary(
  run: {
    time: number;
    finished?: number;
    usage?: { durationMs?: number };
    steps?: Step[];
    reasoning?: Reasoning[];
    agents?: unknown[];
    todos?: unknown[];
    teamwork?: unknown[];
    taskHandoffs?: unknown[];
    summary?: string;
    usedTools?: string[];
  },
  hasInterimUpdates = false,
): { detail?: string; failed: boolean } | undefined {
  const steps = run.steps ?? [];
  const hasWork =
    steps.length > 0 ||
    !!run.reasoning?.some((r) => r.text.trim()) ||
    !!run.agents?.length ||
    !!run.todos?.length ||
    !!run.teamwork?.length ||
    !!run.taskHandoffs?.length ||
    !!run.summary ||
    !!run.usedTools?.length ||
    hasInterimUpdates;
  if (!hasWork) return undefined;
  const elapsed = run.finished === undefined ? run.usage?.durationMs : run.finished - run.time;
  const timeText = elapsed !== undefined ? duration(elapsed) : undefined;
  const ownSteps = steps.filter((step) => !step.agentId && !step.background);
  const stepCount = ownSteps.length || steps.length || (run.usedTools?.length ?? 0);
  const countText = stepCount ? `${stepCount} ${stepCount === 1 ? "step" : "steps"}` : undefined;
  const detail = [timeText, countText].filter(Boolean).join(" · ") || undefined;
  return { detail, failed: false };
}
