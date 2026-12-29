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

/** A row in a unified list can belong to another computer with a different viewer. */
export function rowViewer(state: State, row: { hostId?: string }) {
  const other = state.remote?.unified && row.hostId && row.hostId !== "local" ? row.hostId : undefined;
  const host = other ? state.remote?.unifiedHosts?.find(h => h.id === other) : state.remote?.using;
  const me = memberTeam(state)?.me;
  const member = other ? state.inboxMembers?.[other] : me && { memberId: me.memberId, perms: me.role.perms };
  const visible = (!other || !!host) && host?.state !== "revoked";
  const owner = visible && !host?.member && !member;
  const online = visible && (!host || host.state === "online");
  const can = (scope: TeamScope, action: string = SCOPE_ACTIONS[scope][0]) =>
    visible && (owner || allowed(member?.perms, scope, action));
  const supports = (key: string) => visible && (!host || !!host.capabilities?.includes(key));
  return {
    other, owner, memberId: member?.memberId,
    online, can, supports,
    // team-people-v1 keeps a member’s pins, hidden bots and order in their own view.
    arrange: online && can("agents", member && supports("team-people-v1") ? "view" : "manage"),
  };
}
