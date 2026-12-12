import { allowed, SCOPE_ACTIONS } from "./shared/teamRoles.ts";
import type { MemberTeam, State, TeamScope } from "./types";

export function memberTeam(state: State): MemberTeam | undefined {
  return state.team && "me" in state.team ? state.team : undefined;
}

export function teamCan(state: State, scope: TeamScope, action: string = SCOPE_ACTIONS[scope][0]): boolean {
  const member = memberTeam(state);
  if (member) return allowed(member.me.role.perms, scope, action);
  return state.remote?.using?.member !== true;
}
