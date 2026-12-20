// Reconcile the actual work against the current grants. Broadening a role or renaming
// someone leaves existing work alone. A reduction also discards already prepared prompts.
import { hasAction, roleOfMember, memberInChat, workflowVisible, SCOPE_ACTIONS } from "./link/team.mjs";

const person = id => id && id !== "owner";
function narrowed(previous, current) {
  if (!previous) return false;
  if (!current || !!previous.isolated !== !!current.isolated) return true;
  for (const field of ["projects", "bots", "pages", "workflows"]) {
    const from = previous[field] ?? (field === "projects" ? [] : "all");
    const to = current[field] ?? (field === "projects" ? [] : "all");
    if (to !== "all" && (from === "all" || from.some(value => !to.includes(value)))) return true;
  }
  return Object.entries(SCOPE_ACTIONS).some(([scope, actions]) => actions.some(action =>
    hasAction(previous.perms, scope, action) && !hasAction(current.perms, scope, action)));
}

function scheduleAllowed(team, chat, maker) {
  const role = roleOfMember(team, maker);
  return memberInChat(team, chat, maker) && hasAction(role?.perms, "routines", "use") &&
    (hasAction(role.perms, "routines", "create") || hasAction(role.perms, "routines", "manage"));
}

function audienceChanged(before, current, chatId) {
  if (!before) return false;
  const list = (team) => [...new Set(Array.isArray(team?.chats?.[chatId]) ? team.chats[chatId] : [])].sort();
  return JSON.stringify(list(before)) !== JSON.stringify(list(current));
}

export function reconcileTeamWork(ws, before, team) {
  const counts = { stopped: 0, discarded: 0, paused: 0, cancelled: 0 };
  const chats = new Map(ws.state.chats.map(c => [c.id, c]));
  const reduced = new Set((before?.members ?? []).filter(m =>
    narrowed(roleOfMember(before, m.id), roleOfMember(team, m.id))).map(m => m.id));
  const lost = (chat, id) => person(id) && (reduced.has(id) || !memberInChat(team, chat, id));
  const invalid = (chat, item) => lost(chat, chat.createdBy) ||
    (item.author?.memberId && (lost(chat, item.author.memberId) ||
      !hasAction(roleOfMember(team, item.author.memberId)?.perms, "agents", "chat"))) ||
    item.also?.some(id => person(id) && (reduced.has(id) || !roleOfMember(team, id)));
  const aborted = new Set();
  for (const run of ws.workflows?.runs ?? []) {
    if (!person(run.teamMemberId) || !["running", "waiting_approval"].includes(run.status)) continue;
    const id = run.teamMemberId;
    const role = roleOfMember(team, id);
    const wf = ws.workflows.all.find(w => w.id === run.workflowId);
    if (hasAction(role?.perms, "workflows", "use") && workflowVisible(role, wf, cid => memberInChat(team, chats.get(cid), id)) && !reduced.has(id)) continue;
    ws.workflows.cancelRun(run.id);
    aborted.add(run.id);
    counts.cancelled++;
  }
  // Remove queued work before stopping a turn can drain the next message.
  for (const [chatId, items] of ws.queues) {
    const chat = chats.get(chatId);
    if (!chat) continue;
    const remaining = items.filter(item => !invalid(chat, item));
    if (items.length === remaining.length) continue;
    counts.discarded += items.length - remaining.length;
    if (remaining.length) ws.queues.set(chatId, remaining);
    else ws.queues.delete(chatId);
  }
  for (const chat of chats.values()) {
    for (const entry of chat.schedules ?? []) {
      const maker = entry.createdBy ?? chat.createdBy;
      if (!person(maker) || entry.enabled === false) continue;
      if (scheduleAllowed(team, chat, maker)) continue;
      if (before && !reduced.has(maker) && !scheduleAllowed(before, chat, maker)) continue;
      entry.enabled = false;
      entry.nextAt = null;
      counts.paused++;
    }
    const task = ws.active.get(chat.id);
    if (!task || task.ended) continue;
    const lostRun = task.run.scheduleId != null && chat.schedules?.some(e => e.id === task.run.scheduleId && e.enabled === false);
    const audienceMoved = audienceChanged(before, team, chat.id);
    // A Stop already in flight keeps its active task until the provider finishes. It must not
    // publish that task's buffered private output into an audience added during the shutdown.
    if (audienceMoved) task.discardPrivateOutput = true;
    if (task.stopped) continue;
    if (invalid(chat, task) || aborted.has(task.run.workflowRunId) || lostRun || audienceMoved) {
      counts.stopped++;
      void ws.stop(chat.id, audienceMoved ? { discardPrivateOutput: true } : undefined).catch(() => ws.forceEndRun(chat.id, task.run));
    }
  }
  if (counts.discarded || counts.paused) ws.save();
  ws.inbox?.recheckAccess?.(team);
  return counts;
}
