import { MenuView } from "@react-native-menu/menu";
import { showToast } from "@/state/store";
import { InstallBotsPicker, useInstallBots } from "@/features/settings/InstallBotsPicker";
import { pickSkillUpload } from "@/state/files";
import { askReplace } from "./replaceSkill";
import { finishSkillImport } from "./importSkill";
import { useTheme } from "@/ui";
import { type Href, router, Stack } from "expo-router";
import { BookOpen, Folder, FolderPlus, Plus, Puzzle, Sparkles, Terminal } from "lucide-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";
import type { SkillInfo, SkillUpload } from "@/link/types";
import { refresh, useCan, useCapability, useMember, useOnline, usePart, useSkills } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { markTold, pluginHref, useComputerKey, useInstalledPlugins, useToldNotices } from "@/features/market/plugins/calls";
import { skillsNotices } from "@/features/market/plugins/logic";
import { Notice } from "@/features/market/plugins/parts";
import { brand, Button, EmptyState, Field, Group, IconTile, Label, Loading, Page, Row, Sheet, space, T } from "@/ui";
import { Modal } from "@/ui/Modal";
import { FILTER_FROM, filterSkills, folderName, isBuiltIn, isScript, readableName, skillOrigin, skillsIn } from "./shared";

const open = (name: string, kind?: "script") => router.push({ pathname: "/skills/[name]", params: { name, ...(kind && { kind }) } });

function Upload({ file, close }: { file: SkillUpload; close: () => void }) {
  const selection = useInstallBots();
  const [busy, setBusy] = useState(false);
  async function submit() {
    const { bots, current } = selection;
    if (!bots || busy) return;
    setBusy(true);
    try {
      const added = await finishSkillImport(replace => api["skills.upload"]({ ...file, replace, bots }), askReplace, current);
      if (added) {
        showToast("Added " + added.length + (added.length === 1 ? " skill." : " skills."), "success");
        close();
        await refresh("skills");
      }
    } catch (error) { showToast(error instanceof Error ? error.message : "Upload failed.", "error"); }
    finally { setBusy(false); }
  }
  return (
    <Modal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={close}>
      <Sheet title="Upload skill" action="Upload" actionDisabled={!selection.bots} actionLoading={busy} onAction={() => void submit()} onClose={close}>
        <T>{file.filename}</T>
        <InstallBotsPicker selection={selection} busy={busy} />
      </Sheet>
    </Modal>
  );
}

