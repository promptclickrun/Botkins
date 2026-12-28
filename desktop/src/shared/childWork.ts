// Subagents and teammate workers ("child-work-v1"), as Threads, Activity and the chat strip show
// them on the desktop app and the phone. Pure logic only: both apps import it (the phone through a
// re-export), so it has no React, DOM or native imports. The row type is written here once and
// matches `ChildWork` in each app's types (desktop/desktop/child-work.mjs makes the rows).

export type ChildWorkStatus = "running" | "waiting" | "done" | "failed" | "stopped";
/**
 * What is true of a worker. review: its bot is done, and a bot reviews it. queued: it waits for its
 * bot. held: it waits for another task. These came after the first five, so `status` says the
 * nearest of those to an app that doesn't know them.
 */
export type ChildWorkState = ChildWorkStatus | "review" | "queued" | "held";
export type ChildWorkStepView = {
  id: string;
  name?: string;
  source?: string;
  label: string;
  status?: string;
  started?: number;
  finished?: number;
  more?: boolean;
};
export type ChildWorkReasoning = { id: string; text: string; started: number; finished?: number };
export type ChildWorkMessage = {
  role: "user" | "assistant";
  text: string;
  time?: number;
  /** The delegated job in this thread, and whether a person sent its request. */
  jobId?: string;
  fromPerson?: boolean;
  /** A person's message that went into the worker's turn while it worked ("worker-message-v1"). */
  steered?: boolean;
  /** Who wrote it, when a team member did. */
  by?: string;
  /** A waiting message's id (`queued`). */
  id?: string;
};
export type ChildWorkRow = {
  id: string;
  /** agent: a bot called to answer a group or project turn. task: a Task Board task handed to another bot. command: one a call left running in the background. */
  kind: "subagent" | "teammate" | "helper" | "agent" | "task" | "mcp" | "command";
  label: string;
  /** A named teammate thread keeps its title and threadId as the job id changes. */
  delegated?: boolean;
  threadId?: string;
  title?: string;
  chatId: string;
  runId: string;
  forkId?: string;
  taskId?: string;
  botId?: string;
  workerBotId?: string;
  host?: string;
  model?: string;
  reasoningEffort?: string;
  status: ChildWorkStatus;
  /** Set only where `status` can't say it: read it with `stateOf`. */
  state?: "review" | "queued" | "held";
  /** Counted back, for a task, by how long its bot worked: the time it waited in between isn't in it. */
  started: number;
  finished?: number;
  /** What its bot does at this moment, such as the step of its plan. */
  now?: string;
  intent?: string;
  latest?: ChildWorkStepView;
  steps: number;
  detail?: string;
  /** The pipeline gate reason when a task row waits on a person (`status` "waiting"). */
  gateReason?: string;
  stoppable?: boolean;
  /** The ids of the requests it waits on (`status` "waiting"): they are among the chat's requests. */
  requests?: string[];
  /** The worker that started this one, when another worker did: the Workers panel nests it under that row. */
  parentAgentId?: string;
  /** The start of its answer, once it finished: one short line for the row's preview. */
  resultPreview?: string;
  /** A person can write to it with `messageWorker` ("worker-message-v1"): it steers it while it works and continues it after. */
  messageable?: boolean;
};
export type ChildWorkDetailView = ChildWorkRow & {
  prompt?: string;
  result?: string;
  reasoning?: ChildWorkReasoning[];
  messages?: ChildWorkMessage[];
  /** What people wrote to it that waits for its turn to end ("worker-message-v1"). */
  queued?: ChildWorkMessage[];
  log: ChildWorkStepView[];
};

/** Keep the open thread when a follow-up replaces its job. Never match a name or another chat. */
export function workerForThread(list: readonly ChildWorkRow[] | undefined, chatId: string, id: string, threadId?: string): ChildWorkRow | undefined {
  return list?.find((row) => row.chatId === chatId && (threadId ? row.delegated && row.threadId === threadId : row.id === id));
}

export const workerTitle = (row: ChildWorkRow) => row.delegated && row.title ? row.label + " · " + row.title : row.label;

/** Keep persistent conversations accessible after the current job finishes. */
export const foldsInThreads = (row: ChildWorkRow) => !row.delegated && isOver(row);

export const CHILD_WORK_CAP = "child-work-v1";
/** The computer takes a person's message to a subagent (`messageWorker`); a worker that takes one says `messageable`. */
export const WORKER_MESSAGE_CAP = "worker-message-v1";

/** The host includes this on delegated requests even before the worker list refreshes. */
export type RequestWorker = { jobId: string; threadId: string; name: string; title?: string; parentBotId: string };
type RequestRef = { id: string; chatId: string; worker?: RequestWorker };

/** A single live record owns the response, including edits to grouped questions.
 * Never reconstruct a decision from a worker's status, title or previous request. */
export function chatRequests<T extends RequestRef>(live: readonly T[] | undefined, chatId: string): T[] {
  if (!live?.length) return [];
  const requests = new Map<string, T>();
  for (const request of live) if (request.chatId === chatId) requests.set(request.id, request);
  return [...requests.values()];
}

export function requestsForWorker<T extends RequestRef>(live: readonly T[] | undefined, row: ChildWorkRow): T[] {
  if (!row.requests?.length) return [];
  return chatRequests(live, row.chatId).filter(({ id, worker }) => row.requests?.includes(id) &&
    (!worker || (worker.jobId === row.id && worker.threadId === row.threadId)));
}

