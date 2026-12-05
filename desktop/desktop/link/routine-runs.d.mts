export const ROUTINE_RUNS: "routine-runs-v1";
export const ROUTINE_RUNS_MAX: number;
export const ROUTINE_RUN_TEXT: number;

/** How a routine run ended, in one word the apps style by. */
export type RoutineRunOutcome = "running" | "completed" | "quiet" | "failed" | "timedOut" | "stopped" | "interrupted";

/** One run in a routine's Runs list ("routine-runs-v1"). */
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
  /** Where the result went: "chat", "feed", "idea" or "goal". Left out when it stayed in the routine's chat or went nowhere. */
  delivery?: string;
  steps?: number;
};
/** One run in full: its row, the script's output and the reply. */
export type RoutineRunDetail = RoutineRunRow & { scriptOutput?: string; reply?: string };
export type RoutineRunList = { total: number; runs: RoutineRunRow[] };

type RunState = { chats?: unknown[]; runs?: unknown[] };
export function routineRunOutcome(run: unknown): RoutineRunOutcome;
export function routineRunRow(run: unknown): RoutineRunRow;
export function routineRuns(state: RunState, chatId: string, limit?: number): RoutineRunList | null;
export function routineRunDetail(state: RunState, chatId: string, runId: string, readStep?: (runId: string, stepId: string) => { output?: string } | null): RoutineRunDetail | null;
