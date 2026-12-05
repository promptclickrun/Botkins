// A routine's Runs tab ("routine-runs-v1"), as the desktop app and the phone show it. Pure logic
// only: both apps import it (the phone through a re-export), so it has no React, DOM or native
// imports. The computer makes the rows in link/routine-runs.mjs; the shapes here match it.

export const ROUTINE_RUNS_CAP = "routine-runs-v1";

export type RoutineRunOutcome = "running" | "completed" | "quiet" | "failed" | "timedOut" | "stopped" | "interrupted";

/** One run in a routine's Runs list. */
export type RoutineRunRow = {
  id: string;
  outcome: RoutineRunOutcome;
  status: string;
  trigger: "manual" | "scheduled";
  started: number;
  finished?: number;
  detail?: string;
  model?: string;
  tokens?: number;
  cost?: number;
  script?: { exitCode: number | null; timedOut?: true };
  /** Where the result went ("chat", "feed", "idea", "goal"). Left out when it stayed in the routine's chat or went nowhere. */
  delivery?: string;
  steps?: number;
};
/** One run in full: its row, the script's output and the reply. */
export type RoutineRunDetail = RoutineRunRow & { scriptOutput?: string; reply?: string };
export type RoutineRunList = { total: number; runs: RoutineRunRow[] };

export type RunTone = "working" | "ok" | "quiet" | "warning" | "failed";

/** Each outcome's label, and the tone its dot is drawn in. */
export const OUTCOMES: Record<RoutineRunOutcome, { label: string; tone: RunTone }> = {
  running: { label: "Running", tone: "working" },
  completed: { label: "Completed", tone: "ok" },
  quiet: { label: "Nothing to report", tone: "quiet" },
  failed: { label: "Failed", tone: "failed" },
  timedOut: { label: "Timed out", tone: "warning" },
  stopped: { label: "Stopped", tone: "quiet" },
  interrupted: { label: "Interrupted", tone: "warning" },
};

export type RunFilter = "all" | "completed" | "failed" | "quiet";
/** The filter chips above the list. Failed takes in every run that did not finish on its own. */
export const RUN_FILTERS: { id: RunFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "completed", label: "Completed" },
  { id: "failed", label: "Failed" },
  { id: "quiet", label: "Quiet" },
];
const FAILED: RoutineRunOutcome[] = ["failed", "timedOut", "interrupted"];

export function matchesFilter(run: Pick<RoutineRunRow, "outcome">, filter: RunFilter): boolean {
  if (filter === "all") return true;
  if (filter === "failed") return FAILED.includes(run.outcome);
  if (filter === "quiet") return run.outcome === "quiet" || run.outcome === "stopped";
  return run.outcome === "completed";
}

/** How many runs each filter holds, for the chips' counts. */
export function filterCounts(runs: Pick<RoutineRunRow, "outcome">[]): Record<RunFilter, number> {
  return Object.fromEntries(RUN_FILTERS.map(({ id }) => [id, runs.filter((run) => matchesFilter(run, id)).length])) as Record<RunFilter, number>;
}

/** A length as a clock: "0:04", "10:00", "1:02:05". A running run counts up to `now`. */
export function runLength(run: Pick<RoutineRunRow, "started" | "finished">, now = Date.now()): string {
  const end = run.finished ?? now;
  const total = Math.max(0, Math.round((end - run.started) / 1000));
  const h = Math.floor(total / 3600),
    m = Math.floor((total % 3600) / 60),
    s = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? h + ":" + two(m) + ":" + two(s) : m + ":" + two(s);
}

/** A length in words for the detail's tile: "4 s", "38 s", "2 min 5 s", "1 h 3 min". */
export function runLengthWords(run: Pick<RoutineRunRow, "started" | "finished">, now = Date.now()): string {
  const total = Math.max(0, Math.round(((run.finished ?? now) - run.started) / 1000));
  if (total < 60) return total + " s";
  if (total < 3600) return Math.floor(total / 60) + " min" + (total % 60 ? " " + (total % 60) + " s" : "");
  return Math.floor(total / 3600) + " h" + (Math.floor((total % 3600) / 60) ? " " + Math.floor((total % 3600) / 60) + " min" : "");
}

const PLACES: Record<string, string> = { chat: "a chat", feed: "Feed", idea: "Ideas", goal: "Goals" };

/** The run's second line: what started it and what came of it. Its time is shown on its own. */
export function runSummary(run: RoutineRunRow): string {
  const parts: string[] = [run.trigger === "manual" ? "Run now" : "Scheduled"];
  if (run.outcome === "running") parts.push("Working");
  else if (run.script?.timedOut) parts.push("Script stopped at the time limit");
  else if (run.script && run.script.exitCode !== 0 && run.outcome === "failed") parts.push("Script exit " + (run.script.exitCode ?? "none"));
  else if (run.detail && run.outcome !== "completed") parts.push(run.detail);
  else if (run.delivery) parts.push("Sent to " + (PLACES[run.delivery] ?? run.delivery));
  return parts.join(" · ");
}

/** Tokens in short: "820", "6.2k", "1.4M". */
export function tokensShort(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "") + "k";
  return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
}

/** The model tile: the model's name, or "Script only" for a script routine that took no model turn. */
export function runModelLabel(run: RoutineRunRow): { value: string; note: string } {
  if (run.model) return { value: run.model, note: "Model" };
  if (run.script) return { value: "Script only", note: "No model turn" };
  return { value: "None", note: "Model" };
}

/** Where the result went, for the detail's tile. */
export function runDeliveryLabel(run: RoutineRunRow): string {
  if (run.delivery) return PLACES[run.delivery] ?? run.delivery;
  if (run.outcome === "quiet") return "Nowhere";
  return "Routine chat";
}
