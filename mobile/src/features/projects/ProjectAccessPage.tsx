// Channel subpage: Access. Which bots can use it, as switches, or one line where every bot can use every channel.
import { router } from "expo-router";
import { Users } from "lucide-react-native";
import { View } from "react-native";
import { globalAccess, grantOf, toggleProject } from "@/features/bots/projectAccess";
import { ChannelFrame, ChannelRoute } from "@/features/channels/ChannelFrame";
import type { Project } from "@/link/types";
import { useBots, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { BotAvatar, Button, EmptyState, Group, Row, space, T } from "@/ui";
import { ACCESS_REASON, accessVia } from "./logic";

export function ProjectAccessContent({ project }: { project: Project }) {
  const settings = usePart("settings");
  const bots = useBots();
  const everyone = globalAccess(settings);

  return (
    <ChannelFrame project={project} title="Access">
      {bots.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No bots yet"
          text="Create a bot first so it can chat in this channel and keep its to-do list."
          action="New bot"
          onAction={() => router.push("/bot/new")}
        />
      ) : everyone ? (
        <View style={{ gap: space.md }}>
          <T variant="subhead" color="muted">Every bot can use every channel.</T>
          <Button title="Choose per bot" variant="secondary" style={{ alignSelf: "flex-start" }} onPress={() => router.push("/settings/access")} />
        </View>
      ) : (
        <View style={{ gap: space.sm }}>
          <Group inset={space.lg + 32 + space.md}>
            {bots.map((bot) => {
              const via = accessVia(settings, bot, project);
              // Only a switch that can't be changed here says why.
              const locked = via === "all";
              return (
                <Row
                  key={bot.id}
                  leading={<BotAvatar bot={bot} size={32} badge={false} />}
                  title={bot.name}
                  subtitle={locked ? ACCESS_REASON.all : undefined}
                  toggled={!!via}
                  disabled={locked}
                  onToggle={(on) =>
                    void attempt(api.setBotAccess(bot.id, toggleProject(grantOf(bot), project.id, on)))
                  }
                />
              );
            })}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            Bots with access can chat here and keep the to-do list.
          </T>
        </View>
      )}
    </ChannelFrame>
  );
}

export default function ProjectAccessPage() {
  return <ChannelRoute title="Access">{(project) => <ProjectAccessContent project={project} />}</ChannelRoute>;
}