/** Match only an explicit request reference in the same conversation. Two
 * jobs can have the same name and different owners or instructions. */
export function requestWorker(request: RequestRef, rows: readonly ChildWorkRow[]): RequestWorker | undefined {
  if (request.worker?.name && request.worker.threadId) return request.worker;
  let match: RequestWorker | undefined;
  for (const row of rows) {
    if (!row.delegated || !row.threadId || row.chatId !== request.chatId || !row.requests?.includes(request.id)) continue;
    if (match && match.threadId !== row.threadId) return undefined;
    match = { jobId: row.id, threadId: row.threadId, name: row.label, title: row.title, parentBotId: row.botId ?? "" };
  }
  return match;
}

/** Keep private fields and the task brief out of a secure request's launcher. */
export function requestThread(worker: RequestWorker | undefined, privateFields: boolean): string | undefined {
  if (!worker?.threadId) return undefined;
  const title = !privateFields && worker.title?.trim();
  return title || "Thread " + worker.threadId.slice(-8);
}

/** A request from a helper (including one from an earlier turn) is not a pause of the
 * foreground speaker. Its own launcher still opens the request. Pass only this chat's rows. */
export function foregroundRequests<T extends { id: string; chatId?: string; detached?: boolean; worker?: RequestWorker }>(
  requests: readonly T[],
  workers: readonly Pick<ChildWorkRow, "chatId" | "kind" | "requests">[],
): readonly T[] {
  if (!requests.length) return requests;
  // This copy is only for auto-opening and progress. The form itself reads the live record.
  return requests.map(request => !request.detached && (request.worker || workers.some(worker =>
    worker.kind !== "agent" && (!request.chatId || worker.chatId === request.chatId) && worker.requests?.includes(request.id)))
    ? { ...request, detached: true } : request);
}

/** Whether a worker still works: it runs, or waits on the person. */
export const isWorking = (row: Pick<ChildWorkRow, "status">) => row.status === "running" || row.status === "waiting";

export const stateOf = (row: Pick<ChildWorkRow, "status" | "state">): ChildWorkState => row.state ?? row.status;

/** Whether nothing more comes of a worker by itself: it ended, however it did. */
export const isOver = (row: Pick<ChildWorkRow, "status" | "state">) => !isWorking(row) && !row.state;

/** The state in words, sentence case, as a badge says it. */
export const statusWords: Record<ChildWorkState, string> = {
  running: "Working",
  waiting: "Waiting on you",
  review: "Waiting for review",
  queued: "Queued",
  held: "Waiting for a task",
  done: "Finished",
  failed: "Failed",
  stopped: "Stopped",
};

/** The badge tone of a state (STYLE.md: accent in progress, warning needs attention). */
export const statusTone: Record<ChildWorkState, "accent" | "warning" | "positive" | "negative" | "neutral"> = {
  running: "accent",
  waiting: "warning",
  review: "neutral",
  queued: "neutral",
  held: "neutral",
  done: "positive",
  failed: "negative",
  stopped: "neutral",
};

/** What kind of worker it is, in words. */
export const kindWords = (row: Pick<ChildWorkRow, "kind" | "host">) =>
  row.kind === "teammate"
    ? row.host ? "Teammate on " + row.host : "Teammate"
    : row.kind === "mcp" ? "MCP task" : row.kind === "subagent" ? "Subagent" : row.kind === "agent" ? "Agent" : row.kind === "task" ? "Task" : row.kind === "command" ? "Background command" : "Helper";

/**
 * The model a worker runs on, short: "gpt-5.2" for "openai/gpt-5.2". A teammate on another
 * computer has no model here (that computer chose it), so it says where it runs instead.
 */
export function modelWords(row: Pick<ChildWorkRow, "model" | "host"> & Partial<Pick<ChildWorkRow, "kind">>): string {
  if (row.kind === "mcp") return "MCP server";
  if (row.kind === "command") return "Command";
  if (row.model) return row.model.includes("/") ? row.model.slice(row.model.indexOf("/") + 1) : row.model;
  return row.host ? "Runs on " + row.host : "Model not reported";
}

const EFFORT_LABELS: Record<string, string> = {
  none: "Off",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  lite: "Lite",
  balanced: "Balanced",
  ultra: "Ultra",
};

