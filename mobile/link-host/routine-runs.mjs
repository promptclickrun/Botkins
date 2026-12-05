// A routine's run history, as its Runs tab shows it on the desktop app and the phone, and as
// `botkins routines runs` prints it ("routine-runs-v1"). One run's row says how it ended, how long
// it took, what started it, its model and tokens, and where its result went; `routineRunDetail`
// adds the script's output and the reply. Pure functions over the workspace state: the computer
// (desktop/runtime.mjs) and the phone's mock computer (mock-backend.mjs) both call them.

/** Says that the computer answers `routineRuns` and `routineRunDetail`, for a phone to check before it shows the Runs tab. */
export const ROUTINE_RUNS = "routine-runs-v1";

/** The most runs one call lists. */
export const ROUTINE_RUNS_MAX = 500;
/** The longest script output and reply a run's detail carries. */
export const ROUTINE_RUN_TEXT = 12000;

const clip = (text, limit) => (typeof text === "string" && text.length > limit ? text.slice(0, limit) + "…" : text);

/**
 * How a run ended, in one word the apps style by:
 * running, completed, quiet (finished with nothing to say), failed, timedOut, stopped or interrupted.
 */
export function routineRunOutcome(run) {
  if (run.status === "Working") return "running";
  if (run.status === "Stopped" || run.ending === "stopped") return "stopped";
  if (run.status === "Interrupted" || run.ending === "interrupted") return "interrupted";
  if (run.ending === "timed-out" || run.script?.timedOut) return "timedOut";
  if (run.status === "Needs you" || run.ending === "failed") return "failed";
  if (run.silent || run.noOutput) return "quiet";
  return "completed";
}

/** A routine's own runs: the ones its chat holds for its routine entry, newest first. Reaction turns that never replied stay hidden. */
function runsOf(state, chat) {
  const entry = chat.schedules?.find((s) => s.routine);
  if (!entry) return [];
  return (state.runs ?? []).filter((run) => run.chatId === chat.id && run.scheduleId === entry.id && !(run.reaction && !run.revealed));
}

/** One run as the Runs list shows it. */
export function routineRunRow(run) {
  const usage = run.usage;
  const tokens = usage ? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) : 0;
  return {
    id: run.id,
    outcome: routineRunOutcome(run),
    status: run.status,
    trigger: run.trigger === "manual" ? "manual" : "scheduled",
    started: run.time,
    ...(run.finished && { finished: run.finished }),
    ...(run.detail && { detail: clip(String(run.detail), 400) }),
    ...(run.model?.model && { model: run.model.model }),
    ...(tokens > 0 && { tokens }),
    ...(Number.isFinite(usage?.cost) && { cost: usage.cost }),
    ...(run.script && { script: { exitCode: run.script.exitCode ?? null, ...(run.script.timedOut && { timedOut: true }) } }),
    ...(run.delivery?.to && { delivery: run.delivery.to }),
    ...(run.steps?.length && { steps: run.steps.length }),
  };
}

/** A routine's runs, newest first, up to `limit` (1 to ROUTINE_RUNS_MAX). Null when the chat holds no routine. */
export function routineRuns(state, chatId, limit = ROUTINE_RUNS_MAX) {
  const chat = (state.chats ?? []).find((c) => c.id === chatId);
  if (!chat?.schedules?.some((s) => s.routine)) return null;
  const most = Math.max(1, Math.min(ROUTINE_RUNS_MAX, Math.floor(Number(limit)) || ROUTINE_RUNS_MAX));
  const runs = runsOf(state, chat);
  return { total: runs.length, runs: runs.slice(0, most).map(routineRunRow) };
}

/**
 * One run in full: its row, the script's output (a script routine) and the reply. `readStep` reads a
 * step's text that the store keeps out of memory (Workspace.stepDetail); without it, what the step holds.
 */
export function routineRunDetail(state, chatId, runId, readStep) {
  const chat = (state.chats ?? []).find((c) => c.id === chatId);
  const run = chat && runsOf(state, chat).find((r) => r.id === runId);
  if (!run) return null;
  const step = run.steps?.find((s) => s.name === "Script");
  const output = step && (step.more && readStep ? readStep(run.id, step.id)?.output : step.output);
  const reply = chat.messages?.findLast((m) => m.runId === run.id && m.role === "assistant" && !m.interim)?.text;
  return {
    ...routineRunRow(run),
    ...(typeof output === "string" && { scriptOutput: clip(output, ROUTINE_RUN_TEXT) }),
    ...(typeof reply === "string" && reply && { reply: clip(reply, ROUTINE_RUN_TEXT) }),
  };
}
