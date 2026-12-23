import { router, useLocalSearchParams } from "expo-router";
import { useDraftExit } from "@/ui/useDraftExit";
import {
  Archive,
  Check,
  CheckSquare,
  ChevronDown,
  CircleAlert,
  FileText,
  Layers,
  MessageCircle,
  Paperclip,
  Plus,
  Send,
  StickyNote,
  Trash2,
  User,
  X,
} from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { panelText } from "../../../../desktop/src/shared/legacyCard";
import { ActivityIndicator, Alert, ScrollView, type TextInputInstance, View } from "react-native";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import { documentPickerModule } from "@/features/chat/native";
import { MAX_FILES, upload } from "@/features/chat/uploads";
import type {
  Bot,
  BotTask,
  TaskActor,
  TaskKind,
  TaskPriority,
  TaskReviewMode,
  TaskReviewRule,
  TaskWorkingNote,
} from "@/link/types";
import { useBots, useCapability, useMember, usePart, useWorkflows } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { externalActors, type ExternalChoice } from "../../../../desktop/src/shared/externalActors";
import type { ExternalPrincipalSummary } from "../../../../desktop/src/shared/externalAgents";
import { useExternalActors } from "./useExternalActors";
import { StopExternalTask } from "./StopExternalTask";
import { showToast, useApp } from "@/state/store";
import { ago } from "@/state/time";
import {
  Badge,
  BotAvatar,
  Button,
  Chip,
  EmptyState,
  Field,
  Group,
  ReviewSheet,
  IconTile,
  Label,
  Loading,
  Markdown,
  radius,
  Row,
  Segmented,
  space,
  T,
  Tap,
  useTheme,
} from "@/ui";
import { FaceScroll } from "@/features/bots/FaceScroll";
import { FacePage, leaveFacePage } from "@/features/face/FacePage";
import { STATUS_LABEL, STATUS_TONE } from "./bits";
import {
  actorDisplayName,
  actorKey,
  ancestorEpicOf,
  effectiveAssignee,
  effectiveOrchestrator,
  effectiveReviewRule,
  effectiveReviewers,
  memberCanInterjectTask,
  reviewProgress,
  sameActor,
  taskShortKey,
  type PersonOption,
} from "./taskViews";
import { canOfferEnableBypassAndRetry, draftReviewers, findPipeline, pipelineIdOf } from "./pipelines";
import { PipelineChips, TaskPipelinePanel } from "./TaskPipeline";

const KINDS: { value: TaskKind; label: string }[] = [
  { value: "task", label: "Task" },
  { value: "epic", label: "Epic" },
];
const PRIORITIES: { value: TaskPriority; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "normal", label: "Normal" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];
const STARTS: { value: "later" | "ready"; label: string }[] = [
  { value: "later", label: "Later" },
  { value: "ready", label: "Ready" },
];
const REVIEW_RULES: { value: TaskReviewRule; label: string }[] = [
  { value: "all", label: "All approve" },
  { value: "any", label: "Any one" },
];

export default function TaskEditor() {
  const { id, kind, botId, projectId, parentId } = useLocalSearchParams<{
    id: string;
    kind?: string;
    /** Whose page New task was pressed on: the task starts as that bot's. */
    botId?: string;
    projectId?: string;
    parentId?: string;
  }>();
  const tasks = usePart("tasks");
  const synced = useApp((state) => state.synced);
  const task = tasks?.find((item) => item.id === id);
  if (id !== "new" && !task)
    return <FacePage title="Task">{synced ? <EmptyState title="This task is gone" action="Go back" onAction={leaveFacePage} /> : <Loading />}</FacePage>;
  return (
    <Editor
      key={task?.id ?? "new-" + (kind ?? "task") + "-" + (parentId ?? "")}
      task={task}
      initialKind={kind === "epic" ? "epic" : "task"}
      initialBotId={botId || null}
      initialProjectId={projectId || null}
      initialParentId={parentId || null}
    />
  );
}

export type UnavailableExternalActor = {
  id: string;
  name: string;
  label: string;
  revoked: boolean;
};

/** Describes an existing external actor that is not among the currently eligible choices. */
export function unavailableExternalActor(
  id: string,
  directory: readonly ExternalPrincipalSummary[],
): UnavailableExternalActor {
  const entry = directory.find((p) => p.id === id);
  const revoked = entry?.status === "revoked";
  const name = entry?.profile.name?.trim() || (id ? `External agent ${id.slice(-8)}` : "External agent");
  return {
    id,
    name,
    label: `${name} (${revoked ? "revoked" : "unavailable"})`,
    revoked,
  };
}

/** Horizontal Actor chip picker (bots + people + optional none). */
function ActorChips({
  external = [],
  externalDirectory = [],
  bots,
  people,
  value,
  onChange,
  none,
  disabled,
}: {
  bots: Bot[];
  people: readonly PersonOption[];
  value: TaskActor | null;
  external?: ExternalChoice[];
  externalDirectory?: readonly ExternalPrincipalSummary[];
  onChange: (actor: TaskActor | null) => void;
  none?: string;
  disabled?: boolean;
}) {
  const unavailable =
    value?.kind === "external" && !external.some((agent) => agent.id === value.id)
      ? unavailableExternalActor(value.id, externalDirectory)
      : null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={{ marginHorizontal: -space.xl, opacity: disabled ? 0.5 : 1 }}
      contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
      pointerEvents={disabled ? "none" : "auto"}
    >
      {!!none && <Chip label={none} selected={value === null} onPress={() => onChange(null)} />}
      {unavailable && (
        <Chip
          key={"external:unavailable:" + unavailable.id}
          label={unavailable.label}
          icon={CircleAlert}
          selected
          accessibilityLabel={unavailable.label}
          onPress={() => {}}
        />
      )}
      {external.map((agent) => (
        <Chip
          key={"external:" + agent.id}
          label={`${agent.name} (external)`}
          selected={value?.kind === "external" && value.id === agent.id}
          onPress={() => onChange({ kind: "external", id: agent.id })}
        />
      ))}
      {bots.map((bot) => (
        <Chip
          key={"bot:" + bot.id}
          label={bot.name}
          selected={value?.kind === "bot" && value.id === bot.id}
          onPress={() => onChange({ kind: "bot", id: bot.id })}
          leading={<BotAvatar bot={bot} size={24} badge={false} style={{ marginLeft: -8 }} />}
        />
      ))}
      {people.map((person) => (
        <Chip
          key={"person:" + person.id}
          label={person.name}
          icon={User}
          selected={value?.kind === "person" && value.id === person.id}
          onPress={() => onChange({ kind: "person", id: person.id })}
        />
      ))}
    </ScrollView>
  );
}

