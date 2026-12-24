// Channel subpage: Folders. Tap one to make it the default or remove it; the header adds one, and GitHub is the last way in.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import { FolderMinus, FolderOpen, Plus } from "lucide-react-native";
import { Alert, View } from "react-native";
import { ChannelFrame, ChannelRoute } from "@/features/channels/ChannelFrame";
import type { Project } from "@/link/types";
import { useCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { EmptyState, Group, IconButton, IconTile, Row, space, T, useTheme } from "@/ui";
import { CloneForm } from "./ProjectFolders";

export function ProjectFoldersContent({ project }: { project: Project }) {
  const { colors } = useTheme();
  const canFolders = useCapability("folders-v1");
  const multiple = useCapability("project-folders-v1");
  const folders = project.folders?.length ? project.folders : project.folder ? [project.folder] : [];
  const pickFolder = () => router.push({ pathname: "/folders", params: { use: "project", id: project.id } } as unknown as Href);

  const removeSingle = () =>
    Alert.alert(
      "Remove the folder from " + project.name + "?",
      "Chats here lose the coding modes. Nothing in the folder is touched.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove folder",
          style: "destructive",
          onPress: () => void attempt(api.updateProject(project.id, { folder: null }), "Folder removed"),
        },
      ],
    );

  const removeMulti = (folder: string) =>
    Alert.alert("Remove this folder?", folder + " stays on the computer.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove folder",
        style: "destructive",
        onPress: () => void attempt(api.editProjectFolder(project.id, "remove", folder)),
      },
    ]);

  return (
    <ChannelFrame project={project} title="Folders" actions={canFolders && <IconButton icon={Plus} label={multiple ? "Add folder" : "Choose folder"} variant="soft" size={48} onPress={pickFolder} />}>

      {folders.length === 0 ? (
        <EmptyState
          icon={FolderOpen}
          title="No folder attached"
          text={
            canFolders
              ? "Add a folder on your computer to enable coding modes and git changes."
              : "Update the app on your computer to choose a folder from here."
          }
          action={canFolders ? "Add folder" : undefined}
          onAction={canFolders ? pickFolder : undefined}
        />
      ) : multiple ? (
        <Group inset={space.lg + 32 + space.md}>
          {folders.map((folder, index) => (
            <MenuView
              key={folder}
              title={folder}
              actions={[
                ...(index > 0 ? [{ id: "default", title: "Make default", image: "star" }] : []),
                { id: "remove", title: "Remove folder", image: "trash", attributes: { destructive: true } },
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "default") void attempt(api.editProjectFolder(project.id, "default", folder));
                else if (nativeEvent.event === "remove") removeMulti(folder);
              }}
              shouldOpenOnLongPress={false}
            >
              <View accessible accessibilityRole="button" accessibilityLabel={index === 0 ? folder + ", Default folder" : folder} accessibilityHint="Opens the choices">
                <Row
                  leading={<IconTile icon={FolderOpen} color={colors.ink2} />}
                  title={folder}
                  subtitle={index === 0 ? "Default folder" : undefined}
                  titleLines={2}
                  chevron
                />
              </View>
            </MenuView>
          ))}
        </Group>
      ) : (
        <Group>
          <View
            style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md }}
            accessible
            accessibilityLabel={"Folder on your computer, " + project.folder}
          >
            <FolderOpen size={18} color={colors.muted} strokeWidth={2.2} />
            <T variant="mono" color="ink2" numberOfLines={2} ellipsizeMode="middle" style={{ flex: 1 }}>
              {project.folder}
            </T>
          </View>
          {canFolders && <Row leading={<IconTile icon={FolderOpen} color={colors.ink2} />} title="Change folder…" onPress={pickFolder} />}
          <Row leading={<IconTile icon={FolderMinus} color={colors.danger} />} title="Remove folder" tone="danger" onPress={removeSingle} />
        </Group>
      )}

      <CloneForm id={project.id} />
    </ChannelFrame>
  );
}

export default function ProjectFoldersPage() {
  return <ChannelRoute title="Folders">{(project) => <ProjectFoldersContent project={project} />}</ChannelRoute>;
}
