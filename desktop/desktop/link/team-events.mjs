// The owner log stores decisions, not arguments, messages, links, tokens, filenames or notes.
import { randomUUID } from "node:crypto";
export const EVENT_LIMIT = 500;
const labels = {
  send: "Sent a message", stop: "Stopped a turn", sendNow: "Released a queued message", unqueue: "Removed a queued message",
  createChat: "Started a chat", createGroupChat: "Started a group chat",
  createTopicChannel: "Created a channel", updateTopicChannel: "Updated a channel", deleteChat: "Deleted a chat", forkChat: "Forked a chat",
  exportChatText: "Exported a chat", respond: "Answered a request", saveWikiPage: "Edited a wiki page",
  "channelWork.saveGoal": "Changed a channel goal", "channelWork.removeGoal": "Removed a channel goal",
  addTodo: "Added a checklist item", updateTodo: "Changed a checklist item", moveTodo: "Moved a checklist item", deleteTodo: "Removed a checklist item",
  addProjectArtifact: "Shared a file", removeProjectArtifact: "Unshared a file", "artifacts.read": "Read an attachment",
  saveTask: "Saved a task", moveTask: "Moved a task", reviewTask: "Reviewed a task", taskStageGate: "Decided a gate",
  interjectTask: "Intervened in a task", deleteTask: "Deleted a task", moveTaskStage: "Changed a task stage",
  workflowCreate: "Created a workflow", workflowUpdate: "Changed a workflow", workflowDelete: "Deleted a workflow",
  workflowRun: "Started a workflow", workflowCancelRun: "Cancelled a workflow", workflowRetryRun: "Retried a workflow",
  workflowPause: "Paused a workflow", workflowResume: "Resumed a workflow", workflowRespondApproval: "Reviewed a workflow",
  createRoutine: "Created a routine", updateRoutine: "Changed a routine", deleteRoutine: "Deleted a routine",
  setRoutineEnabled: "Changed a routine schedule", runRoutine: "Started a routine", changeSchedule: "Changed a schedule",
  addBot: "Added a bot", updateBot: "Changed a bot", deleteBot: "Removed a bot", setBotAccess: "Changed bot access",
  saveSkill: "Saved a skill", removeSkill: "Removed a skill", "plugins.install": "Installed a plugin", "plugins.uninstall": "Removed a plugin",
  "link.spaces.share": "Changed space access", "link.team.setAdminMode": "Changed Admin mode",
  "link.team.setLinkSharing": "Changed link sharing", "link.devices.remove": "Removed a device",
  stopped: "Stopped active turns", discarded: "Removed queued messages", paused: "Paused schedules", cancelled: "Cancelled workflow runs",
};
const decision = new Set(["approved", "approve", "rejected", "reject", "changes_requested", "done", "later", "ready", "review", "blocked", "allow", "deny", "archived"]);
const objectId = v => typeof v === "string" && /^[a-z0-9_-]{1,100}$/i.test(v) ? v : "";

export function operation(method, args, answer) {
  if (!Object.hasOwn(labels, method)) return;
  if (method === "artifacts.read" && args[1]?.offset > 0) return;
  const choice = method === "workflowRespondApproval" ? args[2] : args[1];
  const detail = ["workflowRespondApproval", "reviewTask", "moveTask", "taskStageGate"].includes(method) && decision.has(choice) ? " · " + choice.replaceAll("_", " ") : "";
  const created = ["saveTask", "createChat", "createGroupChat", "createTopicChannel", "addBot", "createRoutine", "workflowCreate"].includes(method);
  const target = created ? objectId(answer?.id ?? answer) : ["saveWikiPage", "artifacts.read", "saveSkill", "removeSkill", "addBot"].includes(method) ? "" : objectId(args[0]);
  return [labels[method] + detail, target];
}

export function appendEvent(team, actor, action, target = "") {
  const name = actor === "owner" ? "Owner" : actor === "system" ? "Botkins" : team.members.find(m => m.id === actor)?.name ?? "Member";
  const event = { id: randomUUID(), at: Date.now(), actor, name, action: labels[action] ?? action, target };
  team.audit = [event, ...(team.audit ?? []).slice(0, EVENT_LIMIT - 1)];
}

// A copy of access decisions only. Exclude private preferences and invite material.
export function policyState(team) {
  return structuredClone({
    roles: team.roles, groups: team.groups, chats: team.chats ?? {},
    members: team.members.map(({ id, name, groupId }) => ({ id, name, groupId })),
    spaces: Object.fromEntries(Object.entries(team.spaces ?? {}).map(([id, s]) => [id, { access: s.access, grants: s.grants, teamCan: s.teamCan }])),
  });
}
export function recordChanges(team, before, next, actor) {
  for (const [field, label] of [["roles", "role"], ["groups", "group"], ["members", "member"]]) {
    const old = new Map(before[field].map(item => [item.id, item]));
    for (const item of next[field]) {
      const was = old.get(item.id);
      old.delete(item.id);
      if (JSON.stringify(was) === JSON.stringify(item)) continue;
      let detail = item.name;
      if (field === "members") detail += " · " + next.groups.find(g => g.id === item.groupId)?.name;
      if (field === "groups") detail += " · " + next.roles.find(r => r.id === item.roleId)?.name;
      if (field === "roles" && was) {
        const changed = Object.keys(item.perms).filter(k => JSON.stringify(was.perms[k]) !== JSON.stringify(item.perms[k]));
        for (const k of ["bots", "projects", "pages", "workflows", "isolated"]) {
          if (JSON.stringify(was[k]) !== JSON.stringify(item[k]) && !changed.includes(k)) changed.push(k);
        }
        if (changed.length) detail += " · " + changed.join(", ");
      }
      appendEvent(team, actor, (was ? "Changed " : "Added ") + label, detail);
    }
    for (const was of old.values()) appendEvent(team, actor, "Removed " + label, was.name);
  }
  for (const id of new Set([...Object.keys(before.chats), ...Object.keys(next.chats)])) {
    const old = before.chats[id] ?? [];
    const now = next.chats[id] ?? [];
    for (const p of new Set([...old, ...now])) {
      if (old.includes(p) === now.includes(p)) continue;
      const who = [...next.members, ...before.members].find(m => m.id === p)?.name ?? (p === "owner" ? "Owner" : "Member");
      appendEvent(team, actor, now.includes(p) ? "Invited to chat" : "Removed from chat", who + " · " + objectId(id));
    }
  }
  if (JSON.stringify(before.spaces) !== JSON.stringify(next.spaces)) appendEvent(team, actor, "Changed space sharing");
}

// Local owner handlers and remote dispatch each log once, only after successful completion.
export function ownerHandlers(handlers, link) {
  const result = { ...handlers };
  for (const [key, call] of Object.entries(handlers)) {
    if (!Object.hasOwn(labels, key) || typeof call !== "function") continue;
    result[key] = (...args) => {
      const record = value => {
        const summary = operation(key, args, value);
        if (summary && link.store.data.team.members.length) link.audit("owner", ...summary);
        return value;
      };
      const returned = call(...args);
      return returned?.then ? returned.then(record) : record(returned);
    };
  }
  return result;
}
