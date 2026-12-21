import { MenuView } from "@react-native-menu/menu";
import { ChevronsUpDown } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import type { Project } from "@/link/types";
import { useCapability, useHostCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { Button, Field, Row, space, useTheme } from "@/ui";
import { folderActions, folderLabel } from "./logic";

export function FolderChoice({ project, value, change }: { project?: Project; value?: string; change: (path: string) => void }) {
  const { colors } = useTheme();
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const enabled = useHostCapability("project-folders-v1", hostOfId(project?.id, primary));
  if (!enabled || !project?.folders || project.folders.length < 2) return null;
  const actions = folderActions(project, value);
  const selected = actions.find(action => action.state === "on")?.title ?? project.folders[0]!;
  return (
    <MenuView title="Working folder" actions={actions} isAnchoredToRight onPressAction={({ nativeEvent }) => {
      const next = actions.find(action => action.id === nativeEvent.event);
      if (next) change(next.title);
    }}>
      <View accessible accessibilityRole="button" accessibilityLabel={"Working folder, " + selected}>
        <Row title="Working folder" value={folderLabel(selected)} trailing={<ChevronsUpDown size={16} color={colors.muted} />} />
      </View>
    </MenuView>
  );
}

export function CloneForm({ id, name, done, defaultOpen = false }: { id?: string; name?: string; done?: (id: string) => void; defaultOpen?: boolean }) {
  const enabled = useCapability("project-clone-v1");
  const [open, setOpen] = useState(defaultOpen);
  const [repo, setRepo] = useState("");
  const [parent, setParent] = useState("");
  const [busy, setBusy] = useState(false);
  if (!enabled) return null;
  if (!open) return <Button title="Add from GitHub" variant="secondary" onPress={() => setOpen(true)} />;
  return <View style={{ gap: space.sm }}>
    <Field label="GitHub repository" value={repo} onChangeText={setRepo} autoCapitalize="none" autoCorrect={false} placeholder="owner/repo" />
    <Field label="Parent folder on the computer" value={parent} onChangeText={setParent} autoCapitalize="none" autoCorrect={false} placeholder="Home folder" />
    <Button title={busy ? "Cloning…" : "Clone repository"} loading={busy} disabled={!repo.trim() || busy} onPress={async () => {
      setBusy(true);
      const project = await attempt(api.cloneProjectRepository(repo, parent, id, { name: name?.trim() || undefined }));
      setBusy(false);
      if (project) { setOpen(false); setRepo(""); done?.(project); }
    }} />
  </View>;
}
