import { useMemo } from "react";
import { workAccess } from "@/features/home/briefActivity";
import type { ChatSummary } from "@/link/types";
import { useBots } from "@/state/hooks";
import { pooledEntries } from "@/state/link";
import { useApp } from "@/state/store";
import { can } from "@/state/team";
import { hostOfId, unscopeId } from "@/state/unified";
import { myPlace } from "./people";

type Viewer = { personId: string; create: boolean; manage: boolean; bots: "all" | string[] };

/** In Unified, use the computer that owns the chat or agent, even when Settings is looking elsewhere. */
export function useTopicChannelAccess() {
  const pairing = useApp(state => state.pairing);
  const synced = useApp(state => state.synced);
  const link = useApp(state => state.link);
  const meta = useApp(state => state.parts.meta);
  const team = useApp(state => state.parts.team);
  const hosts = useApp(state => state.unified ? state.unifiedHosts : null);
  return useMemo(() => {
    const primary = pairing?.serverId ?? null;
    const viewers = new Map<string, Viewer>();
    const entries = hosts ? pooledEntries() : [{ pairing, synced, link, parts: { meta, team } }];
    for (const entry of entries) {
      const id = entry.pairing?.serverId;
      const host = hosts?.find(h => h.id === id);
      if (!id || entry.parts.meta?.serverId !== id || !entry.parts.meta.capabilities?.includes("topic-channel-v1")) continue;
      if (hosts && (!host || host.included === false || (host.state && host.state !== "online"))) continue;
      const viewer = workAccess(entry.parts, entry.synced && entry.link === "online");
      if (!viewer.live || !viewer.view || !viewer.viewChats || !viewer.chat) continue;
      if ((host?.member || entry.pairing?.member) && viewer.personId === "owner") continue;
      const team = entry.parts.team;
      if (team && "me" in team && team.me.role.isolated) continue;
      const bots = team && "me" in team ? team.me.role.bots : "all";
      viewers.set(id, { personId: viewer.personId, create: viewer.createChat, manage: can(entry.parts, "chats", "manage"), bots });
    }
    const viewerFor = (id: string) => viewers.get(hostOfId(id, primary) ?? "");
    const canChoose = (id: string) => {
      const allowed = viewerFor(id)?.bots;
      return allowed === "all" || !!allowed?.includes(unscopeId(id));
    };
    const canEdit = (chat?: ChatSummary) => {
      const viewer = chat && viewerFor(chat.id);
      return !!(chat?.topicChannel && viewer?.manage && myPlace(chat, viewer.personId) === "manages");
    };
    return { primary, viewerFor, canChoose, canEdit };
  }, [pairing, synced, link, meta, team, hosts]);
}

export function useCanCreateTopicChannel() {
  const { viewerFor, canChoose } = useTopicChannelAccess();
  return useBots().some(bot => !bot.hidden && canChoose(bot.id) && viewerFor(bot.id)?.create);
}

export function useCanEditTopicChannel(chat?: ChatSummary) {
  return useTopicChannelAccess().canEdit(chat);
}
