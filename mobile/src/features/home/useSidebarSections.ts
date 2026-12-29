// Keep one virtualized list. A group thread can appear under several participants,
// so each row key includes its parent. Only expanded groups produce child rows.
import { useEffect, useMemo, useState } from "react";
import { useChannels } from "@/features/channels/data";
import { useFaceAttention } from "@/features/face/useFaceAttention";
import type { Bot, ChatSummary } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useChats, usePart } from "@/state/hooks";
import { useAppActive } from "@/state/useAppActive";
import { useOnShow } from "@/ui";
import { isQuietRoutineChat } from "../../../link-host/routine-chat.mjs";
import { countAttention } from "../../../../desktop/src/shared/faceAttention";
import { type BotFilter, nextThreadExpiry, recentBotThreads, sidebarChannels, sidebarGroups } from "../../../../desktop/src/shared/botSidebar";
import type { ChannelView } from "../../../../desktop/src/shared/channel";
import type { AccessFor } from "./briefActivity";

export type SidebarItem =
  | { key: string; kind: "bot"; bot: Bot; hasThreads: boolean }
  | { key: string; kind: "thread"; chat: ChatSummary; first: boolean; last: boolean }
  | { key: string; kind: "channel"; channel: ChannelView; chat?: ChatSummary };

type Section = { title: string; data: SidebarItem[] };
export type SidebarFolds = { bots?: boolean; channels?: boolean; threads?: ReadonlySet<string> };

/** The Bots page and the chat drawer use the same per-bot limit, cutoff and refresh. */
export function useRecentBotThreads(chats: readonly ChatSummary[], visible: readonly Bot[]) {
  const showRecent = useChatPrefs(prefs => prefs.showRecentThreads);
  const routines = usePart("settings")?.showRoutineChats;
  const active = useAppActive(useOnShow(showRecent, true));
  // Refresh at the first expiry, on foregrounding or on a new snapshot. No polling
  // and no request for a transcript, including on a long-lived tablet sidebar.
  const [revision, refresh] = useState(0);
  const recent = useMemo(() => {
    if (!showRecent) return;
    return recentBotThreads(chats, visible, routines ? undefined : isQuietRoutineChat);
  }, [showRecent, chats, visible, routines, revision, active]);
  useEffect(() => {
    if (!active || !recent) return;
    const delay = nextThreadExpiry(recent);
    if (delay === undefined) return;
    const timer = setTimeout(() => refresh(value => value + 1), delay);
    return () => clearTimeout(timer);
  }, [active, recent]);
  return recent;
}

export function useSidebarSections(bots: Bot[], primary: string | undefined, filter: BotFilter, folds: SidebarFolds,
  canOpenChannels: boolean, access: AccessFor) {
  const { attentionFor } = useFaceAttention();
  const chats = useChats();
  const showChannels = filter === "All bots" && canOpenChannels;
  const channels = useChannels(showChannels && !folds.channels);

  const groups = useMemo(() => sidebarGroups(bots, filter, id => {
    const { decision, failure } = countAttention(attentionFor(id));
    return decision + failure;
  }, primary ?? null), [bots, primary, filter, attentionFor]);

  const visible = useMemo(() => groups.flatMap(group => group.name === "Bots" && folds.bots ? [] : group.bots), [groups, folds.bots]);
  const recent = useRecentBotThreads(chats, visible);

  const channelRows = useMemo(() => sidebarChannels(channels, chats)
    .filter(({ channel }) => {
      const viewer = access(channel.id);
      return viewer?.viewChats && (!channel.projectId || viewer.projects);
    })
    .map(({ channel, chat }): SidebarItem => ({ kind: "channel", key: channel.id, channel, chat })),
  [channels, chats, access]);

  return useMemo(() => {
    const sections: Section[] = groups.map(({ name, bots }) => {
      const data: SidebarItem[] = [];
      if (name !== "Bots" || !folds.bots) {
        for (const bot of bots) {
          const threads = recent?.get(bot.id);
          data.push({ key: "bot:" + bot.id, kind: "bot", bot, hasThreads: !!threads?.length });
          if (!threads || folds.threads?.has(bot.id)) continue;
          threads.forEach((chat, index) => data.push({
            kind: "thread", key: JSON.stringify([bot.id, chat.id]), chat, first: index === 0, last: index === threads.length - 1,
          }));
        }
      }
      return { title: name, data };
    });
    // Even if every other bot is hidden, keep the management menu within reach.
    if (filter === "All bots" && !sections.some(section => section.title === "Bots")) sections.push({ title: "Bots", data: [] });
    if (showChannels) sections.push({ title: "Channels", data: folds.channels ? [] : channelRows });
    return sections;
  }, [groups, folds, recent, filter, showChannels, channelRows]);
}
