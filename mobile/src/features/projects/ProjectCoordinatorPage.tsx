// Project subpages for the Coordinator ("project-coordinator-v1", the computer's src/ProjectCoordinator.tsx):
// the bot that wears the role, with its model and thinking (`/projects/[id]/coordinator`), and the project's Brief,
// read and edited (`/projects/[id]/brief`). Both are the owner's, as on the computer.
import { MenuView } from "@react-native-menu/menu";
import { router, Stack, useLocalSearchParams, usePreventRemove } from "expo-router";
import { Check, FileText, Sparkles } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { canUseProject } from "@/features/bots/projectAccess";
import type { Project } from "@/link/types";
import { useBots, useCapability, useMember, useModelsFor, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { BotAvatar, EmptyState, Field, Group, Label, Loading, Markdown, Page, Row, space, T, useTheme } from "@/ui";
import { BarButton } from "./ProjectPage";
import { CoordinatorRoutingSection } from "./DecisionRouting";
import { briefByline, coordinatorSummary, THINKING_LEVELS, thinkingLabel, type CoordinatorSetting } from "./coordinator";
import { findPipeline, SOFTWARE_AUTONOMOUS_PIPELINE_ID, SOFTWARE_PIPELINE_ID } from "@/features/work/pipelines";
import { PipelineChips } from "@/features/work/TaskPipeline";
import { useWorkflows } from "@/state/hooks";

function useProject() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const project = useApp((state) => state.parts.projects?.find((item) => item.id === id));
  const synced = useApp((state) => state.synced);
  return { project, synced };
}