/** Short human-readable reasoning effort ("High", "Extra high", "Max"), or empty when unreported. */
export function reasoningWords(effort?: string): string {
  const raw = effort?.trim();
  if (!raw) return "";
  return EFFORT_LABELS[raw.toLowerCase()] ?? raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** Combined inline spec for the compact worker ledger ("gpt-5.3-codex · High", or just the model when reasoning wasn't reported). */
export function workerSpecWords(row: Pick<ChildWorkRow, "model" | "host" | "reasoningEffort">): string {
  const model = modelWords(row);
  const effort = reasoningWords(row.reasoningEffort);
  return effort ? `${model} · ${effort}` : model;
}

/** Compact header rollup for the top Workers ledger: "2 working · 1 needs you · 1 finished". */
export function workersLedgerStats(rows: readonly ChildWorkRow[]): string {
  const words: [string, readonly ChildWorkState[]][] = [
    ["working", ["running"]], ["needs you", ["waiting"]], ["in review", ["review"]], ["queued", ["queued", "held"]],
    ["finished", ["done"]], ["failed", ["failed"]], ["stopped", ["stopped"]],
  ];
  return words
    .map(([word, states]) => [rows.filter((row) => states.includes(stateOf(row))).length, word] as const)
    .filter(([count]) => count)
    .map(([count, word]) => count + " " + word)
    .join(" · ");
}

export type WorkersNotchState = "hidden" | "idle" | "running" | "waiting";

/**
 * What the composer's Workers notch shows for a chat's workers. Waiting on the person wins over
 * running; idle (no count) only while an active turn (`activeRunId`) has already run a worker in
 * this same turn; hidden once the turn finishes and no workers are still running or waiting.
 */
export function workersNotch(
  rows: readonly ChildWorkRow[],
  activeRunId?: string,
): { state: WorkersNotchState; count: number; label: string } {
  const waiting = rows.filter((r) => r.status === "waiting").length;
  if (waiting) return { state: "waiting", count: waiting, label: `Agents, ${waiting} needs you` };
  const running = rows.filter((r) => r.status === "running").length;
  if (running) return { state: "running", count: running, label: `Agents, ${running} working` };
  if (activeRunId && rows.some((r) => r.runId === activeRunId)) return { state: "idle", count: 0, label: "Agents" };
  return { state: "hidden", count: 0, label: "Agents" };
}

/** Duration for a single step ("88ms", "2s", "1m 4s"), or empty when unfinished/unknown. */
export function stepDurationWords(step: Pick<ChildWorkStepView, "started" | "finished">): string {
  if (!step.started || !step.finished) return "";
  const ms = Math.max(0, step.finished - step.started);
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** How long it worked, or has so far: "45s", "4m 12s", "1h 5m". Empty for a task its bot hasn't begun. */
export function elapsedWords(row: Pick<ChildWorkRow, "started" | "finished"> & Partial<Pick<ChildWorkRow, "status" | "state">>, now = Date.now()): string {
  if ((row.state || row.status === "waiting") && row.finished !== undefined && row.finished <= row.started) return "";
  const seconds = Math.max(0, Math.round(((row.finished ?? now) - row.started) / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return Math.floor(seconds / 3600) + "h " + Math.floor((seconds % 3600) / 60) + "m";
}

/** The state and the time: "Working · 4m 12s", or "Queued" alone. */
export const stateLine = (row: Pick<ChildWorkRow, "started" | "finished" | "status" | "state">, now = Date.now()): string =>
  [statusWords[stateOf(row)], elapsedWords(row, now)].filter(Boolean).join(" · ");

const GATE_REASON_WORDS: Record<string, string> = {
  bring_in: "Ready to bring in",
  merged: "Waiting for merge confirmation",
  setup: "Worktree setup needs approval",
  work: "Assigned to you",
  verdict: "Checks need your verdict",
  review: "Ready for your review",
  person_approval: "Waiting for your approval",
};

/** Why a waiting worker needs the person (its gate reason or detail), or undefined when none was reported. */
export function waitingReasonWords(row: Pick<ChildWorkRow, "status" | "detail" | "gateReason">): string | undefined {
  if (row.status !== "waiting") return undefined;
  const detail = row.detail?.trim();
  if (detail) return detail;
  const key = row.gateReason?.trim();
  return key ? GATE_REASON_WORDS[key] ?? key : undefined;
}

/** The line under a worker's name: what it is doing, its latest step, or why it ended or waits. */
export function latestWords(row: ChildWorkRow): string {
  if (row.kind === "command") return row.detail ?? row.intent ?? statusWords[stateOf(row)];
  if (row.state) return row.detail ?? statusWords[row.state];
  if (row.kind === "mcp" && row.status === "done") return statusWords.done;
  if (row.status === "failed" || row.status === "stopped") return row.detail ?? statusWords[row.status];
  if (row.status === "waiting") return waitingReasonWords(row) ?? row.latest?.label ?? row.intent ?? statusWords.waiting;
  return row.now ?? row.latest?.label ?? row.intent ?? (isWorking(row) ? "Starting" : row.steps + (row.steps === 1 ? " step" : " steps"));
}

const inChat = (row: ChildWorkRow, chatId: string, chat?: { main?: boolean; activeFork?: string }) =>
  row.chatId === chatId && (!chat?.main || row.forkId === chat.activeFork);

/** Everything that works for one chat, its background commands too. A turn's own work is made of these. */
export const workOf = (list: readonly ChildWorkRow[] | undefined, chatId: string, chat?: { main?: boolean; activeFork?: string }): ChildWorkRow[] =>
  (list ?? []).filter((row) => inChat(row, chatId, chat));

/**
 * One chat's workers, working ones first, each part newest first. A background command is no worker:
 * `workOf` and `backgroundOf` have it.
 * When `chat` is a Main chat with `activeFork`, only workers belonging to that fork are returned.
 */
export function workersOf(
  list: readonly ChildWorkRow[] | undefined,
  chatId: string,
  activeFork?: { main?: boolean; activeFork?: string },
): ChildWorkRow[] {
  const mine = (list ?? []).filter((row) => row.kind !== "command" && inChat(row, chatId, activeFork));
  const newest = (a: ChildWorkRow, b: ChildWorkRow) => b.started - a.started;
  return [...mine.filter(isWorking).sort(newest), ...mine.filter((row) => !isWorking(row)).sort(newest)];
}

const STEP_STATUS: Record<ChildWorkStatus, string> = { running: "Running", waiting: "Running", done: "Done", failed: "Failed", stopped: "Stopped" };

/**
 * A turn whose background commands say how they really do. The step that started one is over as soon
 * as the command is let go, so on its own it reads as done while the command goes on for hours.
 */
export function withCommands<S extends { id: string; status: string; finished?: number; background?: boolean; stoppable?: boolean }, R extends { id: string; steps?: S[] }>(run: R, rows: readonly ChildWorkRow[]): R {
  const mine = new Map(rows.filter((row) => row.kind === "command" && row.runId === run.id).map((row) => [row.id, row]));
  if (!mine.size || !run.steps?.some((step) => mine.has(step.id))) return run;
  return {
    ...run,
    steps: run.steps.map((step) => {
      const row = mine.get(step.id);
      return row ? { ...step, background: true, status: STEP_STATUS[row.status], finished: row.finished, stoppable: !!row.stoppable } : step;
    }),
  };
}

const NOTHING: readonly ChildWorkRow[] = [];

/**
 * What runs in the background of a chat for the pill under the face: its commands and subagents, the
 * newest first, also when the bot's own reply is over. One that waits for the person is listed too,
 * but it doesn't run. Delegated teammates keep a thread in this chat.
 */
export function backgroundOf(
  list: readonly ChildWorkRow[] | undefined,
  chatId: string,
  chat?: { main?: boolean; activeFork?: string },
): readonly ChildWorkRow[] {
  const mine = list?.filter((row) => (row.kind === "command" || row.kind === "subagent" || row.kind === "helper" || (row.kind === "teammate" && row.delegated)) && isWorking(row) && inChat(row, chatId, chat));
  return mine?.length ? mine.sort((a, b) => b.started - a.started) : NOTHING;
}

/** The pill's words: "1 running in background". Nothing when nothing runs. */
export function backgroundLabel(rows: readonly ChildWorkRow[]): string | undefined {
  const running = rows.filter((row) => row.status === "running").length;
  return running ? running + " running in background" : undefined;
}

/** Under a row's name in the panel: what kind it is and what it does now. */
export function backgroundLine(row: ChildWorkRow): string {
  if (row.status === "waiting") return waitingReasonWords(row) ?? statusWords.waiting;
  if (row.kind === "command") return plainCommand(row.intent) || kindWords(row);
  return plainLine(row.now ?? row.latest?.label ?? row.intent ?? "") || kindWords(row);
}

/** A command as one line. Unlike `plainLine` it keeps every character: marks mean something in it. */
const plainCommand = (command = "") => command.replace(/\s+/g, " ").trim().slice(0, 200);

/** What stopping one asks first. */
export function stopWords(row: Pick<ChildWorkRow, "kind" | "host" | "label">, parentName: string): { title: string; body: string; confirm: string } {
  const title = "Stop " + row.label + "?";
  if (row.kind === "mcp") return { title, body: "The server may finish before it receives your request. Check Activity for the outcome.", confirm: "Request stop" };
  // A command goes by what it does ("Start the dev server"), so its name is quoted.
  if (row.kind === "command") return { title: "Stop “" + row.label + "”?", body: "The process on " + (row.host ?? "your computer") + " ends.", confirm: "Stop process" };
  return { title, body: "It stops where it is, and " + parentName + " gets what it found so far.", confirm: "Stop helper" };
}

/**
 * Every chat that has workers, by chat id, for a list of chats to look up once.
 * When `chats` is supplied, Main chats only show workers from their currently active fork.
 */
export function workersByChat(
  list: readonly ChildWorkRow[] | undefined,
  chats?: readonly { id: string; main?: boolean; activeFork?: string }[],
): Map<string, ChildWorkRow[]> {
  const chatById = chats ? new Map(chats.map((c) => [c.id, c])) : undefined;
  const ids = new Set<string>();
  for (const row of list ?? []) ids.add(row.chatId);
  const out = new Map<string, ChildWorkRow[]>();
  for (const id of ids) {
    const rows = workersOf(list, id, chatById?.get(id));
    if (rows.length) out.set(id, rows);
  }
  return out;
}

/** The line under a chat in Threads that has workers: "2 helpers working" or "3 helpers finished". */
export function chatWorkersLine(rows: readonly ChildWorkRow[]): string {
  const working = rows.filter(isWorking).length;
  const waiting = rows.filter((row) => row.status === "waiting").length;
  if (waiting) return waiting === 1 ? "1 helper needs you" : waiting + " helpers need you";
  if (working) return working === 1 ? "1 helper working" : working + " helpers working";
  const parked = rows.filter((row) => row.state).length;
  if (parked) return parked === 1 ? "1 task waiting" : parked + " tasks waiting";
  return rows.length === 1 ? "1 helper finished" : rows.length + " helpers finished";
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

/* ------------------------------------------------------------------ the Workers panel */

/** How many levels a nested worker is indented by: deeper ones line up with the third. */
export const WORKER_TREE_DEPTH_CAP = 3;

/** One row of the Workers panel: a worker, where it sits in the tree, and what its rail draws. */
export type WorkerTreeNode = {
  row: ChildWorkRow;
  /** How many workers above it started it (0 at the top). */
  depth: number;
  /** The level it is indented to: `depth`, at most WORKER_TREE_DEPTH_CAP. */
  indent: number;
  /** How many workers it started that are listed. */
  children: number;
  /** The last of its parent's children: its elbow ends the rail. */
  last: boolean;
  /** The indent levels (1 and up, under its own) where an ancestor's rail runs past this row to a later sibling. */
  through: number[];
};

const finishedAt = (row: ChildWorkRow) => row.finished ?? row.started;

/**
 * A chat's workers as a tree: each under the worker that started it (`parentAgentId`, same chat),
 * working ones first (a worker counts as working while any worker under it does), each part
 * newest first (finished ones by when they finished). A row whose parent isn't listed, or that
 * sits in a loop, shows at the top. Every row shows once.
 */
export function workerTree(rows: readonly ChildWorkRow[] | undefined): WorkerTreeNode[] {
  const list = rows ?? [];
  if (!list.length) return [];
  const key = (chatId: string, id: string) => chatId + "\u0000" + id;
  const byKey = new Map(list.map((row) => [key(row.chatId, row.id), row]));
  // A parent counts only when it is listed and following parents up from it never comes back to the row.
  const parentOf = (row: ChildWorkRow): ChildWorkRow | undefined => {
    if (!row.parentAgentId || row.parentAgentId === row.id) return undefined;
    const parent = byKey.get(key(row.chatId, row.parentAgentId));
    if (!parent) return undefined;
    const seen = new Set([row.id]);
    for (let up: ChildWorkRow | undefined = parent; up; ) {
      if (seen.has(up.id)) return undefined;
      seen.add(up.id);
      up = up.parentAgentId && up.parentAgentId !== up.id ? byKey.get(key(up.chatId, up.parentAgentId)) : undefined;
    }
    return parent;
  };
  const kids = new Map<ChildWorkRow, ChildWorkRow[]>();
  const tops: ChildWorkRow[] = [];
  for (const row of list) {
    const parent = parentOf(row);
    if (parent) kids.set(parent, [...(kids.get(parent) ?? []), row]);
    else tops.push(row);
  }
  // A loop with no way out leaves its rows without a top: the newest of them becomes one.
  const reached = new Set<ChildWorkRow>();
  const reach = (row: ChildWorkRow) => {
    if (reached.has(row)) return;
    reached.add(row);
    for (const kid of kids.get(row) ?? []) reach(kid);
  };
  tops.forEach(reach);
  for (const row of [...list].sort((a, b) => b.started - a.started)) {
    if (reached.has(row)) continue;
    tops.push(row);
    for (const [parent, group] of kids) kids.set(parent, group.filter((kid) => kid !== row));
    reach(row);
  }
  const busy = new Map<ChildWorkRow, boolean>();
  const working = (row: ChildWorkRow): boolean => {
    const known = busy.get(row);
    if (known !== undefined) return known;
    busy.set(row, false);
    const value = isWorking(row) || (kids.get(row) ?? []).some(working);
    busy.set(row, value);
    return value;
  };
  const order = (group: readonly ChildWorkRow[]) =>
    [...group].sort((a, b) => {
      const wa = working(a), wb = working(b);
      if (wa !== wb) return wa ? -1 : 1;
      return wa ? b.started - a.started : finishedAt(b) - finishedAt(a);
    });
  const out: WorkerTreeNode[] = [];
  const walk = (group: readonly ChildWorkRow[], depth: number, through: number[]) => {
    const sorted = order(group);
    sorted.forEach((row, index) => {
      const last = index === sorted.length - 1;
      const children = kids.get(row) ?? [];
      out.push({ row, depth, indent: Math.min(depth, WORKER_TREE_DEPTH_CAP), children: children.length, last, through });
      if (!children.length) return;
      // Below this row, its own rail (at its children's indent) is drawn by the children themselves;
      // this row's parent's rail keeps running past them while this row has a sibling still to come.
      const level = Math.min(depth, WORKER_TREE_DEPTH_CAP);
      const next = depth > 0 && !last && level >= 1 && level < WORKER_TREE_DEPTH_CAP ? [...through, level] : through;
      walk(children, depth + 1, next.filter((n) => n < Math.min(depth + 1, WORKER_TREE_DEPTH_CAP)));
    });
  };
  walk(tops, 0, []);
  return out;
}

const PREVIEW_MAX = 160;

/** Text as one plain line: no Markdown marks, links as their words, at most `max` characters. */
export function plainLine(text: string, max = PREVIEW_MAX): string {
  const first = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const plain = first
    .replace(/\[([^\]]+)\]\([^)\s]*\)?/g, "$1")
    .replace(/[*`#_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/**
 * A row's one-line preview: its latest step or what it is doing while it works, its answer's
 * first line (or latest step, or step count) once done, and why it ended when it failed or stopped.
 */
export function previewWords(row: ChildWorkRow): string {
  if (row.kind === "command") return latestWords(row);
  if (row.state === "queued" || row.state === "held") return plainLine(row.detail ?? statusWords[row.state]);
  if (row.kind === "mcp" && row.status === "done") return statusWords.done;
  if (row.status === "failed" || row.status === "stopped") return plainLine(row.detail ?? statusWords[row.status]);
  if (row.status === "waiting") return plainLine(waitingReasonWords(row) ?? row.latest?.label ?? row.intent ?? statusWords.waiting);
  if (row.status === "running") return plainLine(row.now ?? row.latest?.label ?? row.intent ?? "Starting");
  const result = row.resultPreview ? plainLine(row.resultPreview) : "";
  return result || plainLine(row.latest?.label ?? row.steps + (row.steps === 1 ? " step" : " steps"));
}

export type WorkerStatusTone = "active" | "attention" | "danger" | "muted";

/** The words at a row's right: a short status, how long it ran, and how they are coloured. */
export function workerStatusWords(row: ChildWorkRow, now = Date.now()): { status: string; elapsed: string; tone: WorkerStatusTone } {
  const elapsed = elapsedWords(row, now);
  if (row.status === "waiting") return { status: "Needs you", elapsed, tone: "attention" };
  if (row.status === "running") return { status: statusWords.running, elapsed, tone: "active" };
  if (row.status === "failed") return { status: statusWords.failed, elapsed, tone: "danger" };
  return { status: statusWords[stateOf(row)], elapsed, tone: "muted" };
}

/** How long ago: "just now", "3m ago", "2h ago", "3d ago". A time ahead of `now` reads as just now. */
export function agoWords(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + "h ago";
  return Math.floor(hours / 24) + "d ago";
}

/** When a finished worker ended, in words ("Finished 3m ago"); empty while it works or waits. */
export function endedWords(row: ChildWorkRow, now = Date.now()): string {
  if (!isOver(row)) return "";
  const verb = row.status === "failed" ? "Failed" : row.status === "stopped" ? "Stopped" : "Finished";
  return verb + " " + agoWords(finishedAt(row), now);
}

/** One entry of a worker's history, read as a conversation. */
export type WorkerHistoryItem =
  | { kind: "task"; key: string; text: string }
  | { kind: "step"; key: string; at?: number; step: ChildWorkStepView }
  | { kind: "thought"; key: string; id: string; at?: number; text: string; finished?: number }
  | { kind: "message"; key: string; at?: number; role: ChildWorkMessage["role"]; text: string; steered?: boolean; by?: string }
  | { kind: "reply"; key: string; text: string }
  | { kind: "ended"; key: string; status: "failed" | "stopped"; text: string };

const same = (a?: string, b?: string) => !!a && !!b && a.trim() === b.trim();

/**
 * A worker's history as a conversation: the task it was given first (its prompt, or the first
 * message to it when there is no prompt), then its thinking, steps and messages in time order (a
 * thought before a step that starts at the same moment; an entry with no time keeps its place
 * after the one before it), then its answer, and how it ended when it failed or was stopped.
 * The task's and the answer's own messages are not shown twice.
 */
export function workerHistory(detail: ChildWorkDetailView): WorkerHistoryItem[] {
  const out: WorkerHistoryItem[] = [];
  let messages = (detail.messages ?? []).filter((m) => m.text?.trim());
  let task = detail.prompt?.trim() ? detail.prompt : undefined;
  if (!task && messages[0]?.role === "user") {
    task = messages[0].text;
    messages = messages.slice(1);
  }
  if (task) {
    out.push({ kind: "task", key: "task", text: task });
    const echo = messages.findIndex((m) => m.role === "user" && same(m.text, task));
    if (echo >= 0) messages = messages.filter((_, i) => i !== echo);
  }
  const reply = detail.result?.trim() ? detail.result : undefined;
  if (reply) {
    let echo = -1;
    messages.forEach((m, i) => {
      if (m.role === "assistant" && same(m.text, reply)) echo = i;
    });
    if (echo >= 0) messages = messages.filter((_, i) => i !== echo);
  }
  type Timed = { item: WorkerHistoryItem; at: number; rank: number; index: number };
  const timed: Timed[] = [];
  // An entry without a time takes the time of the one before it in its own list (or the worker's start).
  const place = <T,>(list: readonly T[], rank: number, time: (entry: T) => number | undefined, make: (entry: T, at: number | undefined, index: number) => WorkerHistoryItem) => {
    let previous = detail.started ?? 0;
    list.forEach((entry, index) => {
      const own = time(entry);
      const at = typeof own === "number" && own > 0 ? own : previous;
      previous = at;
      timed.push({ item: make(entry, own, index), at, rank, index });
    });
  };
  place(detail.reasoning?.filter((r) => r.text?.trim()) ?? [], 0, (r) => r.started, (r, at) => ({ kind: "thought", key: "thought-" + r.id, id: r.id, ...(at && { at }), text: r.text, ...(r.finished && { finished: r.finished }) }));
  place(detail.log ?? [], 1, (s) => s.started, (s, at) => ({ kind: "step", key: "step-" + s.id, ...(at && { at }), step: s }));
  place(messages, 2, (m) => m.time, (m, at, index) => detail.delegated && m.role === "user" && !m.fromPerson && !m.steered
    ? { kind: "task", key: "task-" + index, text: m.text }
    : ({ kind: "message", key: "message-" + index, ...(at && { at }), role: m.role, text: m.text, ...(m.steered && { steered: true }), ...(m.by && { by: m.by }) }));
  timed.sort((a, b) => a.at - b.at || a.rank - b.rank || a.index - b.index);
  out.push(...timed.map((entry) => entry.item));
  if (reply) out.push({ kind: "reply", key: "reply", text: reply });
  if (isOver(detail) && (detail.status === "failed" || detail.status === "stopped")) out.push({ kind: "ended", key: "ended", status: detail.status, text: detail.detail?.trim() || statusWords[detail.status] });
  return out;
}

/** The host folds a helper's pre-work and commands into its listed parent. Apply this
 * only to fallback run records; never remove independently listed child workers. */
export function workerCoverage(agents: readonly { id: string; parentAgentId?: string }[] | undefined, listed: ReadonlySet<string>): ReadonlySet<string> {
  if (!listed.size || !agents?.length) return listed;
  let covered: Set<string> | undefined;
  for (const agent of agents) {
    if (agent.parentAgentId && listed.has(agent.parentAgentId) && !listed.has(agent.id))
      (covered ??= new Set(listed)).add(agent.id);
  }
  return covered ?? listed;
}

/** One entry of a worker's own chat: a message as a chat draws it, or the work between two messages as one fold. */
export type WorkerChatItem =
  | { kind: "task"; key: string; text: string }
  | { kind: "said"; key: string; role: ChildWorkMessage["role"]; text: string; at?: number; steered?: boolean; by?: string }
  | { kind: "work"; key: string; steps: ChildWorkStepView[]; thoughts: ChildWorkReasoning[]; /** Where a person steered it, for the fold's own lines. */ steers: { key: string; at: number; text: string }[]; /** The worker is on it now: the chat draws it as its live turn. */ live: boolean }
  | { kind: "queued"; key: string; text: string; by?: string }
  | { kind: "ended"; key: string; status: "failed" | "stopped"; text: string };

/**
 * A worker's history as a chat reads it ("worker-message-v1"): its task, then what was said, with
 * each stretch of steps and thinking between two messages as one piece of work (a chat folds it
 * into a line before the reply it led to). A message that steered it does not end the stretch: as
 * in the parent chat, it stands before the work it went into. While the worker works, the last
 * piece is its live turn, empty when it has done nothing since the last message. Waiting messages
 * come last.
 */
export function workerChat(detail: ChildWorkDetailView): WorkerChatItem[] {
  const out: WorkerChatItem[] = [];
  let work: Extract<WorkerChatItem, { kind: "work" }> | undefined;
  for (const item of workerHistory(detail)) {
    if (item.kind === "step" || item.kind === "thought") {
      if (!work) out.push((work = { kind: "work", key: "work-" + item.key, steps: [], thoughts: [], steers: [], live: false }));
      if (item.kind === "step") work.steps.push(item.step);
      else work.thoughts.push({ id: item.id, text: item.text, started: item.at ?? detail.started, ...(item.finished && { finished: item.finished }) });
      continue;
    }
    if (item.kind === "message" && item.steered && work) {
      work.steers.push({ key: item.key, at: item.at ?? 0, text: item.text });
      out.splice(out.indexOf(work), 0, { kind: "said", key: item.key, role: item.role, text: item.text, ...(item.at && { at: item.at }), steered: true, ...(item.by && { by: item.by }) });
      continue;
    }
    work = undefined;
    if (item.kind === "message") out.push({ kind: "said", key: item.key, role: item.role, text: item.text, ...(item.at && { at: item.at }), ...(item.steered && { steered: true }), ...(item.by && { by: item.by }) });
    else if (item.kind === "reply") out.push({ kind: "said", key: item.key, role: "assistant", text: item.text });
    else out.push(item);
  }
  if (isWorking(detail)) {
    if (work) work.live = true;
    else out.push({ kind: "work", key: "work-live", steps: [], thoughts: [], steers: [], live: true });
  }
  (detail.queued ?? []).forEach((message, index) => out.push({ kind: "queued", key: "queued-" + (message.id ?? index), text: message.text, ...(message.by && { by: message.by }) }));
  return out;
}

/** The message box's placeholder in a worker's chat: a message steers it while it works and continues it after. */
export const workerComposerWords = (row: Pick<ChildWorkRow, "status" | "label">) => (isWorking(row) ? "Steer " : "Follow up with ") + row.label + "…";

/**
 * Returns a view of `run` with any teammate asks, helper agents, and rail-covered steps already
 * covered by the top Workers ledger (`workerIds`) stripped out, so inline CrewCard,
 * AgentMessageRail, ActivityPanel, and mobile folds only render non-ledger items (background
 * commands, node calls, task handoffs, or older runs) without re-exposing raw `ask_teammate`
 * tool steps whose teamwork entry was filtered out.
 */
export function filterRunForWorkerLedger<
  R extends {
    agents?: ReadonlyArray<{ id: string }>;
    teamwork?: ReadonlyArray<{ id: string; toolCallId?: string; botId?: string; message?: string; expecting?: string; reply?: string; remote?: { hostId?: string; botName?: string } }>;
    steps?: ReadonlyArray<{ id: string; name?: string; status?: string; source?: string; agentId?: string; input?: string; output?: string }>;
  },
>(
  run: R,
  workerIds?: ReadonlySet<string>,
): R {
  if (!workerIds?.size) return run;
  const covered = workerCoverage(run.agents, workerIds);
  const agents = run.agents?.filter((a) => !covered.has(a.id));
  const strippedAsks = run.teamwork?.filter((a) => workerIds.has(a.id)) ?? [];
  const teamwork = run.teamwork?.filter((a) => !workerIds.has(a.id));
  const sameAgents = (agents?.length ?? 0) === (run.agents?.length ?? 0);
  const sameTeamwork = (teamwork?.length ?? 0) === (run.teamwork?.length ?? 0);
  const strippedStepIds = new Set<string>();
  for (const ask of strippedAsks) {
    if (ask.toolCallId) strippedStepIds.add(ask.toolCallId);
  }
  const steps = run.steps?.filter((step) => {
    if (step.agentId && covered.has(step.agentId)) return false;
    if (step.status === "Failed" || step.source) return true;
    if (strippedStepIds.has(step.id)) return false;
    // Legacy teammate asks without `toolCallId`: match unambiguously against the stripped ask,
    // mirroring `activityModel.isUnambiguousLegacyAskMatch` so ambiguous duplicates stay visible.
    if (strippedAsks.length && String(step.name ?? "").trim().toLowerCase() === "ask_teammate" && typeof step.input === "string") {
      try {
        const parsed = JSON.parse(step.input) as Record<string, unknown>;
        const msg = typeof parsed?.message === "string" ? parsed.message.trim() : "";
        if (msg) {
          const teammate = typeof parsed?.teammate === "string" ? parsed.teammate.trim().replace(/^@/, "").toLowerCase() : "";
          const host = typeof parsed?.host === "string" ? parsed.host.trim() : "";
          const expecting = typeof parsed?.expecting === "string" ? parsed.expecting.trim() : "";
          let reply = "";
          if (typeof step.output === "string" && step.output.trim().startsWith("{")) {
            try {
              const out = JSON.parse(step.output) as Record<string, unknown>;
              if (typeof out?.reply === "string") reply = out.reply.trim();
            } catch {
              // ignore unparseable output
            }
          }
          const compatible = (ask: (typeof strippedAsks)[number]) => {
            if (ask.toolCallId) return false;
            if ((ask.message ?? "").trim() !== msg) return false;
            const askHost = (ask.remote?.hostId ?? "").trim();
            if (askHost !== host) return false;
            if (askHost) {
              if (!teammate) return false;
              const targets = [ask.botId, ask.remote?.botName]
                .filter((v): v is string => typeof v === "string" && !!v.trim())
                .map((v) => v.trim().toLowerCase());
              if (!targets.includes(teammate)) return false;
            }
            const askExpecting = (ask.expecting ?? "").trim();
            if ((expecting || askExpecting) && expecting !== askExpecting) return false;
            const askReply = (ask.reply ?? "").trim();
            if (reply && askReply && reply !== askReply) return false;
            return true;
          };
          const matchedAsks = (run.teamwork ?? []).filter(compatible);
          if (matchedAsks.length === 1 && workerIds.has(matchedAsks[0].id)) {
            const exactIds = new Set((run.teamwork ?? []).map((a) => a.toolCallId).filter((v): v is string => !!v));
            const matchingSteps = (run.steps ?? []).filter((cand) => {
              if (!cand || cand.source || cand.status === "Failed" || exactIds.has(cand.id)) return false;
              if (String(cand.name ?? "").trim().toLowerCase() !== "ask_teammate" || typeof cand.input !== "string") return false;
              try {
                const cp = JSON.parse(cand.input) as Record<string, unknown>;
                const cm = typeof cp?.message === "string" ? cp.message.trim() : "";
                const ch = typeof cp?.host === "string" ? cp.host.trim() : "";
                const ce = typeof cp?.expecting === "string" ? cp.expecting.trim() : "";
                const ct = typeof cp?.teammate === "string" ? cp.teammate.trim().replace(/^@/, "").toLowerCase() : "";
                if (cm !== (matchedAsks[0].message ?? "").trim()) return false;
                const ah = (matchedAsks[0].remote?.hostId ?? "").trim();
                if (ch !== ah) return false;
                if (ah) {
                  if (!ct) return false;
                  const targets = [matchedAsks[0].botId, matchedAsks[0].remote?.botName]
                    .filter((v): v is string => typeof v === "string" && !!v.trim())
                    .map((v) => v.trim().toLowerCase());
                  if (!targets.includes(ct)) return false;
                }
                const ae = (matchedAsks[0].expecting ?? "").trim();
                if ((ce || ae) && ce !== ae) return false;
                let cr = "";
                if (typeof cand.output === "string" && cand.output.trim().startsWith("{")) {
                  try {
                    const co = JSON.parse(cand.output) as Record<string, unknown>;
                    if (typeof co?.reply === "string") cr = co.reply.trim();
                  } catch {
                    // ignore unparseable output
                  }
                }
                const ar = (matchedAsks[0].reply ?? "").trim();
                if (cr && ar && cr !== ar) return false;
                return true;
              } catch {
                return false;
              }
            });
            if (matchingSteps.length === 1 && matchingSteps[0].id === step.id) return false;
          }
        }
      } catch {
        // Unparseable legacy step input stays visible.
      }
    }
    return true;
  });
  const sameSteps = (steps?.length ?? 0) === (run.steps?.length ?? 0);
  if (sameAgents && sameTeamwork && sameSteps) return run;
  return {
    ...run,
    ...(agents && agents.length ? { agents } : { agents: undefined }),
    ...(teamwork && teamwork.length ? { teamwork } : { teamwork: undefined }),
    ...(run.steps !== undefined ? { steps } : {}),
  };
}
