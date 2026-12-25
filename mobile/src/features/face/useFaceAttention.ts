// The phone's side of what waits on the person (desktop/src/shared/faceAttention.ts): the synced parts,
// and what the viewer may do on each item's computer. One list serves every band, Main and the profile.
import { useMemo } from "react";
import { homeBots } from "@/features/home/homeBot";
import { workAccess } from "@/features/home/briefActivity";
import type { AgentRequest, BoardItem, BotTask, ChatSummary, WorkflowRun } from "@/link/types";
import { hiddenRefs, useSavedDismissals } from "@/state/dismissals";
import { pooledEntries } from "@/state/link";
import type { Prefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { useInboxDay } from "@/state/useInboxDay";
import { type AttentionCount, type AttentionItem, buildAttention, countAttention, elsewhere, NOTHING_WAITS, uncarried, waitingBots, type WaitingCount, waitingCount } from "../../../../desktop/src/shared/faceAttention";

export type PhoneAttention = AttentionItem<AgentRequest, BotTask, WorkflowRun, ChatSummary, BoardItem>;
type State = ReturnType<typeof useApp.getState>;
type Attention = ReturnType<typeof build>;

// The desktop window also says which chats it knows, for one it has open. Every request here is already in the list.
const unlisted: (requests: AgentRequest[], items: PhoneAttention[], known: () => boolean) => AgentRequest[] = uncarried;

function build(state: State, hides: (ref: string) => boolean) {
  const { parts, pairing } = state;
  // Each computer has its own role. A member whose identity hasn't arrived is offered nothing, and
  // what a computer asked before it went away is still listed.
  const viewer = (own: Parameters<typeof workAccess>[0], member: boolean | undefined, link: string) => {
    const who = workAccess(own, true);
    return link === "revoked" || (member && who.personId === "owner") ? undefined : { ...who, offline: link !== "online" };
  };
  let access: (id: string) => ReturnType<typeof viewer>;
  if (state.unified) {
    const primary = state.unifiedHosts.find((host) => host.primary)?.id ?? null;
    const pool = new Map(pooledEntries().map((entry) => [entry.pairing.serverId, entry]));
    const viewers = new Map(state.unifiedHosts.filter((host) => host.included !== false).map((host) => {
      const entry = pool.get(host.id);
      const who = entry?.parts.meta && viewer(entry.parts, !!(host.member || entry.pairing.member), host.state ?? entry.link);
      return [host.id, who ? { ...who, hostId: host.id } : undefined] as const;
    }));
    access = (id) => viewers.get(hostOfId(id, primary) ?? "");
  } else {
    const who = parts.meta && viewer(parts, !!pairing?.member, state.link ?? "offline");
    access = () => who;
  }
  const bots = homeBots(parts.bots ?? [], access);
  const attention = buildAttention<AgentRequest, BotTask, WorkflowRun, ChatSummary, BoardItem>(
    { bots, requests: parts.live?.requests, tasks: parts.tasks, workflowRuns: parts.workflowRuns, chats: parts.chats, runs: parts.runs, board: parts.board }, access, undefined, hides);
  // With no bot on Home (a Node host, or every bot hidden) nothing carries these, so Home lists them itself.
  // The same rule as the desktop window's bar, over the requests this person may answer.
  const asked = new Set(unlisted(attention.all.flatMap((item) => item.request ?? []), attention.all, () => true));
  return { ...attention, bots, loose: attention.all.filter((item) => (item.request ? asked.has(item.request) : !item.botId)), looseDismissed: attention.dismissedFor("") };
}

// Every band asks. The list is made again only when something it reads has changed.
let held: { from: readonly unknown[]; value: Attention } | undefined;

export function faceAttention(state: State, day: number, dismissed?: Prefs["inboxDismissed"]): Attention {
  const { parts } = state;
  const from = [day, dismissed, state.pairing, state.link, state.unified, state.unifiedHosts, parts.meta, parts.team, parts.bots, parts.chats, parts.tasks, parts.workflowRuns, parts.runs, parts.board, parts.live?.requests];
  if (!held || held.from.some((value, index) => value !== from[index])) held = { from, value: build(state, hiddenRefs(dismissed, day)) };
  return held.value;
}

/** One value of it. What was put aside on this phone is left out of every list, band and count alike. */
function useAttention<T>(pick: (attention: Attention) => T): T {
  const day = useInboxDay();
  const dismissed = useSavedDismissals();
  return useApp((state) => pick(faceAttention(state, day, dismissed)));
}

export function useFaceAttention(): Attention {
  return useAttention((attention) => attention);
}

/** What no bot on Home carries. Empty while Home shows a bot. */
export function useLooseAttention(): { items: PhoneAttention[]; dismissed: PhoneAttention[] } {
  return { items: useAttention((attention) => attention.loose), dismissed: useAttention((attention) => attention.looseDismissed) };
}

/** How much waits for one bot. The same amounts are the same object, so a band draws only when they change. */
export function useAttentionCount(botId: string): AttentionCount {
  return useAttention((attention) => countAttention(attention.attentionFor(botId)));
}

/** What the pill of a Main chat counts from outside it. The chat draws again only when that changes. Nothing without `mainId`. `routines`: whether their news counts (useRoutineNews). */
export function useMainWaiting(botId: string | undefined, mainId: string | undefined, routines: boolean): WaitingCount {
  const count = useAttention(({ attentionFor, bots }) => botId && mainId
    ? JSON.stringify(waitingCount(elsewhere(attentionFor(botId), mainId), waitingBots(attentionFor, bots, botId), routines)) : "");
  return useMemo(() => (count ? JSON.parse(count) as WaitingCount : NOTHING_WAITS), [count]);
}
