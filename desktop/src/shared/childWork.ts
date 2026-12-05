// Subagents and teammate workers ("child-work-v1"), as Threads, Activity and the chat strip show
// them on the desktop app and the phone. Pure logic only: both apps import it (the phone through a
// re-export), so it has no React, DOM or native imports. The row type is written here once and
// matches `ChildWork` in each app's types (desktop/desktop/child-work.mjs makes the rows).

export type ChildWorkStatus = "running" | "waiting" | "done" | "failed" | "stopped";
export type ChildWorkStepView = { id: string; label: string; status?: string; started?: number; finished?: number };
export type ChildWorkRow = {
  id: string;
  kind: "subagent" | "teammate" | "helper";
  label: string;
  chatId: string;
  runId: string;
  botId?: string;
  workerBotId?: string;
  host?: string;
  model?: string;
  status: ChildWorkStatus;
  started: number;
  finished?: number;
  intent?: string;
  latest?: ChildWorkStepView;
  steps: number;
  detail?: string;
  stoppable?: boolean;
  /** The ids of the requests it waits on (`status` "waiting"): they are among the chat's requests. */
  requests?: string[];
};

export const CHILD_WORK_CAP = "child-work-v1";

/** Whether a worker still works: it runs, or waits on the person. */
export const isWorking = (row: Pick<ChildWorkRow, "status">) => row.status === "running" || row.status === "waiting";

/** The status in words, sentence case, as a badge says it. */
export const statusWords: Record<ChildWorkStatus, string> = {
  running: "Running",
  waiting: "Waiting on you",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

/** The badge tone of a status (STYLE.md: accent in progress, warning needs attention). */
export const statusTone: Record<ChildWorkStatus, "accent" | "warning" | "positive" | "negative" | "neutral"> = {
  running: "accent",
  waiting: "warning",
  done: "positive",
  failed: "negative",
  stopped: "neutral",
};

/** What kind of worker it is, in words. */
export const kindWords = (row: Pick<ChildWorkRow, "kind" | "host">) =>
  row.kind === "teammate" ? (row.host ? "Teammate on " + row.host : "Teammate") : row.kind === "subagent" ? "Subagent" : "Helper";

/**
 * The model a worker runs on, short: "gpt-5.2" for "openai/gpt-5.2". A teammate on another
 * computer has no model here (that computer chose it), so it says where it runs instead.
 */
export function modelWords(row: Pick<ChildWorkRow, "model" | "host">): string {
  if (row.model) return row.model.includes("/") ? row.model.slice(row.model.indexOf("/") + 1) : row.model;
  return row.host ? "Runs on " + row.host : "Model not reported";
}

/** How long it ran, or has run so far: "45s", "4m 12s", "1h 5m". */
export function elapsedWords(row: Pick<ChildWorkRow, "started" | "finished">, now = Date.now()): string {
  const seconds = Math.max(0, Math.round(((row.finished ?? now) - row.started) / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return Math.floor(seconds / 3600) + "h " + Math.floor((seconds % 3600) / 60) + "m";
}

/** The line under a worker's name: its latest step, what it is doing, or why it ended. */
export function latestWords(row: ChildWorkRow): string {
  if (row.status === "failed" || row.status === "stopped") return row.detail ?? statusWords[row.status];
  return row.latest?.label ?? row.intent ?? (isWorking(row) ? "Starting" : row.steps + (row.steps === 1 ? " step" : " steps"));
}

/** One chat's workers, working ones first, each part newest first. */
export function workersOf(list: readonly ChildWorkRow[] | undefined, chatId: string): ChildWorkRow[] {
  const mine = (list ?? []).filter((row) => row.chatId === chatId);
  const newest = (a: ChildWorkRow, b: ChildWorkRow) => b.started - a.started;
  return [...mine.filter(isWorking).sort(newest), ...mine.filter((row) => !isWorking(row)).sort(newest)];
}

/** Every chat that has workers, by chat id, for a list of chats to look up once. */
export function workersByChat(list: readonly ChildWorkRow[] | undefined): Map<string, ChildWorkRow[]> {
  const out = new Map<string, ChildWorkRow[]>();
  for (const row of list ?? []) {
    const chat = out.get(row.chatId);
    if (chat) chat.push(row);
    else out.set(row.chatId, [row]);
  }
  for (const [id] of out) out.set(id, workersOf(list, id));
  return out;
}

/** The line under a chat in Threads that has workers: "2 workers running" or "3 workers finished". */
export function chatWorkersLine(rows: readonly ChildWorkRow[]): string {
  const working = rows.filter(isWorking).length;
  const waiting = rows.filter((row) => row.status === "waiting").length;
  if (waiting) return waiting === 1 ? "1 worker needs you" : waiting + " workers need you";
  if (working) return working === 1 ? "1 worker running" : working + " workers running";
  return rows.length === 1 ? "1 worker finished" : rows.length + " workers finished";
}

export type ChildWorkGroup = { botId: string; rows: ChildWorkRow[]; working: number };
export type ChildWorkFilter = "working" | "recent";

/**
 * Activity's table: the rows grouped by the parent chat's bot. "working" keeps only workers that
 * run or wait; "recent" keeps all of the last day. A bot with a worker that waits on you comes
 * first, then bots with workers that run, then the rest, each by its newest worker.
 */
export function childWorkGroups(list: readonly ChildWorkRow[] | undefined, filter: ChildWorkFilter): ChildWorkGroup[] {
  const rows = (list ?? []).filter((row) => filter === "recent" || isWorking(row));
  const by = new Map<string, ChildWorkRow[]>();
  for (const row of rows) {
    const key = row.botId ?? "";
    by.set(key, [...(by.get(key) ?? []), row]);
  }
  const rank = (group: ChildWorkGroup) => (group.rows.some((row) => row.status === "waiting") ? 0 : group.working ? 1 : 2);
  const newest = (group: ChildWorkGroup) => Math.max(...group.rows.map((row) => row.started));
  return [...by.entries()]
    .map(([botId, group]) => {
      const sorted = [...group.filter(isWorking).sort((a, b) => b.started - a.started), ...group.filter((row) => !isWorking(row)).sort((a, b) => (b.finished ?? b.started) - (a.finished ?? a.started))];
      return { botId, rows: sorted, working: group.filter(isWorking).length };
    })
    .sort((a, b) => rank(a) - rank(b) || newest(b) - newest(a));
}

/** How many workers run or wait now, for a filter chip's count. */
export const workingCount = (list: readonly ChildWorkRow[] | undefined) => (list ?? []).filter(isWorking).length;
