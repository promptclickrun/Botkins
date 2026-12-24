// Project subpage: Artifacts (search, newest first, 20 at first then "Show N older",
// + opens existing attach screen, hold menu offers "Open chat" and "Remove from channel").
import { router } from "expo-router";
import { Paperclip, Plus } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { Alert, View } from "react-native";
import { ArtifactRow } from "@/features/artifacts/ArtifactBits";
import { ChannelFrame, ChannelRoute } from "@/features/channels/ChannelFrame";
import { openChat } from "@/features/chat/navigate";
import type { Artifact, Project } from "@/link/types";
import { useBots, useCapability, useOnline } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, EmptyState, Field, Group, HoldMenu, IconButton, Loading, space, T } from "@/ui";
import { artifactCount, filterProjectArtifacts, PAGE_SIZE, pageItems } from "./logic";

export function ProjectArtifactsContent({ project }: { project: Project }) {
  const capable = useCapability("project-artifacts-v1");
  const online = useOnline();
  const allBots = useBots();
  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const ids = (project.artifacts ?? []).join(" ");
  const revision = useApp((state) => state.parts.revs?.artifacts);
  const [items, setItems] = useState<Artifact[]>();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);

  useEffect(() => {
    if (!capable || !online) return;
    let live = true;
    api.projectArtifacts(project.id).then(
      (answer) => live && setItems(answer.items),
      () => live && setItems((held) => held ?? []),
    );
    return () => {
      live = false;
    };
  }, [capable, online, project.id, ids, revision]);

  const openAttach = () => router.push({ pathname: "/projects/attach", params: { id: project.id } });
  const confirmRemoveArtifact = (artifact: Artifact) => {
    Alert.alert(
      "Remove from " + project.name + "?",
      artifact.name + " stays in its chat and on the computer.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => void attempt(api.removeProjectArtifact(project.id, artifact.id), "Removed from " + project.name),
        },
      ],
    );
  };
  const count = items?.length ?? project.artifacts?.length ?? 0;

  const filtered = useMemo(() => {
    const sorted = [...(items ?? [])].sort((a, b) => b.time - a.time);
    return filterProjectArtifacts(sorted, query, (botId) => bots.get(botId)?.name);
  }, [items, query, bots]);
  const paged = useMemo(() => pageItems(filtered, limit), [filtered, limit]);

  if (!capable) {
    return (
      <ChannelFrame project={project} title="Artifacts">
        <EmptyState
          icon={Paperclip}
          title="Artifacts are unavailable"
          text="Update Botkins on your computer to attach artifacts to channels."
          action="Go back"
          onAction={() => router.back()}
        />
      </ChannelFrame>
    );
  }

  return (
    <ChannelFrame project={project} title="Artifacts" caption={count ? artifactCount(count) : undefined} actions={<IconButton icon={Plus} label="Attach an artifact" variant="soft" size={48} onPress={openAttach} />}>

      {items === undefined && count > 0 ? (
        <Loading />
      ) : count === 0 ? (
        <EmptyState
          icon={Paperclip}
          title="No artifacts attached"
          text="Keep files your bots made or received in one place for this channel."
          action="Attach an artifact"
          onAction={openAttach}
        />
      ) : (
        <View style={{ gap: space.lg }}>
          <Field
            placeholder="Search artifacts"
            accessibilityLabel="Search artifacts"
            value={query}
            onChangeText={(next) => {
              setQuery(next);
              setLimit(PAGE_SIZE);
            }}
            autoCorrect={false}
            returnKeyType="search"
          />

          {paged.visible.length === 0 ? (
            <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
              No artifacts match.
            </T>
          ) : (
            <Group inset={space.lg + 40 + space.md}>
              {paged.visible.map((artifact) => (
                <HoldMenu
                  key={artifact.id}
                  actions={[
                    ...(artifact.chatId ? [{ id: "chat", title: "Open chat", image: "bubble.left" }] : []),
                    { id: "remove", title: "Remove from channel", image: "minus.circle", attributes: { destructive: true } },
                  ]}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === "chat" && artifact.chatId) {
                      openChat(
                        artifact.chatId,
                        artifact.messageIndex !== undefined ? { at: String(artifact.messageIndex) } : undefined,
                      );
                    } else if (nativeEvent.event === "remove") {
                      confirmRemoveArtifact(artifact);
                    }
                  }}
                >
                  <ArtifactRow artifact={artifact} />
                </HoldMenu>
              ))}
            </Group>
          )}

          {paged.older > 0 && (
            <Button
              title={`Show ${paged.older} older`}
              variant="ghost"
              wide
              onPress={() => setLimit((prev) => prev + PAGE_SIZE)}
            />
          )}
        </View>
      )}
    </ChannelFrame>
  );
}

export default function ProjectArtifactsPage() {
  return <ChannelRoute title="Artifacts">{(project) => <ProjectArtifactsContent project={project} />}</ChannelRoute>;
}
