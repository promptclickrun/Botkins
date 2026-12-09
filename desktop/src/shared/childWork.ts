// Subagents and teammate workers ("child-work-v1"), as Threads, Activity and the chat strip show
// them on the desktop app and the phone. Pure logic only: both apps import it (the phone through a
// re-export), so it has no React, DOM or native imports. The row type is written here once and
// matches `ChildWork` in each app's types (desktop/desktop/child-work.mjs makes the rows).

export type ChildWorkStatus = "running" | "waiting" | "done" | "failed" | "stopped";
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
export type ChildWorkMessage = { role: "user" | "assistant"; text: string; time?: number };
export type ChildWorkRow = {
  id: string;
  /** agent: a bot called to answer a group or project turn. task: a Task Board task handed to another bot. */
  kind: "subagent" | "teammate" | "helper" | "agent" | "task";
  label: string;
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
export type ChildWorkDetailView = ChildWorkRow & {
  prompt?: string;
  result?: string;
  reasoning?: ChildWorkReasoning[];
  messages?: ChildWorkMessage[];
  log: ChildWorkStepView[];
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
  row.kind === "teammate"
    ? row.host ? "Teammate on " + row.host : "Teammate"
    : row.kind === "subagent" ? "Subagent" : row.kind === "agent" ? "Agent" : row.kind === "task" ? "Task" : "Helper";

/**
 * The model a worker runs on, short: "gpt-5.2" for "openai/gpt-5.2". A teammate on another
 * computer has no model here (that computer chose it), so it says where it runs instead.
 */
export function modelWords(row: Pick<ChildWorkRow, "model" | "host">): string {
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
  xhigh: "Max",
  max: "Max",
  lite: "Lite",
  balanced: "Balanced",
  ultra: "Ultra",
};

/** Short human-readable reasoning effort ("High", "Medium", "Max"), or empty when unreported. */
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

/** Compact header rollup for the top Workers ledger: "2 running · 1 needs you · 1 done". */
export function workersLedgerStats(rows: readonly ChildWorkRow[]): string {
  const running = rows.filter((r) => r.status === "running").length;
  const waiting = rows.filter((r) => r.status === "waiting").length;
  const done = rows.filter((r) => r.status === "done").length;
  const failed = rows.filter((r) => r.status === "failed").length;
  const stopped = rows.filter((r) => r.status === "stopped").length;
  const parts: string[] = [];
  if (running) parts.push(`${running} running`);
  if (waiting) parts.push(`${waiting} needs you`);
  if (done) parts.push(`${done} done`);
  if (failed) parts.push(`${failed} failed`);
  if (stopped) parts.push(`${stopped} stopped`);
  return parts.join(" · ");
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
  if (waiting) return { state: "waiting", count: waiting, label: `Workers, ${waiting} needs you` };
  const running = rows.filter((r) => r.status === "running").length;
  if (running) return { state: "running", count: running, label: `Workers, ${running} running` };
  if (activeRunId && rows.some((r) => r.runId === activeRunId)) return { state: "idle", count: 0, label: "Workers" };
  return { state: "hidden", count: 0, label: "Workers" };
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

/**
 * One chat's workers, working ones first, each part newest first.
 * When `chat` is a Main chat with `activeFork`, only workers belonging to that fork are returned.
 */
export function workersOf(
  list: readonly ChildWorkRow[] | undefined,
  chatId: string,
  activeFork?: { main?: boolean; activeFork?: string },
): ChildWorkRow[] {
  const mine = (list ?? []).filter((row) => {
    if (row.chatId !== chatId) return false;
    if (activeFork?.main) return row.forkId === activeFork.activeFork;
    return true;
  });
  const newest = (a: ChildWorkRow, b: ChildWorkRow) => b.started - a.started;
  return [...mine.filter(isWorking).sort(newest), ...mine.filter((row) => !isWorking(row)).sort(newest)];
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
  const agents = run.agents?.filter((a) => !workerIds.has(a.id));
  const strippedAsks = run.teamwork?.filter((a) => workerIds.has(a.id)) ?? [];
  const teamwork = run.teamwork?.filter((a) => !workerIds.has(a.id));
  const sameAgents = (agents?.length ?? 0) === (run.agents?.length ?? 0);
  const sameTeamwork = (teamwork?.length ?? 0) === (run.teamwork?.length ?? 0);
  const strippedStepIds = new Set<string>();
  for (const ask of strippedAsks) {
    if (ask.toolCallId) strippedStepIds.add(ask.toolCallId);
  }
  const steps = run.steps?.filter((step) => {
    if (step.agentId && workerIds.has(step.agentId)) return false;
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
