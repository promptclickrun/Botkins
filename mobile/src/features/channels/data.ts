// A channel as the phone's screens read it: found by any of its ids, on its own computer, in its Lead's color.
import { useMemo } from "react";
import { colorOf, lookOf } from "@/data/botLook";
import type { Bot, Project } from "@/link/types";
import { useBots, useChats, useHostCapability, useHostMember, useMember, usePart } from "@/state/hooks";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { CHANNEL_WORK, channelList, findChannel, type ChannelView } from "../../../../desktop/src/shared/channel";
import { faceColors } from "../../../../desktop/src/shared/face";

const NONE: Project[] = [];

/** Every channel, latest first: each project, and each topic channel that isn't one. */
export function useChannels(enabled = true): ChannelView[] {
  const projects = usePart("projects") ?? NONE;
  const chats = useChats();
  const bots = useBots();
  return useMemo(() => enabled ? channelList(projects, chats, bots) : [], [enabled, projects, chats, bots]);
}

/** The channel an id names: a project's (an old link too), a topic channel's or a project chat's. */
export function useChannel(ref: string | undefined): ChannelView | undefined {
  const projects = usePart("projects") ?? NONE;
  const chats = useChats();
  const bots = useBots();
  return useMemo(() => (ref ? findChannel(ref, projects, chats, bots) : undefined), [ref, projects, chats, bots]);
}

/** The Lead and its color: a channel wears it. */
export function channelLook(bots: readonly Bot[], leadId: string | undefined) {
  const lead = bots.find((bot) => bot.id === leadId);
  return { lead, colors: lead && faceColors(lookOf(lead), colorOf(lead)) };
}

/** What this person may do in a channel, asked of the computer that keeps it. */
export function useChannelHost(id: string | undefined) {
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const host = hostOfId(id, primary);
  const shared = useHostCapability(CHANNEL_WORK, host);
  const hosted = useHostMember(host);
  const here = useMember();
  return { host, shared, member: here || hosted };
}
