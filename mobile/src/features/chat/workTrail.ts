// The status above Ripple opens the live trail. A finished reply uses the same groups
// of calls and rows for each helper, worker and background command.
// No React Native imports, so tests/work-trail.test.ts runs it.
import type { Run, Step } from "@/link/types";
import type { LiveUpdate } from "./turn";
import type { FoldEntry } from "./fold";
import { isBridgeWrapperTool, isLookupStep, stepHeadline } from "./activityModel";
import { crewOf, storySteps } from "./activityStory";
import { type ChildWorkRow, type ChildWorkStatus, filterRunForWorkerLedger, previewWords, waitingReasonWords, workerTree } from "./childWork";
import { foregroundStep } from "../../../../desktop/src/shared/contextRail";

/** One row for work the turn started beside its own: a worker the computer lists, a helper, or a command it left running. */
export type WorkRow = {
  key: string;
  kind: "worker" | "helper" | "command";
  id: string;
  label: string;
  /** Why it waits, what it is doing, or what it came back with. */
  detail?: string;
  status: ChildWorkStatus;
  /** How many workers above it started it. */
  depth: number;
  started: number;
  /** The computer's row, for a worker: its page opens from it. */
  row?: ChildWorkRow;
};

export type WorkCounts = { running: number; waiting: number; failed: number };

const STATUS: Record<string, ChildWorkStatus> = { Running: "running", Done: "done", Failed: "failed", Stopped: "stopped" };

/**
 * The fallback when there is no thought headline: the bot's own call under way (with Tool calls on), else what it
 * says it is doing, else "Working". Never a helper's call or a background command: those are rows.
 */
export function liveAction(run: Run | undefined, { intent, tools }: { intent?: string; tools: boolean }): string {
  const step = tools ? foregroundStep(run?.steps) : undefined;
  if (step) return stepHeadline(step);
  return intent?.replace(/\s+/g, " ").trim().replace(/(…|\.\.\.)$/, "") || "Working";
}

/** The bot's own calls for the trail's groups, in order: the call under way is the trail's last line while the turn runs (`live`). */
export function trailSteps(run: Run, live: boolean): Step[] {
  const now = live ? foregroundStep(run.steps) : undefined;
  return storySteps(run.steps, run).filter((step) => step !== now && !isBridgeWrapperTool(step.name) && !(isLookupStep(step) && step.status !== "Failed"));
}

/** Interleave thoughts and calls as in the reply fold. The active call gets its own detail row. */
export function liveEntries(steps: Step[], reasoning: Run["reasoning"], fallback?: string, updates: LiveUpdate[] = []): FoldEntry[] {
  const entries = [
    ...updates.map(({ at, key, text }) => ({ at, entry: { kind: "text" as const, key, text } })),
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
  const mine = workers.filter((row) => row.runId === run.id && row.kind !== "agent");
  const ids = new Set(mine.map((row) => row.id));
  const rows: WorkRow[] = workerTree(mine).map(({ row, indent }) => ({
    key: "w:" + row.id,
    kind: "worker",
    id: row.id,
    label: row.label,
    detail: waitingReasonWords(row) ?? previewWords(row),
    status: row.status === "running" && row.finished != null ? "done" : row.status,
    depth: indent,
    started: row.started,
    row,
  }));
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

/** The quiet second line above Ripple: "2 in background". Waiting work says so on its own, in the warning colour. */
export const backgroundWords = (counts: WorkCounts): string => (counts.running ? counts.running + " in background" : "");

export const needsYouWords = (waiting: number): string => (waiting ? waiting + (waiting === 1 ? " needs you" : " need you") : "");

/** Even with history hidden, a worker can need attention. A real request launcher wins. */
export function workAlerts(rows: readonly WorkRow[], visibleRequests: ReadonlySet<string>): WorkRow[] {
  return rows.filter(row => row.status === "failed" || (row.status === "waiting" &&
    !row.row?.requests?.some(id => visibleRequests.has(id))));
}

/**
 * The line above a finished turn's reply: "Worked for 42s", its failures (the turn's own and its
 * workers'), and the work it started that still runs or waits after the reply.
 */
export function workedLine(
  fold: { lead: string; count: string; failed: string; spoken: string },
  counts: WorkCounts,
): { lead: string; failed: string; running: string; waiting: string; spoken: string } {
  const lead = fold.lead.replace(/^Worked /, "Worked for ") || fold.count || "Show work";
  const failures = (Number.parseInt(fold.failed, 10) || 0) + counts.failed;
  const failed = failures ? failures + " failed" : "";
  const running = counts.running ? counts.running + " still running" : "";
  const waiting = needsYouWords(counts.waiting);
  // The turn's own words (its time said in full), with its failures counted again with its workers'.
  const said = fold.spoken.replace(/^Worked /, "Worked for ").split(", ").filter((part) => part !== fold.failed);
  const spoken = [...said, failed, running, waiting].filter(Boolean).join(", ");
  return { lead, failed, running, waiting, spoken };
}
