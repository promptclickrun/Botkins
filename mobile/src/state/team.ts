import type { Parts, Scope, TeamPart } from "@/link/types";
import { allowed } from "../../../desktop/src/shared/teamRoles";
export * from "../../../desktop/src/shared/teamRoles";

type TeamState = {
  meta?: Partial<Parts["meta"]> | { you?: Parts["meta"]["you"] };
  team?: TeamPart;
};

export function can(parts: TeamState, scope: Scope, action: string): boolean {
  const team = parts.team;
  if (team && "me" in team) return allowed(team.me.role.perms, scope, action);
  return parts.meta?.you?.kind !== "member";
}

/** Newer computers keep each member’s order, pins and hidden bots separate. */
export function canArrangeBots(parts: Partial<Pick<Parts, "meta" | "team">>) {
  const personal = parts.meta?.you?.kind === "member" && parts.meta.capabilities?.includes("team-people-v1");
  return can(parts, "agents", personal ? "view" : "manage");
}
