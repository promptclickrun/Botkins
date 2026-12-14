import { canUseProject } from "./access.ts";
import { parseScopedBotId } from "./botRowOrder.ts";
import { memberTeam } from "./teamAccess.ts";
import type { Bot, Project, State } from "./types";

// Unified views prefix entity IDs; the saved choice must also work in a single-computer view.
export function projectRef(state: State, project: Project) {
  const scoped = parseScopedBotId(project.id);
  const host = scoped?.hostId ?? project.hostId ?? state.remote?.using?.id ?? "local";
  return JSON.stringify([host, scoped?.rawId ?? project.id]);
}

export function threadProjects(state: State) {
  if (memberTeam(state) || state.remote?.using?.member) return [];
  return (state.projects ?? []).filter(p => {
    if (!state.remote?.unified || !p.hostId || p.hostId === "local") return true;
    const host = state.remote.unifiedHosts?.find(h => h.id === p.hostId);
    return host?.state === "online" && !host.member;
  });
}

export function eligibleProject(state: State, bot: Bot, project: Project) {
  return !bot.hostMember && (bot.hostId ?? "local") === (project.hostId ?? "local") && canUseProject(state, bot, project);
}

export function defaultThreadProject(state: State, botId?: string, ref = state.settings.defaultProjectRef) {
  if (!ref) return;
  const project = threadProjects(state).find(p => projectRef(state, p) === ref);
  if (!project || !botId) return project;
  const bot = state.bots.find(b => b.id === botId);
  return bot && eligibleProject(state, bot, project) ? project : undefined;
}