/** Multi-select reviewer chip picker (bots + people + external agents with confirmed removal for unavailable ones). */
function ReviewerChips({
  external,
  externalDirectory = [],
  bots,
  people,
  values,
  onChange,
  disabled,
}: {
  bots: Bot[];
  people: readonly PersonOption[];
  values: TaskActor[];
  external: ExternalChoice[];
  externalDirectory?: readonly ExternalPrincipalSummary[];
  onChange: (next: TaskActor[]) => void;
  disabled?: boolean;
}) {
  const unavailable = values
    .filter((r) => r.kind === "external" && !external.some((agent) => agent.id === r.id))
    .map((actor) => ({ actor, info: unavailableExternalActor(actor.id, externalDirectory) }));

  const toggle = (actor: TaskActor) => {
    const exists = values.some((r) => sameActor(r, actor));
    onChange(exists ? values.filter((r) => !sameActor(r, actor)) : [...values, actor]);
  };

  const askRemoveUnavailable = (actor: TaskActor, info: UnavailableExternalActor) => {
    Alert.alert(
      `Remove ${info.name}?`,
      info.revoked
        ? `${info.name} is revoked and can no longer review this task. It will be removed from reviewers when you save.`
        : `${info.name} is unavailable for this task. It will be removed from reviewers when you save.`,
      [
        { text: "Keep reviewer", style: "cancel" },
        {
          text: "Remove reviewer",
          style: "destructive",
          onPress: () => onChange(values.filter((r) => !sameActor(r, actor))),
        },
      ],
    );
  };

  const handleAutoAccept = () => {
    if (unavailable.length === 0) {
      onChange([]);
      return;
    }
    const names = unavailable.map((item) => item.info.name).join(", ");
    Alert.alert(
      unavailable.length === 1 ? `Remove ${names}?` : "Remove unavailable reviewers?",
      `Switching to auto-accept removes ${names} and clears the reviewer list when you save.`,
      [
        { text: "Keep reviewers", style: "cancel" },
        {
          text: "Remove reviewers",
          style: "destructive",
          onPress: () => onChange([]),
        },
      ],
    );
  };

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={{ marginHorizontal: -space.xl, opacity: disabled ? 0.5 : 1 }}
      contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
      pointerEvents={disabled ? "none" : "auto"}
    >
      <Chip label="Auto-accept" selected={values.length === 0} onPress={handleAutoAccept} />
      {unavailable.map(({ actor, info }) => (
        <Chip
          key={"external:unavailable:" + info.id}
          label={info.label}
          icon={CircleAlert}
          selected
          accessibilityLabel={`Remove reviewer ${info.label}`}
          onPress={() => askRemoveUnavailable(actor, info)}
        />
      ))}
      {external.map((agent) => {
        const actor: TaskActor = { kind: "external", id: agent.id };
        return (
          <Chip
            key={"external:" + agent.id}
            label={`${agent.name} (external)`}
            selected={values.some((r) => sameActor(r, actor))}
            onPress={() => toggle(actor)}
          />
        );
      })}
      {people.map((person) => {
        const actor: TaskActor = { kind: "person", id: person.id };
        const selected = values.some((r) => sameActor(r, actor));
        return <Chip key={"person:" + person.id} label={person.name} icon={User} selected={selected} onPress={() => toggle(actor)} />;
      })}
      {bots.map((bot) => {
        const actor: TaskActor = { kind: "bot", id: bot.id };
        const selected = values.some((r) => sameActor(r, actor));
        return (
          <Chip
            key={"bot:" + bot.id}
            label={bot.name}
            selected={selected}
            onPress={() => toggle(actor)}
            leading={<BotAvatar bot={bot} size={24} badge={false} style={{ marginLeft: -8 }} />}
          />
        );
      })}
    </ScrollView>
  );
}