/** The skills on the computer: the person's own and the ones that ship with it, then the linked folders and plugins. */
export default function Skills() {
  const online = useOnline();
  const canRead = useCan("skills", "read");
  const canCreate = useCan("skills", "create");
  const supportsUpload = useCapability("skill-upload-v1");
  // A script command runs on the computer, so it is the owner's alone ("script-commands-v1").
  // Both asked on every render: a hook behind `&&` runs on some renders only, and the hook order changes when the computer does.
  const scriptsOn = useCapability("script-commands-v1");
  const notMember = !useMember();
  const supportsScripts = scriptsOn && notMember;
  const {colors} = useTheme();
  const selection = useInstallBots();
  const [pendingFile, setPendingFile] = useState<{ file: SkillUpload; host?: string }>();
  async function upload() {
    try {
      const file = await pickSkillUpload();
      if (!file) return;
      if (!selection.current()) throw new Error("Reconnect to the same computer and try again.");
      setPendingFile({ file, host: selection.host });
    } catch (error) { showToast(error instanceof Error ? error.message : "Upload failed.", "error"); }
  }
  const canManage = useCan("skills", "manage");
  const member = useMember();
  const foldersOn = useCapability("folders-v1");
  const canFolders = !member && foldersOn;
  const skills = useSkills();
  const part = usePart("skills");
  const off = part?.disabled;
  const folders = part?.folders ?? [];
  const plugins = part?.plugins ?? [];
  // Told one time, where the person looks for the missing skills: a plugin that has skills is switched off.
  const notices = skillsNotices(useInstalledPlugins(), useComputerKey(), useToldNotices());
  const [query, setQuery] = useState("");
  // A switch holds its new place until the list comes back from the computer.
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const toggle = async (name: string, on: boolean) => {
    setPending((held) => ({ ...held, [name]: on }));
    await attempt(api.setSkillEnabled(name, on));
    await refresh("skills");
    setPending(({ [name]: _, ...rest }) => rest);
  };

  // Stops using a linked folder or plugin; the folder itself stays where it is.
  const unlink = (item: { id: string; path: string }, plugin: boolean) => {
    const name = folderName(item.path);
    Alert.alert((plugin ? "Remove the plugin " : "Remove the folder ") + name + "?", (plugin ? "Its skills, commands and MCP servers" : "Its skills") + " stop working for every bot. The folder itself stays on your computer.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: async () => {
          await attempt(api.removeSkillFolder(item.id), plugin ? "Removed the plugin " + name : "Unlinked " + name);
          await refresh("skills");
        },
      },
    ]);
  };

  const row = (skill: SkillInfo) => (
    <Row
      key={skill.name}
      leading={<IconTile icon={isBuiltIn(skill) ? Sparkles : isScript(skill) ? Terminal : skill.origin === "folder" ? Folder : BookOpen} color={isBuiltIn(skill) ? brand.tide : brand.clay} size={36} />}
      title={readableName(skill.name)}
      subtitle={[!isBuiltIn(skill) && skillOrigin(skill, folders), skill.description].filter(Boolean).join(" · ")}
      toggled={canManage ? (pending[skill.name] ?? (skill.enabled && !off?.includes(skill.name))) : undefined}
      onToggle={canManage ? (on) => void toggle(skill.name, on) : undefined}
      onPress={() => open(skill.name)}
    />
  );

  const shown = skills ? filterSkills(skills, query, folders) : [];
  const yours = shown.filter((skill) => !isBuiltIn(skill));
  const builtIn = shown.filter(isBuiltIn);
  const filtering = !!query.trim();

  const folderRow = (item: { id: string; path: string }, plugin: boolean) => {
    const count = plugin ? undefined : skillsIn(skills ?? [], item.id);
    return (
      <Row
        key={item.id}
        leading={<IconTile icon={plugin ? Puzzle : Folder} color={brand.clay} size={36} />}
        title={folderName(item.path)}
        subtitle={count === undefined ? item.path : count + (count === 1 ? " skill · " : " skills · ") + item.path}
        trailing={canManage ? <Button title="Remove" variant="secondary" size="sm" disabled={!online} accessibilityLabel={(plugin ? "Remove the plugin " : "Remove the folder ") + folderName(item.path)} onPress={() => unlink(item, plugin)} /> : undefined}
      />
    );
  };

  return (
    <Page title="Skills" keyboard>
      {pendingFile && pendingFile.host === selection.host && <Upload file={pendingFile.file} close={() => setPendingFile(undefined)} />}
      <Stack.Screen options={{ headerRight: canCreate ? () => <MenuView title="Add skill" actions={[{id:"create", title:"Create skill"}, ...(supportsUpload && online ? [{id:"upload", title:"Upload skill"}] : []), ...(supportsScripts ? [{id:"script", title:"Create script command"}] : [])]} onPressAction={({nativeEvent}) => nativeEvent.event === "upload" ? void upload() : nativeEvent.event === "script" ? open("new", "script") : open("new")}>
        <View accessible accessibilityRole="button" accessibilityLabel="Add skill" style={{width:44, height:44, alignItems:"center", justifyContent:"center"}}><Plus color={colors.ink} size={22} /></View>
      </MenuView> : undefined }} />
      {!canRead ? (
        <EmptyState title="Your team role can't view skills" />
      ) : !skills ? (
        <Loading />
      ) : (
        <>
          {notices.map((notice) => (
            <Notice
              key={notice.key}
              title={notice.title}
              text={notice.text}
              action="Open plugin"
              onAction={() => {
                markTold([notice.key]);
                router.push(pluginHref(notice.id));
              }}
              onClose={() => markTold([notice.key])}
            />
          ))}
          {skills.length > FILTER_FROM && <Field placeholder="Filter skills" accessibilityLabel="Filter skills" value={query} onChangeText={setQuery} autoCapitalize="none" autoCorrect={false} clearButtonMode="while-editing" returnKeyType="search" />}
          {(!filtering || yours.length > 0) && (
            <View>
              <Label>Yours</Label>
              <Group>{yours.length ? yours.map(row) : canCreate ? <Row leading={<IconTile icon={Plus} />} title="Write your first skill" tone="accent" onPress={() => open("new")} /> : <Row title="No skills of your own yet" />}</Group>
            </View>
          )}
          {builtIn.length > 0 && (
            <View>
              <Label>Built in</Label>
              <Group>{builtIn.map(row)}</Group>
            </View>
          )}
          {filtering && shown.length === 0 && (
            <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>
              {"No skills match “" + query.trim() + "”."}
            </T>
          )}
          {!member && (folders.length > 0 || canFolders) && (
            <View>
              <Label>Linked folders</Label>
              <Group>
                {folders.map((item) => folderRow(item, false))}
                {canFolders && (
                  <Row
                    leading={<IconTile icon={FolderPlus} />}
                    title="Add from folder…"
                    subtitle="A skill, a folder of skills or a plugin"
                    tone="accent"
                    disabled={!online}
                    onPress={() => router.push({ pathname: "/folders", params: { use: "skills" } } as unknown as Href)}
                  />
                )}
              </Group>
            </View>
          )}
          {!member && plugins.length > 0 && (
            <View>
              <Label>Plugins</Label>
              <Group>{plugins.map((item) => folderRow(item, true))}</Group>
            </View>
          )}
        </>
      )}
    </Page>
  );
}
