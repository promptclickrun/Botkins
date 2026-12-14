import { isBotGrantAllowed, type ExternalPrincipalSummary } from "./externalAgents.ts";

export type ExternalChoice = { id: string; name: string };

export function workflowTarget(value: string, agents: ExternalChoice[]) {
  const external = agents.find(agent => `external:${agent.id}` === value);
  if (external) return { actor: { kind: "external", id: external.id }, externalAgentName: external.name, botId: undefined, botName: undefined };
  return { actor: undefined, externalAgentName: undefined, botId: value || undefined, botName: undefined };
}

export function externalActors(
  principals: readonly ExternalPrincipalSummary[], bots: readonly { id: string }[], resource: "tasks" | "workflows", id?: string, projectId?: string | null,
): ExternalChoice[] {
  return principals.filter(({ status, activeCredentials, effective }) => {
    if (status !== "active" || !activeCredentials) return false;
    const allows = (kind: "tasks" | "projects" | "workflows", id?: string) => {
      const grant = effective.resources[kind];
      const denies = effective.deny.resources[kind] ?? [];
      if (!grant.actions.includes("read") || (kind === "tasks" && !grant.actions.includes("write"))) return false;
      if (kind === "workflows" && !grant.actions.includes("run")) return false;
      if (denies.includes("*") || (id && denies.includes(id))) return false;
      if (grant.mode === "allExcept") return !id || !grant.ids.includes(id);
      return grant.mode === "all" || (grant.mode === "selected" && !!id && grant.ids.includes(id));
    };
    return allows(resource, id) && (!projectId || allows("projects", projectId)) &&
      bots.some(bot => isBotGrantAllowed(effective, bot.id, "view") && isBotGrantAllowed(effective, bot.id, "send") && isBotGrantAllowed(effective, bot.id, "receive"));
  }).map(({ id, profile }) => ({ id, name: profile.name }));
}