function Editor({
  task,
  initialKind,
  initialBotId,
  initialProjectId,
  initialParentId,
}: {
  task?: BotTask;
  initialKind: TaskKind;
  initialBotId: string | null;
  initialProjectId: string | null;
  initialParentId: string | null;
}) {
  const { colors } = useTheme();
  const bots = useBots();
  const allTasks = usePart("tasks") ?? [];
  const allProjects = usePart("projects") ?? [];
  const team = usePart("team");
  const meta = usePart("meta");
  const member = useMember();
  const memberId = meta?.you?.kind === "member" ? meta.you.memberId : null;
  const canTaskRoles = useCapability("task-roles-v1");
  const canInterject = useCapability("task-interject-v1");
  const canUpload = useCapability("uploads-v1");
  const parentEpic = useMemo(() => (task ? ancestorEpicOf(task, allTasks) : null), [task, allTasks]);
  const mayInterject = useMemo(
    () =>
      !task
        ? false
        : !member ||
          (!!memberId &&
            memberCanInterjectTask(task, memberId, {
              epic: parentEpic,
              isBot: (id) => bots.some((b) => b.id === id),
            })),
    [task, member, memberId, parentEpic, bots],
  );

  const people = useMemo<PersonOption[]>(() => {
    const raw = team?.people;
    if (Array.isArray(raw) && raw.length > 0) return raw;
    return [{ id: "owner", name: "You" }];
  }, [team]);

  const projects = useMemo(
    () => [...allProjects].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [allProjects],
  );
  const epics = useMemo(
    () => allTasks.filter((t) => t.kind === "epic" && t.status !== "archived" && t.id !== task?.id),
    [allTasks, task?.id],
  );
  const selectableEpics = useMemo(
    () => epics.filter((ep) => ep.status !== "done" || ep.id === task?.parentId),
    [epics, task?.parentId],
  );
  const parentEpicInit = initialParentId ? allTasks.find((t) => t.id === initialParentId) : undefined;
  const currentParentEpic = task?.parentId ? allTasks.find((t) => t.id === task.parentId) : parentEpicInit;

  const shownBots = useMemo(
    () =>
      bots.filter(
        (bot) =>
          !bot.hidden ||
          bot.id === task?.botId ||
          bot.id === task?.orchestratorBotId ||
          task?.assignee?.id === bot.id ||
          task?.orchestrator?.id === bot.id ||
          task?.reviewers?.some((r) => r.kind === "bot" && r.id === bot.id),
      ),
    [bots, task],
  );

  const [kind, setKind] = useState<TaskKind>(task?.kind === "epic" ? "epic" : task ? "task" : initialKind);
  const [title, setTitle] = useState(task?.title ?? "");
  const [body, setBody] = useState(task?.body ?? "");
  const details = useRef<TextInputInstance>(null);
  // Keep existing work and inherited assignments visible. A fresh task starts with the essentials.
  const [moreOptions, setMoreOptions] = useState(() => task
    // An existing task keeps them folded until one is set, so opening it shows the work first.
    ? task.kind === "epic" || !!(task.parentId || task.orchestrator || task.reviewers?.length || task.pipelineId) || typeof task.shipBypassRules === "boolean"
      // Ship may merge past branch rules here, so that shows at once.
      || !!allProjects.find((p) => p.id === task.projectId)?.shipBypassRules
    : initialKind === "epic" || !!initialParentId || !!initialProjectId);
  const [assignee, setAssignee] = useState<TaskActor | null>(task ? effectiveAssignee(task) : initialBotId ? { kind: "bot", id: initialBotId } : null);
  const [orchestrator, setOrchestrator] = useState<TaskActor | null>(
    task ? effectiveOrchestrator(task) : parentEpicInit ? effectiveOrchestrator(parentEpicInit) : null,
  );
  const [chosenReviewers, setReviewers] = useState<TaskActor[] | null>(() => task ? effectiveReviewers(task, currentParentEpic) : null);
  const [reviewRule, setReviewRule] = useState<TaskReviewRule>(task ? effectiveReviewRule(task) : "all");
  const [targetDate, setTargetDate] = useState(task?.targetDate ?? "");
  const [projectId, setProjectId] = useState<string | null>(
    task ? (task.projectId ?? null) : (initialProjectId ?? parentEpicInit?.projectId ?? null),
  );
  const externalDirectory = useExternalActors();
  const external = useMemo(
    () => externalActors(externalDirectory, bots, "tasks", task?.id, projectId),
    [externalDirectory, bots, task?.id, projectId],
  );
  const assigneeUnavailable =
    assignee?.kind === "external" && !external.some((agent) => agent.id === assignee.id)
      ? unavailableExternalActor(assignee.id, externalDirectory)
      : null;
  const displayActor = (actor: TaskActor | null | undefined) => {
    if (actor?.kind === "external") {
      const entry = externalDirectory.find((p) => p.id === actor.id);
      if (entry?.profile.name?.trim()) {
        return entry.status === "revoked" ? `${entry.profile.name.trim()} (revoked)` : entry.profile.name.trim();
      }
    }
    return actorDisplayName(actor, bots, people);
  };
  const [parentId, setParentId] = useState<string | null>(
    task ? (task.parentId ?? null) : initialKind === "epic" ? null : initialParentId,
  );
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? "normal");
  const [start, setStart] = useState<"later" | "ready">("ready");
  // A new task's own pipeline (null: its Epic's or project's, if any), or an Epic's pipeline for its tasks ("task-pipelines-v1").
  const [pipelineId, setPipelineId] = useState<string | null>(task?.pipelineId ?? null);
  const selectedProject = useMemo(() => (projectId ? allProjects.find((p) => p.id === projectId) : undefined), [projectId, allProjects]);
  const reviewers = chosenReviewers ?? (kind === "epic" ? [] : draftReviewers(
    pipelineId || pipelineIdOf({ id: "new", status: "later", projectId: projectId ?? undefined, parentId: parentId ?? undefined }, { tasks: allTasks, projects }),
    orchestrator, selectedProject?.coordinator?.botId, parentEpicInit && effectiveOrchestrator(parentEpicInit),
  ));
  const unavailableReviewers = reviewers
    .filter((r) => r.kind === "external" && !external.some((agent) => agent.id === r.id))
    .map((r) => unavailableExternalActor(r.id, externalDirectory));
  const [shipBypass, setShipBypass] = useState<"inherit" | "bypass" | "require">(
    task?.shipBypassRules === true ? "bypass" : task?.shipBypassRules === false ? "require" : "inherit",
  );
  const canPipelines = useCapability("task-pipelines-v1");
  const workflows = useWorkflows();
  const taskPipeline = task?.pipelineId && task.stageId ? findPipeline(workflows, task.pipelineId) : null;
  const [saving, setSaving] = useState(false);
  const [notes, setNotes] = useState<TaskWorkingNote[]>([]);
  const [updateText, setUpdateText] = useState("");
  const [updateKind, setUpdateKind] = useState<"update" | "correction">("update");
  const [sendingUpdate, setSendingUpdate] = useState(false);

  type TaskFile = { key: string; name: string; path?: string; kind?: "file" | "directory"; status: "done" | "uploading" | "failed"; progress: number; paused?: boolean; error?: string };
  const [attachments, setAttachments] = useState<TaskFile[]>(() =>
    (task?.attachments ?? []).map((file, idx) => ({
      key: file.path + ":" + idx,
      name: file.name,
      path: file.path,
      kind: file.kind,
      status: "done",
      progress: 1,
    })),
  );
  const transfers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const active = transfers.current;
    return () => { for (const controller of active.values()) controller.abort(); };
  }, []);
  const draft = JSON.stringify([kind, title, body, assignee, orchestrator, reviewers, reviewRule, targetDate,
    projectId, parentId, priority, start, pipelineId, shipBypass, attachments.map(file => file.key)]);
  const [initialDraft, setInitialDraft] = useState(draft);
  const exit = useDraftExit(draft !== initialDraft || !!updateText);
  const closeAfterApproval = () => {
    if (draft === initialDraft && !updateText) exit.finish();
  };
  const fileCounter = useRef(0);

  useEffect(() => {
    let alive = true;
    if (!task?.id || !canTaskRoles) return;
    void api
      .taskNotes(task.id)
      .then((list) => {
        if (alive && Array.isArray(list)) setNotes(list);
      })
      .catch(() => {
        if (alive) setNotes([]);
      });
    return () => {
      alive = false;
    };
  }, [task?.id, task?.updatedAt, canTaskRoles]);

  const isEpic = kind === "epic";
  const readOnly = Boolean(member);
  const working = task?.status === "working" && !task?.stoppedAt;
  // Safe fields (title, details, priority, target date, attachments, reviewers) can be edited while running.
  const locked = readOnly;
  const structureLocked = working || readOnly;
  const uploading = attachments.some((file) => file.status === "uploading");
  const synced = useApp(state => state.synced);
  const ready = synced && !!title.trim() && !locked && !uploading && !saving;
  const children = useMemo(
    () => (task?.kind === "epic" ? allTasks.filter((t) => t.kind !== "epic" && t.status !== "archived" && t.parentId === task.id) : []),
    [allTasks, task],
  );
  const revState = useMemo(() => (task ? reviewProgress(task, currentParentEpic) : null), [task, currentParentEpic]);
  const taskProject = useMemo(() => (task?.projectId ? allProjects.find((p) => p.id === task.projectId) : undefined), [task?.projectId, allProjects]);
  const showShipMergeRules = useMemo(() => {
    if (isEpic) return false;
    if (shipBypass !== "inherit") return true;
    if (selectedProject && (selectedProject.folder || selectedProject.folders?.length || selectedProject.defaultPipelineId || selectedProject.shipBypassRules)) return true;
    const effPipe = pipelineId || pipelineIdOf({ id: task?.id ?? "new", status: task?.status ?? "later", parentId: parentId ?? undefined, projectId: projectId ?? undefined, pipelineId: task?.pipelineId }, { tasks: allTasks, projects: allProjects });
    return Boolean(effPipe || task?.branch || task?.prUrl || typeof task?.shipBypassRules === "boolean");
  }, [isEpic, shipBypass, selectedProject, pipelineId, task, parentId, projectId, allTasks, allProjects]);

  const pickFiles = async () => {
    if (!canUpload) {
      showToast("Your computer can't take file uploads yet. Update Botkins there.", "error");
      return;
    }
    const DocumentPicker = documentPickerModule();
    if (!DocumentPicker) {
      showToast("Update the phone app to attach files.", "error");
      return;
    }
    const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (result.canceled) return;
    const room = Math.max(0, MAX_FILES - attachments.length);
    if (result.assets.length > room) showToast(`Attach up to ${MAX_FILES} files.`, "info");
    for (const asset of result.assets.slice(0, room)) {
      const key = "upload:" + (++fileCounter.current);
      const controller = new AbortController();
      transfers.current.set(key, controller);
      setAttachments((prev) => [...prev, { key, name: asset.name, status: "uploading", progress: 0 }]);
      void upload(asset.uri, asset.name, {
        target: task?.id ?? parentId ?? projectId ?? undefined, signal: controller.signal,
        onProgress: progress => setAttachments(prev => prev.map(f => f.key === key ? { ...f, progress } : f)),
        onPaused: paused => setAttachments(prev => prev.map(f => f.key === key ? { ...f, paused } : f)),
      }).then(
        (uploaded) => {
          if (controller.signal.aborted) return;
          setAttachments((prev) =>
            prev.map((f) => (f.key === key ? { ...f, name: uploaded.name || f.name, path: uploaded.path, kind: "file", status: "done", progress: 1 } : f)),
          );
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : "Upload failed";
          setAttachments((prev) => prev.map((f) => (f.key === key ? { ...f, status: "failed", error: message } : f)));
        },
      ).finally(() => transfers.current.delete(key));
    }
  };

  const removeAttachment = (key: string) => {
    transfers.current.get(key)?.abort();
    setAttachments((prev) => prev.filter((f) => f.key !== key));
  };

  const sendUpdate = async () => {
    if (!task || !updateText.trim() || sendingUpdate) return;
    setSendingUpdate(true);
    const res = await attempt(api.interjectTask(task.id, updateText.trim(), { kind: updateKind }));
    setSendingUpdate(false);
    if (res) {
      setUpdateText("");
      showToast(
        res.deliveryNote
          ? res.deliveryNote
          : res.delivery === "steered"
            ? "Sent. The bot has it now."
            : res.delivery === "coalescing"
              ? "Sent. The bot gets it with your other recent updates."
              : "Sent. The bot reads it at its next turn.",
        "info",
      );
    }
  };

  const save = async () => {
    if (!ready) return;
    setSaving(true);
    const hasBotRev = reviewers.some((r) => r.kind !== "person");
    const hasPersonRev = reviewers.some((r) => r.kind === "person");
    const derivedReview: TaskReviewMode = !reviewers.length ? "auto" : hasBotRev && !hasPersonRev ? "bot" : "person";
    const readyAttachments = attachments
      .filter((f): f is TaskFile & { path: string } => f.status === "done" && !!f.path)
      .map((f) => ({ name: f.name, path: f.path, ...(f.kind ? { kind: f.kind } : {}) }));
    const nextShipBypass = shipBypass === "bypass" ? true : shipBypass === "require" ? false : null;
    const prevShipBypass = typeof task?.shipBypassRules === "boolean" ? task.shipBypassRules : null;
    const fields = {
      kind,
      title: title.trim(),
      body: body.trim(),
      assignee: isEpic ? null : assignee,
      botId: isEpic ? null : (assignee?.kind === "bot" ? assignee.id : null),
      orchestrator,
      orchestratorBotId: orchestrator?.kind === "bot" ? orchestrator.id : null,
      reviewers: isEpic ? [] : reviewers,
      reviewRule: isEpic ? null : reviewRule,
      targetDate: targetDate.trim() || null,
      projectId,
      parentId: isEpic ? null : parentId,
      priority,
      review: isEpic ? undefined : derivedReview,
      attachments: readyAttachments,
      ...(!isEpic && nextShipBypass !== prevShipBypass ? { shipBypassRules: nextShipBypass } : {}),
      ...(canPipelines && (isEpic || !task) && pipelineId !== (task?.pipelineId ?? null) ? { pipelineId } : {}),
    };
    const saved = await attempt(
      api.saveTask(task ? { id: task.id, ...fields } : { ...fields, status: isEpic ? "later" : start }),
      task ? "Saved" : isEpic ? "Epic added" : "Task added",
    );
    setSaving(false);
    if (saved) {
      setInitialDraft(draft);
      if (!updateText) exit.finish();
    }
  };

  const reviewing = task?.status === "review" && !isEpic;
  const statusActions = task && !readOnly && !task.gate && (
    <StatusActions
      task={task}
      canReviewApi={canTaskRoles}
      onApproved={closeAfterApproval}
      canEnableBypass={!readOnly && canOfferEnableBypassAndRetry(task, taskProject)}
      onBypassEnabled={() => setShipBypass("bypass")}
    />
  );

  return (
    <FacePage
      title={task ? `${taskShortKey(task)} · ${isEpic ? "Epic" : "Task"}` : isEpic ? "New epic" : "New task"}
      scroll={false}
      actions={locked ? undefined : <Button title={task ? "Save" : "Add"} disabled={!ready} loading={saving} onPress={() => void save()} />}
    >
      <FaceScroll>
      {task && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Badge
            label={
              task.kind === "epic"
                ? task.status === "done"
                  ? "Epic · Done"
                  : "Epic"
                : STATUS_LABEL[task.status]
            }
            tone={task.kind === "epic" ? (task.status === "done" ? "success" : "accent") : STATUS_TONE[task.status]}
          />
          {working && <ActivityIndicator size="small" color={colors.accent} />}
          <T variant="footnote" color="muted" style={{ flex: 1 }} numberOfLines={1}>
            {working ? "Working on it" : "Updated " + ago(task.updatedAt)}
          </T>
        </View>
      )}

      {task && taskPipeline && <TaskPipelinePanel task={task} pipeline={taskPipeline} bots={bots} people={people} readOnly={readOnly} onApproved={closeAfterApproval} />}

      {task?.status === "review" && revState && revState.reviewers.length > 0 && !task.gate && (
        <View style={{ padding: space.md, gap: space.xs, borderRadius: radius.md, backgroundColor: colors.sunken }}>
          <T variant="caption" weight="600" color="muted">
            {`Reviewers (${revState.rule === "any" ? "any one" : "all required"} · ${revState.approved.length}/${revState.reviewers.length} approved)`}
          </T>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {revState.reviewers.map((r) => {
              const dec = task.reviewDecisions?.[actorKey(r)];
              return (
                <Badge
                  key={actorKey(r)}
                  label={`${displayActor(r)} · ${dec ? (dec.decision === "approved" ? "Approved" : "Changes") : "Pending"}`}
                  tone={dec?.decision === "approved" ? "success" : dec?.decision === "changes_requested" ? "danger" : "neutral"}
                />
              );
            })}
          </View>
        </View>
      )}

      {!!task?.problem && (
        <View style={{ padding: space.lg, gap: space.sm, borderRadius: radius.lg, backgroundColor: colors.dangerSoft }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <CircleAlert size={15} color={colors.danger} strokeWidth={2.4} />
            <T variant="label" color="danger">
              Problem
            </T>
          </View>
          <Markdown text={task.problem} size="small" />
        </View>
      )}

      {reviewing && statusActions}

      {!!task?.result && (
        <View style={{ gap: space.sm }}>
          <A2uiSurface rich chatId="" surface={statusSurface({ id: `result-${task.id}`, title: "Result", caption: task.title })} />
          <Markdown text={task.result} size="small" />
        </View>
      )}

      {!reviewing && statusActions}

      {task && (mayInterject || !!task.updates?.length) && (
        <View style={{ gap: space.sm }}>
          <Label>{(mayInterject ? "Add an update" : "Updates") + (task.updates?.length ? " · " + task.updates.length : "")}</Label>
          {mayInterject &&
            (canInterject ? (
              <View style={{ gap: space.sm }}>
                <Segmented
                  options={[
                    { value: "update" as const, label: "Update" },
                    { value: "correction" as const, label: "Correction" },
                  ]}
                  value={updateKind}
                  onChange={setUpdateKind}
                />
                <Field
                  label="Update"
                  placeholder="Tell the bot what changed"
                  hint={working ? "Some bots read it now, others at their next turn." : "The bot reads it at its next turn."}
                  value={updateText}
                  onChangeText={setUpdateText}
                  maxLength={4000}
                  area
                />
                <Button
                  title={sendingUpdate ? "Sending…" : "Send"}
                  icon={Send}
                  disabled={sendingUpdate || !updateText.trim()}
                  onPress={() => void sendUpdate()}
                />
              </View>
            ) : (
              <T variant="footnote" color="muted">
                Update the app on your computer to send live task updates.
              </T>
            ))}
          {!!task.updates?.length && (
            <Group>
              {task.updates.slice(-8).reverse().map((u) => (
                <Row
                  key={u.id}
                  title={u.text}
                  subtitle={`${u.byName} · ${u.kind.replace("_", " ")} · ${ago(u.at)}${u.deliveryNote ? " · " + u.deliveryNote : ""}`}
                  trailing={
                    <Badge
                      label={!u.deliveryNote && u.delivery === "steered" ? "Read now" : "Next turn"}
                      tone={u.delivery === "steered" ? "success" : u.deliveryNote || u.delivery === "coalescing" ? "warning" : "neutral"}
                    />
                  }
                />
              ))}
            </Group>
          )}
        </View>
      )}

      <View style={{ gap: space.lg }} pointerEvents={locked ? "none" : "auto"}>
        <Field label="Title" placeholder={isEpic ? "What’s the goal?" : "What needs to be done?"}
          value={title} onChangeText={setTitle} editable={!locked} maxLength={160} autoFocus={!task}
          returnKeyType="next" submitBehavior="submit" onSubmitEditing={() => details.current?.focus()} />
        <Field label="Details" placeholder="Add instructions or links" inputRef={details} value={body} onChangeText={setBody} editable={!locked} area />
      </View>

      {!isEpic && (
        <View>
          <Label>{task ? "Assignee" : "Who will do it?"}</Label>
          <ActorChips
            external={external}
            externalDirectory={externalDirectory}
            bots={shownBots}
            people={people}
            value={assignee}
            onChange={setAssignee}
            none="Unassigned"
            disabled={structureLocked}
          />
          {assigneeUnavailable && (
            <T variant="footnote" color="danger" style={{ paddingHorizontal: space.xs, marginTop: space.xs }}>
              {structureLocked
                ? `${assigneeUnavailable.name} is ${assigneeUnavailable.revoked ? "revoked" : "unavailable"} for this task.`
                : assigneeUnavailable.revoked
                  ? `${assigneeUnavailable.name} is revoked and can no longer work on this task. Choose another assignee or unassign.`
                  : `${assigneeUnavailable.name} is unavailable for this task. Choose another assignee or unassign.`}
            </T>
          )}
        </View>
      )}

      {!task && !isEpic && (
        <View>
          <Label>Start</Label>
          <Segmented options={STARTS} value={start} onChange={setStart} />
          {assignee?.kind === "bot" && (
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
              {start === "ready" ? displayActor(assignee) + " will start when free." : "You can start this task from the list."}
            </T>
          )}
        </View>
      )}

      <View style={{ gap: space.sm, opacity: locked ? 0.5 : 1 }} pointerEvents={locked ? "none" : "auto"}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Label style={{ marginBottom: 0 }}>{"Attachments" + (attachments.length ? " · " + attachments.length : "")}</Label>
          {!locked && (
            <Button
              title="Attach files"
              icon={Paperclip}
              variant="secondary"
              size="sm"
              disabled={attachments.length >= MAX_FILES}
              onPress={() => void pickFiles()}
            />
          )}
        </View>
        {attachments.length > 0 && (
          <Group>
            {attachments.map((file) => (
              <Row
                key={file.key}
                leading={<IconTile icon={FileText} color={file.status === "failed" ? colors.danger : colors.ink2} size={32} />}
                title={file.name}
                subtitle={
                  file.status === "uploading"
                    ? file.paused ? "Waiting for a direct connection…" : `Uploading ${Math.round(file.progress * 100)}%…`
                    : file.status === "failed"
                      ? file.error || "Upload failed"
                      : undefined
                }
                trailing={
                  file.status === "uploading" && !file.paused ? (
                    <ActivityIndicator size="small" color={colors.accent} />
                  ) : !locked ? (
                    <Tap onPress={() => Alert.alert("Remove " + file.name + "?", "", [{ text: "Cancel", style: "cancel" }, { text: "Remove", style: "destructive", onPress: () => removeAttachment(file.key) }])} accessibilityLabel={"Remove " + file.name} hitSlop={10}>
                      <X size={16} color={colors.muted} />
                    </Tap>
                  ) : undefined
                }
              />
            ))}
          </Group>
        )}
      </View>

      {projects.length > 0 && (
        <View style={{ opacity: structureLocked ? 0.5 : 1 }} pointerEvents={structureLocked ? "none" : "auto"}>
          <Label>Project</Label>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            style={{ marginHorizontal: -space.xl }}
            contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
          >
            <Chip label="No project" selected={projectId === null} onPress={() => setProjectId(null)} />
            {projects.map((p) => (
              <Chip
                key={p.id} label={p.name} selected={projectId === p.id}
                onPress={() => {
                  setProjectId(p.id);
                  if (p.folder || p.folders?.length || p.defaultPipelineId || p.shipBypassRules) setMoreOptions(true);
                }}
              />
            ))}
          </ScrollView>
        </View>
      )}

      <View style={{ opacity: locked ? 0.5 : 1 }} pointerEvents={locked ? "none" : "auto"}>
        <Label>Priority</Label>
        <Segmented options={PRIORITIES} value={priority} onChange={setPriority} />
      </View>

      {!moreOptions && (task || !showShipMergeRules) ? (
        <Tap
          accessibilityLabel="More options"
          accessibilityHint="Choose who reviews the task, add it to an epic or change how it runs"
          style={{ flexDirection: "row", alignItems: "center", minHeight: 44, gap: space.sm }}
          onPress={() => setMoreOptions(true)}
        >
          <T variant="callout" weight="600">More options</T>
          <ChevronDown size={16} color={colors.muted} />
        </Tap>
      ) : (
        <>
          <View style={{ opacity: structureLocked ? 0.5 : 1 }} pointerEvents={structureLocked ? "none" : "auto"}>
            <Label>Type</Label>
            <Segmented
              options={KINDS}
              value={kind}
              onChange={(next) => {
                setKind(next);
                if (next === "epic") {
                  setParentId(null);
                  setAssignee(null);
                }
              }}
            />
          </View>

          <View>
            <Label>Orchestrator</Label>
            <ActorChips
              externalDirectory={externalDirectory}
              bots={shownBots}
              people={people}
              value={orchestrator}
              onChange={setOrchestrator}
              none="None"
              disabled={locked}
            />
          </View>

          {!isEpic && (
            <View style={{ gap: space.sm }}>
              <Label>Reviewers</Label>
              <ReviewerChips
                external={external}
                externalDirectory={externalDirectory}
                bots={shownBots}
                people={people}
                values={reviewers}
                onChange={setReviewers}
                disabled={locked}
              />
              {unavailableReviewers.length > 0 && (
                <T variant="footnote" color="danger" style={{ paddingHorizontal: space.xs }}>
                  {locked
                    ? `${unavailableReviewers.map((u) => u.label).join(", ")} can no longer review this task.`
                    : "Tap a revoked or unavailable external reviewer to remove it."}
                </T>
              )}
              {reviewers.length > 1 && (
                <View style={{ opacity: locked ? 0.5 : 1 }} pointerEvents={locked ? "none" : "auto"}>
                  <Segmented options={REVIEW_RULES} value={reviewRule} onChange={setReviewRule} />
                </View>
              )}
            </View>
          )}

          {isEpic && (
            <View pointerEvents={locked ? "none" : "auto"}>
              <Field label="Target date (YYYY-MM-DD)" placeholder="2026-12-31" value={targetDate} onChangeText={setTargetDate} editable={!locked} maxLength={10} />
            </View>
          )}

          {!isEpic && selectableEpics.length > 0 && (
            <View style={{ opacity: structureLocked ? 0.5 : 1 }} pointerEvents={structureLocked ? "none" : "auto"}>
              <Label>Epic</Label>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ marginHorizontal: -space.xl }}
                contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
              >
                <Chip label="Standalone" selected={parentId === null} onPress={() => setParentId(null)} />
                {selectableEpics.map((ep) => (
                  <Chip
                    key={ep.id}
                    label={ep.title + (ep.status === "done" ? " (Done)" : "")}
                    icon={Layers}
                    selected={parentId === ep.id}
                    onPress={() => {
                      setParentId(ep.id);
                      if (!projectId && ep.projectId) setProjectId(ep.projectId);
                      if (!orchestrator) {
                        const epOrch = effectiveOrchestrator(ep);
                        if (epOrch) setOrchestrator(epOrch);
                      }
                    }}
                  />
                ))}
              </ScrollView>
            </View>
          )}

          {canPipelines && (isEpic || !task || !task.stageId) && (
            <View style={{ opacity: structureLocked ? 0.5 : 1 }} pointerEvents={structureLocked ? "none" : "auto"}>
              <Label>{isEpic ? "Pipeline for its tasks" : "Pipeline"}</Label>
              <PipelineChips
                projectId={projectId}
                value={pipelineId}
                disabled={structureLocked}
                none={
                  isEpic
                    ? "None"
                    : (() => {
                        const inherited = findPipeline(workflows, pipelineIdOf({ id: "new", status: "later", parentId: parentId ?? undefined, projectId: projectId ?? undefined }, { tasks: allTasks, projects: allProjects }));
                        return inherited ? "From " + (parentId ? "epic" : "project") + ": " + inherited.name : "None";
                      })()
                }
                onChange={(id) => {
                  setPipelineId(id);
                  // A task already on the board enters or leaves its pipeline at once.
                  if (task && !isEpic) void attempt(api.setTaskPipeline(task.id, id), id ? "Moved into the pipeline" : "Left the pipeline");
                }}
              />
            </View>
          )}

          {showShipMergeRules && !readOnly && (
            <View style={{ gap: space.xs }}>
              <Label>Ship merge rules</Label>
              <Segmented
                options={[
                  { value: "inherit" as const, label: `Inherit (${selectedProject?.shipBypassRules ? "On" : "Off"})` },
                  { value: "bypass" as const, label: "Bypass rules" },
                  { value: "require" as const, label: "Require rules" },
                ]}
                value={shipBypass}
                onChange={setShipBypass}
              />
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                {shipBypass === "bypass" || (shipBypass === "inherit" && selectedProject?.shipBypassRules)
                  ? "Ship can merge past branch rules once required checks pass."
                  : "Ship follows the branch rules."}
              </T>
            </View>
          )}
        </>
      )}

      {notes.length > 0 && (
        <View style={{ gap: space.xs }}>
          <Label>{`Working notes · ${notes.length}`}</Label>
          <Group>
            {notes.map((n) => (
              <Row
                key={n.id}
                leading={<IconTile icon={StickyNote} color={colors.accent} size={32} />}
                title={n.text}
                subtitle={`${n.kind} · ${n.by}`}
              />
            ))}
          </Group>
        </View>
      )}

      {task?.kind === "epic" && (
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Label style={{ marginBottom: 0 }}>{"Tasks · " + children.length}</Label>
            {!readOnly && (
              <Button
                title="Add task"
                icon={Plus}
                variant="secondary"
                size="sm"
                onPress={() =>
                  router.push({
                    pathname: "/task/[id]",
                    params: { id: "new", kind: "task", parentId: task.id, ...(task.projectId ? { projectId: task.projectId } : {}) },
                  })
                }
              />
            )}
          </View>
          {children.length > 0 ? (
            <Group>
              {children.map((child) => (
                <Row
                  key={child.id}
                  leading={<IconTile icon={CheckSquare} color={colors.accent} size={32} />}
                  title={child.title}
                  subtitle={`${displayActor(effectiveAssignee(child))} · ${STATUS_LABEL[child.status]}`}
                  chevron
                  onPress={() => router.push({ pathname: "/task/[id]", params: { id: child.id, parentId: task.id } })}
                />
              ))}
            </Group>
          ) : (
            <T variant="footnote" color="muted">
              No tasks in this epic yet.
            </T>
          )}
        </View>
      )}

      {!!task?.history?.length && (
        <View style={{ gap: space.xs }}>
          <Label>History</Label>
          <View style={{ gap: space.sm }}>
            {task.history.slice().reverse().map((h, idx) => {
              const outcome = h.from === "review" && h.to === "done" ? "Approved"
                : h.from === "review" && (h.to === "ready" || h.to === "later") ? "Sent back"
                : h.to === "review" ? "Ready for review" : STATUS_LABEL[h.to] ?? h.to;
              return <A2uiSurface rich key={h.at + "-" + idx} chatId="" surface={statusSurface({ id: `history-${task.id}-${h.at}-${idx}`, title: outcome,
                caption: [h.byName ?? h.by, ago(h.at), `${h.from} → ${h.to}`].join(" · "), summary: h.note })} />;
            })}
          </View>
        </View>
      )}

      {task?.status === "working" && !!task.chatId && <StopExternalTask chatId={task.chatId} />}
      {task && <TaskRows task={task} readOnly={readOnly} exit={exit} />}
      </FaceScroll>
    </FacePage>
  );
}

