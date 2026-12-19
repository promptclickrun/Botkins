import { router, Stack, useLocalSearchParams } from "expo-router";
import { FolderPlus, Plus, X } from "lucide-react-native";
import { Fragment, useMemo, useState } from "react";
import { View } from "react-native";
import { DuoBrowser } from "@/features/files/DuoBrowser";
import TeamWork from "@/features/work/TeamWork";
import type { Project } from "@/link/types";
import { useCapability, useMember, usePart, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, EmptyState, Field, IconButton, Loading, Mascot, Page, Row, space, TwoUp, useShape, useTheme } from "@/ui";
import { ProjectIndex } from "./ProjectPage";
import { CloneForm } from "./ProjectFolders";
import { StudioCover } from "./StudioCover";
import { StudioPages } from "./StudioPages";

const PAGE_SIZE = 8;

function subtitleOf(project: Project) {
  const open = project.todos.filter((todo) => !todo.done).length;
  if (open) return open === 1 ? "1 to-do" : open + " to-dos";
  return project.description || (project.todos.length ? "All done" : undefined);
}

/** A new project by name, or from a folder on the computer ("Add folder…"). */
function NewProject({ onClose, open }: { onClose: () => void; open: (id: string) => void }) {
  const canFolders = useCapability("folders-v1");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const fromFolder = () => {
    onClose();
    router.push({ pathname: "/folders", params: { use: "project-new" } });
  };
  const add = async () => {
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true);
    const id = await attempt(api.createProject({ name: clean }));
    setBusy(false);
    if (!id) return;
    onClose();
    open(id);
  };
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Field
          placeholder="Project name"
          accessibilityLabel="New project name"
          value={name}
          onChangeText={setName}
          autoFocus
          returnKeyType="done"
          maxLength={80}
          onSubmitEditing={() => void add()}
          containerStyle={{ flex: 1 }}
        />
        <Button title="Add" onPress={() => void add()} disabled={!name.trim()} loading={busy} />
      </View>
      <CloneForm name={name} done={(id) => { onClose(); open(id); }} />
      {canFolders && <Button title="Add folder…" icon={FolderPlus} variant="ghost" size="sm" onPress={fromFolder} style={{ alignSelf: "flex-start" }} />}
    </View>
  );
}

/** The most recently used projects first, with the same covers as their plans. */
export function ProjectList({ adding, setAdding, selected, select }: { adding: boolean; setAdding: (adding: boolean) => void; selected?: string; select?: (id: string) => void }) {
  const Columns = select ? Fragment : TwoUp;
  const open = select ?? ((id: string) => router.push({ pathname: "/projects/[id]", params: { id } }));
  const projects = usePart("projects");
  const synced = useApp((state) => state.synced);
  const [query, setQuery] = useState("");
  const sorted = useMemo(() => [...(projects ?? [])].sort((a, b) => b.lastUsed - a.lastUsed), [projects]);
  const words = query.trim().toLowerCase();
  const matches = words ? sorted.filter((project) => project.name.toLowerCase().includes(words)) : sorted;
  return (
    <View style={{ gap: space.sm }}>
      {synced && adding && <NewProject onClose={() => setAdding(false)} open={open} />}
      {(sorted.length > PAGE_SIZE || !!query) && (
        <Field accessibilityLabel="Search projects" placeholder="Search projects" value={query} onChangeText={setQuery} autoCorrect={false} clearButtonMode="while-editing" />
      )}
      {matches.length ? (
        <StudioPages items={matches} size={PAGE_SIZE} key={words}>
          {(page) => (
            <Columns>
              {page.map((project) => (
                <View key={project.id} style={{ marginHorizontal: -space.lg }}>
                  <Row
                    leading={<StudioCover project={project} thumbnail />}
                    title={project.name}
                    titleLines={2}
                    subtitle={subtitleOf(project)}
                    tone={project.id === selected ? "accent" : undefined}
                    value={project.id === selected ? "Selected" : undefined}
                    chevron={!select}
                    onPress={() => open(project.id)}
                  />
                </View>
              ))}
            </Columns>
          )}
        </StudioPages>
      ) : !synced ? <Loading /> : words ? (
        <EmptyState title="No matching projects" action="Clear search" onAction={() => setQuery("")} />
      ) : !adding && <EmptyState art={<Mascot size={104} state="planning" />} title="No projects yet" action="New project" onAction={() => setAdding(true)} />}
    </View>
  );
}

function ProjectsScreen({ tab = false }: { tab?: boolean }) {
  const { duo } = useShape();
  const [selected, select] = useState<string>();
  const project = useApp(state => selected ? state.parts.projects?.find(item => item.id === selected) : undefined);
  const { colors } = useTheme();
  const synced = useApp((state) => state.synced);
  const ready = useReady();
  const member = useMember();
  const { new: fresh } = useLocalSearchParams<{ new?: string }>();
  const [adding, setAdding] = useState(!tab && fresh === "1");
  const action = synced && !member ? (
    <IconButton icon={adding ? X : Plus} label={adding ? "Cancel new project" : "New project"} size={44} color={colors.accentText} variant={tab ? "glass" : "plain"} onPress={() => setAdding(!adding)} />
  ) : null;
  if (duo && !member) {
    const close = () => select(undefined);
    return (
      <DuoBrowser title="Projects" tab={tab} actions={action} close={close}
        detail={ready && project ? <ProjectIndex key={project.id} project={project} onClose={close} /> : null}>
        <Page keyboard>{ready ? <ProjectList adding={adding} setAdding={setAdding} selected={project?.id} select={select} /> : <Loading />}</Page>
      </DuoBrowser>
    );
  }
  return (
    <Page title={tab ? "Projects" : undefined} tab={tab} actions={tab ? action : undefined} keyboard>
      {!tab && <Stack.Screen options={{ headerTitle: "Projects", headerRight: () => action }} />}
      {!ready ? <Loading /> : member ? <EmptyState title="Only the owner can manage projects" /> : <ProjectList adding={adding} setAdding={setAdding} />}
    </Page>
  );
}

export function ProjectsTab() {
  return useMember() ? <TeamWork dock /> : <ProjectsScreen tab />;
}

/** Pushed from Work or All. `/projects?new=1` opens the form immediately. */
export default function Projects() {
  return <ProjectsScreen />;
}
