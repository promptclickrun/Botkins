// Channel subpages for the Lead, a project's Coordinator ("project-coordinator-v1", the computer's src/ProjectCoordinator.tsx):
// the bot that wears the role, with its model and thinking (`/projects/[id]/coordinator`), and the project's Brief,
// read and edited (`/projects/[id]/brief`). Both are the owner's, as on the computer.
import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { Check, Sparkles } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import { canUseProject } from "@/features/bots/projectAccess";
import { ChannelFrame, ChannelRoute } from "@/features/channels/ChannelFrame";
import { ChannelBrief } from "@/features/channels/ChannelGoals";
import { useChannelHost } from "@/features/channels/data";
import type { Project } from "@/link/types";
import { useBots, useCapability, useMember, useModelsFor, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { BotAvatar, EmptyState, Group, Label, Row, space, T, useTheme } from "@/ui";
import { CoordinatorRoutingSection } from "./DecisionRouting";
import { briefByline, coordinatorSummary, THINKING_LEVELS, thinkingLabel, type CoordinatorSetting } from "./coordinator";
import { findPipeline, SOFTWARE_AUTONOMOUS_PIPELINE_ID, SOFTWARE_PIPELINE_ID } from "@/features/work/pipelines";
import { PipelineChips } from "@/features/work/TaskPipeline";
import { useWorkflows } from "@/state/hooks";

function Unavailable({ project, title }: { project: Project; title: string }) {
  return (
    <ChannelFrame project={project} title={title}>
      <EmptyState icon={Sparkles} title="Not available here" text="This is the owner's, on a computer that has it." action="Go back" onAction={() => router.back()} />
    </ChannelFrame>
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
    <ChannelFrame project={project} title="Lead" caption={coordinatorSummary(current, (id) => bots.find((b) => b.id === id)?.name, (id) => models.find((m) => m.id === id)?.name ?? id)}>
      <View style={{ gap: space.lg }}>
        <View>
          <Label>Who leads</Label>
          <Group inset={space.lg + 32 + space.md}>
            <Row title="None" subtitle="You pick the bot for each message" trailing={!current ? check : undefined} disabled={busy} onPress={() => void save(null)} />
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
          The Lead answers in the channel when you pick no other bot. It starts threads, files tasks, keeps the Brief and reports back. It asks you before anything that can't be undone, such as a merge or a push.
        </T>
      </View>
    </ChannelFrame>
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

export function ProjectCoordinatorPage() {
  const on = useCapability("project-coordinator-v1");
  const member = useMember();
  return <ChannelRoute title="Lead">{(project) => on && !member ? <CoordinatorContent project={project} /> : <Unavailable project={project} title="Lead" />}</ChannelRoute>;
}

export function ProjectBriefPage() {
  const member = useMember();
  return <ChannelRoute title="Brief">{(project) => member ? <Unavailable project={project} title="Brief" /> : <BriefContent project={project} />}</ChannelRoute>;
}

function BriefContent({ project }: { project: Project }) {
  const bots = useBots();
  const { shared } = useChannelHost(project.id);
  const kept = useCapability("project-coordinator-v1");
  if (!shared && !kept) return <Unavailable project={project} title="Brief" />;
  return (
    <ChannelFrame project={project} title="Brief">
      <ChannelBrief project={project} shared={shared} line={briefByline(project.brief, (id) => bots.find((bot) => bot.id === id)?.name)} />
    </ChannelFrame>
  );
}