/** What the person can do next, for the task's state. */
function StatusActions({
  task,
  canReviewApi,
  onApproved,
  canEnableBypass,
  onBypassEnabled,
}: {
  task: BotTask;
  canReviewApi: boolean;
  onApproved: () => void;
  canEnableBypass?: boolean;
  onBypassEnabled?: () => void;
}) {
  const [askingNote, setAskingNote] = useState(false);
  const [note, setNote] = useState("");
  const [retryingBypass, setRetryingBypass] = useState(false);
  const move = (status: "done" | "ready" | "later", done: string, options?: { note?: string }) =>
    void attempt(api.moveTask(task.id, status, options), done);
  const enableBypassAndRetry = async () => {
    if (retryingBypass) return;
    setRetryingBypass(true);
    const saved = await attempt(
      api.saveTask({
        id: task.id,
        title: task.title,
        body: task.body ?? "",
        priority: task.priority,
        botId: task.botId,
        ...(task.assignee !== undefined && { assignee: task.assignee }),
        shipBypassRules: true,
      }),
    );
    if (saved) {
      onBypassEnabled?.();
      await attempt(api.moveTask(task.id, "ready"), "Bypass enabled & sent back");
    }
    setRetryingBypass(false);
  };
  const [reviewing, setReviewing] = useState(false);
  const submitReview = async (decision: "approved" | "changes_requested", done: string, feedback = "") => {
    if (reviewing) return;
    setReviewing(true);
    const request = canReviewApi
      ? api.reviewTask(task.id, decision, feedback)
      : api.moveTask(task.id, decision === "approved" ? "done" : "ready", feedback ? { note: feedback } : undefined);
    // Older hosts return void on a successful move, and attempt returns undefined on failure.
    const ok = await attempt(request.then(() => true), done);
    setReviewing(false);
    if (!ok) return;
    setAskingNote(false);
    setNote("");
    if (decision === "approved") onApproved();
  };

  if (task.kind === "epic") {
    if (task.status === "done") return <Button title="Reopen epic" variant="secondary" wide onPress={() => move("later", "Epic reopened")} />;
    if (task.status !== "archived") return <Button title="Mark epic done" wide onPress={() => move("done", "Epic completed")} />;
    return null;
  }
  if (task.status === "review") {
    const result = task.result && <A2uiSurface rich panel="markdown" chatId="" surface={panelText(task.result, "body")} />;
    return (
      <ReviewSheet title={task.title} preview={result}
        choices={["Approve", "Request changes"]} actions={askingNote ? <>
        <Button title="Send back" disabled={reviewing || !note.trim()} onPress={() => void submitReview("changes_requested", "Sent back", note.trim())} />
        <Button title="Move to Later" variant="secondary" disabled={reviewing} onPress={() => move("later", "Moved to Later", note.trim() ? { note: note.trim() } : undefined)} />
        <Button title="Cancel" variant="ghost" disabled={reviewing} onPress={() => setAskingNote(false)} />
      </> : <>
        <Button title="Approve" icon={Check} disabled={reviewing} onPress={() => void submitReview("approved", "Approved")} />
        <Button title="Request changes" variant="secondary" disabled={reviewing} wrapLabel onPress={() => setAskingNote(true)} />
      </>}>
        {result}
        {askingNote && <Field label="Changes requested" placeholder="Tell the assignee what to change" value={note} onChangeText={setNote} area />}
      </ReviewSheet>
    );
  }
  if (task.status === "done") return <Button title="Reopen" variant="secondary" wide onPress={() => move("ready", "Reopened")} />;
  if (task.status === "blocked") {
    if (canEnableBypass) {
      return (
        <View style={{ gap: space.sm }}>
          <Button title="Bypass rules and retry" wide loading={retryingBypass} disabled={retryingBypass} onPress={() => void enableBypassAndRetry()} />
          <Button title="Retry" variant="secondary" wide disabled={retryingBypass} onPress={() => move("ready", "Sent back")} />
        </View>
      );
    }
    return <Button title="Retry" wide onPress={() => move("ready", "Sent back")} />;
  }
  const assignee = effectiveAssignee(task);
  if ((task.status === "later" || task.status === "ready") && assignee?.kind === "bot")
    return <Button title="Start now" wide onPress={() => void attempt(api.startTask(task.id), "Started")} />;
  if ((task.status === "later" || task.status === "ready") && assignee?.kind === "person")
    return <Button title="Mark done" icon={Check} wide onPress={() => move("done", "Marked done")} />;
  return null;
}

