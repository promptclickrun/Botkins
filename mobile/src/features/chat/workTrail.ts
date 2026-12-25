// The log the typing bubble opens. A finished turn's line uses the same groups of calls and rows for
// each helper, worker and background command.
// No React Native imports, so tests/work-trail.test.ts runs it.
import type { Run, Step } from "@/link/types";
import { type WorkEnding, type WorkHeld, workEvents, workLine } from "../../../../desktop/src/shared/workStory";
import type { FoldEntry } from "./fold";
import { classifyStep, isBridgeWrapperTool, isLookupStep } from "./activityModel";
import { crewOf, isBackground, storySteps } from "./activityStory";
import { type ChildWorkRow, type ChildWorkState, type ChildWorkStatus, filterRunForWorkerLedger, latestWords, previewWords, stateOf, waitingReasonWords, workerTree } from "./childWork";
import { activeCalls } from "./liveMark";

/** One row for work the turn started beside its own: a worker the computer lists, a helper, or a command it left running. */
export type WorkRow = {
  key: string;
  kind: "worker" | "helper" | "command";
  id: string;
  label: string;
  /** Why it waits, what it is doing, or what it came back with. */
  detail?: string;
  status: ChildWorkState;
  /** How many workers above it started it. */
  depth: number;
  started: number;
  /** The computer's row, for a worker: its page opens from it. */
  row?: ChildWorkRow;
};

export type WorkCounts = { running: number; waiting: number; failed: number };

const STATUS: Record<string, ChildWorkStatus> = { Running: "running", Done: "done", Failed: "failed", Stopped: "stopped" };

/** The turn's own calls under way, oldest first: the bubble's marks, and the log's last rows. */
export const liveCalls = (run: Run | undefined): Step[] =>
  activeCalls(run?.steps).filter(step => !isBackground(step) && (!!classifyStep(step) || isLookupStep(step)));

/** The bot's own calls for the log's groups, in order. While the turn runs (`live`) those under way have rows of their own. */
export function trailSteps(run: Run, live: boolean): Step[] {
  const now = new Set(live ? liveCalls(run) : []);
  return storySteps(run.steps, run).filter((step) => !now.has(step) && !isBridgeWrapperTool(step.name) && !(isLookupStep(step) && step.status !== "Failed"));
}

/** Interleave thoughts and calls as in the finished turn's line. What the bot said is in the chat as replies. */
export function liveEntries(steps: Step[], reasoning: Run["reasoning"], fallback?: string): FoldEntry[] {
  const entries = [
    ...(reasoning ?? []).filter(thought => thought.text.trim()).map(thought => ({
      at: thought.started, entry: { kind: "thought" as const, key: "t" + thought.id, text: thought.text },
    })),
    ...steps.map(step => ({ at: step.started, entry: { kind: "step" as const, key: "s" + step.id, step } })),
  ].sort((a, b) => a.at - b.at).map(item => item.entry);
  if (!reasoning?.length && fallback?.trim()) entries.push({ kind: "thought", key: "live", text: fallback });
  return entries;
}

/**
 * The turn's work beside its own calls, one row each: the computer's workers for this run (nested
 * under the worker that started them), then the helpers and background commands the run itself
 * lists that are not one of those workers, by when they started.
 */
export function workRows(run: Run | undefined, workers: readonly ChildWorkRow[]): WorkRow[] {
  if (!run) return [];
  const own = workers.filter((row) => row.runId === run.id && row.kind !== "agent");
  const mine = own.filter((row) => row.kind !== "command");
  const ids = new Set(mine.map((row) => row.id));
  const rows: WorkRow[] = workerTree(mine).map(({ row, indent }) => ({
    key: "w:" + row.id,
    kind: "worker",
    id: row.id,
    label: row.label,
    detail: waitingReasonWords(row) ?? previewWords(row),
    status: row.status === "running" && row.finished != null ? "done" : stateOf(row),
    depth: indent,
    started: row.started,
    row,
  }));
  // A command's own step is over once its call let it go. Only this row says how the command does.
  for (const row of own) {
    if (row.kind !== "command") continue;
    ids.add(row.id);
    rows.push({ key: "c:" + row.id, kind: "command", id: row.id, label: row.label, detail: latestWords(row), status: row.status, depth: 0, started: row.started });
  }
  for (const member of crewOf(filterRunForWorkerLedger(run, ids))?.members ?? []) {
    if (ids.has(member.id)) continue;
    ids.add(member.id);
    rows.push({
      key: (member.kind === "helper" ? "h:" : "c:") + member.id,
      kind: member.kind,
      id: member.id,
      label: member.name,
      detail: member.doing ?? (member.kind === "helper" ? member.done : undefined),
      status: member.status === "Running" && member.finished != null ? "done" : STATUS[member.status] ?? "done",
      depth: 0,
      started: member.started,
    });
  }
  return rows;
}

/** Each row counted once: running, waiting on the person (not running), failed. */
export function workCounts(rows: readonly WorkRow[]): WorkCounts {
  const count = (status: ChildWorkStatus) => rows.filter((row) => row.status === status).length;
  return { running: count("running"), waiting: count("waiting"), failed: count("failed") };
}

/** Said with the bubble: "2 in background". */
export const backgroundWords = (counts: WorkCounts): string => (counts.running ? counts.running + " in background" : "");

export const needsYouWords = (waiting: number): string => (waiting ? waiting + (waiting === 1 ? " needs you" : " need you") : "");

/** Even with history hidden, a worker can need attention. A real request launcher wins. */
export function workAlerts(rows: readonly WorkRow[], visibleRequests: ReadonlySet<string>): WorkRow[] {
  return rows.filter(row => row.status === "failed" || (row.status === "waiting" &&
    !row.row?.requests?.some(id => visibleRequests.has(id))));
}

/**
 * The line above a finished turn's reply, "Completed · 8 events · 2m 14s", with its rows counted in,
 * and the work it started that still runs after the reply. Work that waits on the person has a row of
 * its own outside the line, and the line says so.
 */
export function workedLine(
  fold: WorkHeld & { took?: number; ending?: WorkEnding },
  rows: readonly WorkRow[],
): { lead: string; running: string; spoken: string } {
  const counts = workCounts(rows);
  const said = workLine({ took: fold.took, ending: fold.ending, attention: counts.waiting > 0, events: workEvents(fold, rows.map((row) => row.id)) });
  const running = counts.running ? counts.running + " still running" : "";
  return { lead: said.lead, running, spoken: [said.spoken, running, needsYouWords(counts.waiting)].filter(Boolean).join(", ") };
}
