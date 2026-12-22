// The frame of a page inside a channel (src/app/projects/[id]/…): the Lead's color, the title and a line under it.
// Its route's id may be the project's or the conversation's, so old links and notifications open here too.
import { router, useLocalSearchParams } from "expo-router";
import type { ReactNode } from "react";
import { View } from "react-native";
import { FacePage } from "@/features/face/FacePage";
import type { Project } from "@/link/types";
import { useBots } from "@/state/hooks";
import { useApp } from "@/state/store";
import { EmptyState, Loading, space, T } from "@/ui";
import { channelLook, useChannel } from "./data";

export function ChannelFrame({ project, title, caption, actions, children }: { project: Project; title: string; caption?: string; actions?: ReactNode; children: ReactNode }) {
  const bots = useBots();
  const channel = useChannel(project.id);
  return (
    <FacePage title={title} accent={channelLook(bots, channel?.leadId).colors?.fill} actions={actions}>
      <View style={{ gap: 2 }}>
        <T variant="subhead" color="ink2">{project.name}</T>
        {!!caption && <T variant="footnote" color="muted">{caption}</T>}
      </View>
      {children}
    </FacePage>
  );
}

/** The channel's project for a page that needs one, or why there is nothing to show. */
export function ChannelRoute({ title, children }: { title: string; children: (project: Project) => ReactNode }) {
  const { id } = useLocalSearchParams<{ id: string }>();
  const channel = useChannel(id);
  const project = useApp((state) => state.parts.projects?.find((item) => item.id === channel?.projectId));
  const synced = useApp((state) => state.synced);
  if (project) return children(project);
  return (
    <FacePage title={title}>
      {!synced ? <Loading /> : channel
        ? <EmptyState title="Nothing here yet" text="Add shared work from the channel’s page first." action="Open channel" onAction={() => router.replace({ pathname: "/projects/[id]", params: { id: channel.id } })} />
        : <EmptyState title="This channel is no longer here" action="Channels" onAction={() => router.replace("/projects")} />}
    </FacePage>
  );
}
