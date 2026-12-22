// This window's side of what waits on the person (shared/faceAttention.ts): which computer an item is
// on and what the viewer may do there.
import { buildAttention, type AttentionViewer } from "../shared/faceAttention.ts";
import { decisionAccess } from "../shared/inboxDecisions.ts";
import { memberTeam, teamCan } from "../teamAccess.ts";
import type { Bot, Chat, State } from "../types";

/** `bots` are the ones on Home, in order. `hides` leaves out what was put aside in this window (../useDismissals.ts). */
export function attentionOf(state: State, bots: readonly Bot[], now = Date.now(), hides?: (ref: string) => boolean) {
  const { using, unified, unifiedHosts, localServerId } = state.remote ?? {};
  const member = memberTeam(state);
  const primary: AttentionViewer | undefined = using?.state === "revoked" ? undefined : {
    ...decisionAccess(using?.id ?? localServerId, !using?.member || !!member, member && { memberId: member.me.memberId, perms: member.me.role.perms }),
    viewChats: teamCan(state, "chats"),
    offline: !!using && using.state !== "online",
  };
  const viewers = new Map<string, AttentionViewer>();
  if (unified) for (const host of unifiedHosts ?? []) {
    if (host.local || host.id === "local" || host.state === "revoked") continue;
    const role = state.inboxMembers?.[host.id];
    viewers.set(host.id, { ...decisionAccess(host.id, !host.member || !!role, role), offline: host.state !== "online" });
  }
  return buildAttention({ ...state, bots }, (_, item) => (!unified || !item.hostId || item.hostId === "local" ? primary : viewers.get(item.hostId)), now, hides);
}
export type Attention = ReturnType<typeof attentionOf>;
export type DesktopAttention = Attention["all"][number];

/** This person's own Main with the bot, also while its computer is away. */
export function mainOf(state: State, bot: Bot): Chat | undefined {
  const other = state.remote?.unified && bot.hostId && bot.hostId !== "local" ? bot.hostId : undefined;
  const person = (other ? state.inboxMembers?.[other]?.memberId : memberTeam(state)?.me.memberId) ?? "owner";
  return state.chats.find((c) => c.main && !c.archived && c.botId === bot.id && (c.createdBy ?? "owner") === person
    && (!state.remote?.unified || (c.hostId ?? "local") === (bot.hostId ?? "local")));
}