function TaskRows({ task, readOnly, exit }: { task: BotTask; readOnly: boolean; exit: ReturnType<typeof useDraftExit> }) {
  const { colors } = useTheme();
  const remove = () =>
    Alert.alert("Delete this task?", task.title, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          exit.finish();
          void attempt(api.deleteTask(task.id), "Task deleted");
        },
      },
    ]);
  const archive = () =>
    Alert.alert("Archive this task?", task.title, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Archive",
        onPress: () => {
          exit.finish();
          void attempt(api.moveTask(task.id, "archived"), "Archived");
        },
      },
    ]);
  const chatId = task.chatId;
  const orchChatId = task.orchestrationChatId;
  const reviewChatId = task.reviewChatId && task.reviewChatId !== orchChatId ? task.reviewChatId : undefined;
  const openTargetChat = (targetId: string) => {
    exit.leave(() => openChatRoute(targetId));
  };
  return (
    <Group>
      {!!chatId && <Row leading={<IconTile icon={MessageCircle} color={colors.info} />} title="Open chat" chevron onPress={() => openTargetChat(chatId)} />}
      {!!orchChatId && <Row leading={<IconTile icon={MessageCircle} color={colors.accent} />} title="Open orchestration chat" chevron onPress={() => openTargetChat(orchChatId)} />}
      {!!reviewChatId && <Row leading={<IconTile icon={MessageCircle} color={colors.accent} />} title="Open review chat" chevron onPress={() => openTargetChat(reviewChatId)} />}
      {!readOnly && task.status !== "working" && task.status !== "archived" && <Row leading={<IconTile icon={Archive} color={colors.ink2} />} title="Archive" onPress={archive} />}
      {!readOnly && <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title={task.kind === "epic" ? "Delete epic" : "Delete task"} tone="danger" onPress={remove} />}
    </Group>
  );
}