function Gone({ synced }: { synced: boolean }) {
  return <Page>{synced ? <EmptyState title="This project is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}</Page>;
}

function Unavailable({ title }: { title: string }) {
  return (
    <Page title={title}>
      <EmptyState icon={Sparkles} title="Not available here" text="The project coordinator is the owner's, on a computer that has it." action="Go back" onAction={() => router.back()} />
    </Page>
  );
}

export function CoordinatorContent({ project }: { project: Project }) {
  const { colors } = useTheme();
  const settings = usePart("settings");
  const bots = useBots().filter((bot) => !bot.hidden && canUseProject(settings, bot, project));
  // The project's own computer runs its coordinator, with that computer's models.
  const models = useModelsFor((project as Project & { hostId?: string }).hostId).value ?? [];
  const current = project.coordinator;
  const [busy, setBusy] = useState(false);
  const save = async (next: CoordinatorSetting | null) => {
    setBusy(true);
    await attempt(api.setProjectCoordinator(project.id, next));
    setBusy(false);
  };
  const model = current?.model ? models.find((m) => m.id === current.model!.model && (!current.model!.provider || m.provider === current.model!.provider)) : undefined;
  const efforts = (model?.efforts?.length ? model.efforts : [...THINKING_LEVELS]).filter((level) => (THINKING_LEVELS as readonly string[]).includes(level));
  const available = models.filter((m) => m.available);
  const check = <Check size={18} color={colors.accentText} strokeWidth={2.6} />;
  return (
    <Page title="Coordinator" caption={coordinatorSummary(current, (id) => bots.find((b) => b.id === id)?.name, (id) => models.find((m) => m.id === id)?.name ?? id)}>
      <View style={{ gap: space.lg }}>
        <View>
          <Label>Who coordinates</Label>
          <Group inset={space.lg + 32 + space.md}>
            <Row title="None" subtitle="You pick the agent for each message" trailing={!current ? check : undefined} disabled={busy} onPress={() => void save(null)} />
            {bots.map((bot) => (
              <Row
                key={bot.id}
                leading={<BotAvatar bot={bot} size={32} badge={false} />}
                title={bot.name}
                subtitle={bot.role || undefined}
                trailing={current?.botId === bot.id ? check : undefined}
                disabled={busy}
                onPress={() => void save({ botId: bot.id, ...(current?.routing && { routing: current.routing }) })}
              />
            ))}
          </Group>
        </View>
        {current && (
          <View>
            <Label>How it answers</Label>
            <Group>
              <MenuView
                title="Model"
                actions={[{ id: "", title: "The bot's own model", state: !current.model ? "on" : "off" }, ...available.map((m) => ({ id: (m.provider ?? "") + "::" + m.id, title: m.name, subtitle: m.providerName, state: current.model?.model === m.id && (!current.model.provider || current.model.provider === m.provider) ? ("on" as const) : ("off" as const) }))]}
                onPressAction={({ nativeEvent }) => {
                  const sep = nativeEvent.event.indexOf("::");
                  const provider = sep >= 0 ? nativeEvent.event.slice(0, sep) : "";
                  const id = sep >= 0 ? nativeEvent.event.slice(sep + 2) : "";
                  const picked = available.find((m) => m.id === id && (m.provider ?? "") === provider);
                  void save({ ...current, model: picked ? { model: picked.id, ...(picked.provider && { provider: picked.provider }), ...(picked.source && { source: picked.source }) } : undefined, thinking: picked && current.thinking && !picked.efforts.includes(current.thinking) ? undefined : current.thinking });
                }}
                shouldOpenOnLongPress={false}
              >
                <Row title="Model" subtitle={model?.name ?? (current.model ? current.model.model : "The bot's own")} subtitleLines={2} chevron disabled={busy} />
              </MenuView>
              <MenuView
                title="Thinking"
                actions={[{ id: "", title: "Default", state: !current.thinking ? "on" : "off" }, ...efforts.map((level) => ({ id: level, title: thinkingLabel(level), state: current.thinking === level ? ("on" as const) : ("off" as const) }))]}
                onPressAction={({ nativeEvent }) => void save({ ...current, thinking: (nativeEvent.event || undefined) as CoordinatorSetting["thinking"] })}
                shouldOpenOnLongPress={false}
              >
                <Row title="Thinking" value={thinkingLabel(current.thinking)} chevron disabled={busy} />
              </MenuView>
            </Group>
          </View>
        )}
        {current && <CoordinatorRoutingSection project={project} current={current} save={save} busy={busy} />}
        <ProjectPipelineSection project={project} />
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          The coordinator answers in the project chat when you pick no other agent. It starts threads, files tasks, keeps the Brief, and reports back. It asks you before anything that can't be undone, such as a merge or a push.
        </T>
      </View>
    </Page>
  );
}

/** A project's default task pipeline ("task-pipelines-v1"): new tasks in it move through its stages. The owner's, as on the computer. */
function ProjectPipelineSection({ project }: { project: Project }) {
  const on = useCapability("task-pipelines-v1");
  const member = useMember();
  const workflows = useWorkflows();
  const [busy, setBusy] = useState(false);
  if (!on) return null;
  const current = findPipeline(workflows, project.defaultPipelineId);
  const set = async (id: string | null) => {
    setBusy(true);
    await attempt(api.setProjectPipeline(project.id, id), id ? "Pipeline set" : "Pipeline cleared");
    setBusy(false);
  };
  const setBypass = async (enabled: boolean) => {
    setBusy(true);
    await attempt(api.setProjectShipBypassRules(project.id, enabled), enabled ? "Ship bypass enabled" : "Ship bypass disabled");
    setBusy(false);
  };
  return (
    <View style={{ gap: space.sm }}>
      <Label>Default pipeline</Label>
      <PipelineChips projectId={project.id} value={project.defaultPipelineId ?? null} onChange={(id) => void set(id)} none="None" disabled={busy} />
      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
        {current
          ? "New tasks move through " + current.name + ": " + current.stages.map((s) => s.name).join(" → ") + ". An epic can pick its own."
          : "New tasks use the plain lanes. Software adds Spec, Build in a git worktree, Review, Verify and Ship with human gates; Software (Autonomous) runs end to end without human approval gates."}
      </T>
      {!current && (
        <Group>
          <Row title="Use the Software pipeline" subtitle="Pauses for approval on Spec and Ship" chevron disabled={busy} onPress={() => void set(SOFTWARE_PIPELINE_ID)} />
          <Row title="Use Software (Autonomous)" subtitle="No human approval on Spec or Ship" chevron disabled={busy} onPress={() => void set(SOFTWARE_AUTONOMOUS_PIPELINE_ID)} />
        </Group>
      )}
      {!member && (
        <Group>
          <Row
            title="Bypass branch rules on Ship"
            subtitle="When required checks pass, Ship merges even if branch rules ask for another review."
            subtitleLines={3}
            toggled={!!project.shipBypassRules}
            disabled={busy}
            onToggle={(next) => void setBypass(next)}
          />
        </Group>
      )}
    </View>
  );
}

export function BriefContent({ project }: { project: Project }) {
  const bots = useBots();
  const brief = project.brief;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(brief?.text ?? "");
  const [busy, setBusy] = useState(false);
  // A coordinator's brief_update shows at once, unless the person is editing.
  useEffect(() => {
    if (!editing) setDraft(brief?.text ?? "");
  }, [brief?.text, brief?.updatedAt, editing]);
  const dirty = editing && draft !== (brief?.text ?? "");
  usePreventRemove(dirty, ({ repeat }) =>
    Alert.alert("Discard your changes?", undefined, [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: repeat },
    ]),
  );
  const save = async () => {
    setBusy(true);
    const saved = await attempt(api.setProjectBrief(project.id, draft), "Saved the Brief");
    setBusy(false);
    if (saved) setEditing(false);
  };
  const coordinator = project.coordinator && bots.find((b) => b.id === project.coordinator!.botId);
  const byline = briefByline(brief, (id) => bots.find((b) => b.id === id)?.name);
  return (
    <Page title="Brief" caption={editing ? undefined : byline || undefined} keyboard={editing}>
      <Stack.Screen
        options={{
          headerRight: () =>
            editing ? (
              <BarButton title={busy ? "Saving…" : "Save"} onPress={() => void save()} />
            ) : (
              <BarButton title="Edit" onPress={() => setEditing(true)} />
            ),
          headerLeft: editing
            ? () => (
                <BarButton
                  title="Cancel"
                  onPress={() => {
                    setEditing(false);
                    setDraft(brief?.text ?? "");
                  }}
                />
              )
            : undefined,
        }}
      />
      {editing ? (
        <Field area mono autoFocus accessibilityLabel="Brief" placeholder={"# Goals\n\n# Decisions\n\n# Conventions"} value={draft} onChangeText={setDraft} maxLength={20000} containerStyle={{ minHeight: 320 }} />
      ) : brief?.text ? (
        <Markdown text={brief.text} />
      ) : (
        <EmptyState
          icon={FileText}
          title="No Brief yet"
          text={coordinator ? coordinator.name + " keeps the goals, decisions and conventions here as the work goes." : "Write down the goals, decisions and conventions every agent should know."}
          action="Write the Brief"
          onAction={() => setEditing(true)}
        />
      )}
    </Page>
  );
}

export function ProjectCoordinatorPage() {
  const { project, synced } = useProject();
  const on = useCapability("project-coordinator-v1") && !useMember();
  if (!project) return <Gone synced={synced} />;
  if (!on) return <Unavailable title="Coordinator" />;
  return <CoordinatorContent project={project} />;
}

export function ProjectBriefPage() {
  const { project, synced } = useProject();
  const on = useCapability("project-coordinator-v1") && !useMember();
  if (!project) return <Gone synced={synced} />;
  if (!on) return <Unavailable title="Brief" />;
  return <BriefContent project={project} />;
}
