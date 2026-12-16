import { randomUUID } from "node:crypto";
import { isGroup, memberSessionId } from "./groups.mjs";
import { chatGoalChange, goalObjective } from "./link/methods.mjs";
import { isRoutineChat } from "./link/routine-chat.mjs";

export const GOAL_COMMAND = /^\/goal(?:\s+([\s\S]+))?$/i;
const stale = () => new Error("This goal changed. Reopen it to see the latest version.");

export function supportsGoal(chat) {
  return !chat || (!chat.temporary && !chat.channel && (!chat.createdBy || chat.createdBy === "owner") && !chat.isolated && !chat.helper && !chat.hostDispatch &&
    !chat.taskId && !chat.workflowId && !isRoutineChat(chat) && (!isGroup(chat) || chat.projectChat));
}

export function goalCommand(ws, chat, text, options) {
  if (options.author?.memberId || options.from || options.also?.length || options.scheduleId != null || options.taskId ||
    options.panelId || options.reaction || options.proactiveCheck || options.workflowRunId || options.recipeEvent) {
    throw new Error("Only the owner can run /goal in an interactive chat.");
  }
  if (options.attachments?.length || options.mentions?.length || options.quote) throw new Error("Send attachments separately. Add reference links in the goal editor.");
  const arg = GOAL_COMMAND.exec(text.trim())[1]?.trim();
  const current = chat.chatGoal;
  if (!arg) {
    if (!ws.goalsAvailable() || !supportsGoal(chat)) throw new Error("Choose a Botkins chat to use /goal.");
    const status = current ? `Goal ${current.status}: ${goalObjective(current)}` : "Use /goal followed by an objective, or choose Start goal in the chat menu.";
    chat.messages.push({ role: "command", plain: true, time: Date.now(), text: status });
    ws.save();
    return;
  }
  const action = arg.toLowerCase();
  const expected = current?.revision;
  if (["pause", "resume", "stop", "clear"].includes(action)) {
    if (!current) throw new Error("This chat has no goal.");
    return ws.changeChatGoal(chat.id, { action: action === "clear" ? "stop" : action, expected });
  }
  const [title, ...rest] = arg.replace(/^(["'])([\s\S]*)\1$/, "$2").split(/\r?\n/);
  return ws.changeChatGoal(chat.id, { action: "start", title, description: rest.join("\n"), links: [], expected }, options);
}

export function settleGoal(chat, run, status = "paused", reason = "") {
  const goal = chat?.chatGoal;
  if (!goal || goal.status !== "active" || goal.revision !== run.goalRevision) return false;
  chat.chatGoal = { ...goal, status, revision: randomUUID(), ...(reason && { reason: reason.slice(0, 1000) }) };
  return true;
}

/** Only the turn that started a goal can settle it. Ordinary turns, queued or otherwise, never own it. */
export function goalForTurn(ws, chat, task, session) {
  const { run } = task;
  const goal = chat.chatGoal;
  if (goal?.revision !== run.goalRevision || goal.status !== "active") throw stale();
  if (session.harnessEngine !== "botkins" || !session.readGoal) throw new Error("This model needs the Botkins harness to run a goal.");
  return {
    objective: goalObjective(goal), resume: run.goalResume,
    update(status, reason) {
      if (ws.active.get(chat.id) === task && !task.stopped && !task.endingGoal && settleGoal(chat, run, status, reason)) ws.save();
    },
  };
}

export async function changeGoal(ws, chat, input, options = {}) {
  const { action, expected, agent: picked, ...draft } = chatGoalChange(input);
  let previous = chat.chatGoal;
  if (expected !== previous?.revision) throw stale();
  if (!supportsGoal(chat) || (!ws.goalsAvailable() && action !== "stop" && action !== "pause")) throw new Error("Choose a Botkins chat to use /goal.");
  if (action === "start" && previous && previous.status !== "complete") throw new Error("Edit or stop this chat’s goal before starting another.");
  if (action === "resume" && previous.status !== "paused") throw new Error("Only a paused goal can resume.");
  if (action === "pause" && previous.status !== "active") throw new Error("Only an active goal can pause.");
  if (action === "edit" && previous.status === "complete") throw new Error("Start a new goal after completion.");
  const task = ws.active.get(chat.id);
  const activeEdit = action === "edit" && previous.status === "active";
  if (task && previous?.status === "active" && task.run.goalRevision === previous.revision) {
    task.endingGoal = true;
    try {
      await task.session?.endGoal?.();
      if (ws.active.get(chat.id) !== task || !settleGoal(chat, task.run)) throw stale();
      previous = chat.chatGoal;
      await ws.stop(chat.id);
      await task.done;
    } finally {
      delete task.endingGoal;
    }
    if (ws.chat(chat.id) !== chat || chat.chatGoal !== previous) throw stale();
  }
  if (action === "stop") {
    const holder = previous.agent ? chat.members?.[previous.agent.botId] : chat;
    const sessionId = holder?.sessions?.botkins?.ref || (previous.agent ? memberSessionId(chat, previous.agent.botId) : chat.sessionId ?? chat.id);
    await ws.providers.byId.get("botkins")?.mainEngine?.clearGoal(sessionId);
    if (ws.chat(chat.id) !== chat || chat.chatGoal !== previous) throw stale();
    delete chat.chatGoal;
    ws.save();
    return;
  }
  const paused = action === "pause" || (action === "edit" && !activeEdit);
  const next = { ...(action !== "start" && previous), ...draft, id: action === "start" ? randomUUID() : previous.id,
    revision: randomUUID(), status: paused ? "paused" : "active" };
  delete next.reason;
  if (paused) {
    chat.chatGoal = next;
    ws.save();
    return;
  }
  if (ws.active.has(chat.id) || ws.isCompacting(chat.id)) throw new Error("Wait for the current reply to finish before starting a goal.");
  if (chat.mode === "plan" || chat.planning) throw new Error("Leave Plan mode before starting a goal.");
  const agent = chat.projectChat && (action === "start" ? picked ?? options.agent : previous.agent);
  chat.chatGoal = next;
  try {
    const done = ws.send(chat.id, "/goal " + goalObjective(next), {
      goalRevision: next.revision, goalResume: action === "resume", ...(agent && { agent }),
      clientMessageId: options.clientMessageId, tz: options.tz, notify: options.notify,
    });
    if (chat.projectChat) next.agent = ws.active.get(chat.id)?.run.agent ?? { botId: chat.lastAgent ?? chat.botId };
    // As with runtime.send, acknowledge admission, not the eventual model response.
    done.catch(error => console.error("Goal turn:", error.message));
  } catch (error) {
    if (previous) chat.chatGoal = previous;
    else delete chat.chatGoal;
    throw error;
  }
}
