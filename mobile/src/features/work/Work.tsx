// What every list of tasks shares: a row, the face of a bot at work, and which tasks a person may open.
// The lists are on the bot's page and the channel's (TasksPage.tsx). `/work`, the page they had before Face, opens them.
import { type Href, router } from "expo-router";
import { CircleDashed } from "lucide-react-native";
import { type ComponentProps, type ComponentRef, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import type { AccessFor } from "@/features/home/briefActivity";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { FaceScroll } from "@/features/bots/FaceScroll";
import type { Bot, BotTask } from "@/link/types";
import { useCan, usePart, useWorkflows } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { memberCanAccessTask } from "../../../link-host/task-roles.mjs";
import { BotAvatar, Button, IconTile, radius, useTheme } from "@/ui";
import { SplitRow, taskSubtitle } from "./bits";
import { findPipeline, stageChip } from "./pipelines";
import { effectiveAssignee } from "./taskViews";

export const openTask = (id: string) => router.push({ pathname: "/task/[id]", params: { id } });
/** A task shared with a member for review opens where its review is (TeamWork.tsx). */
export const openAnyTask = (task: Pick<BotTask, "id" | "projectId" | "sharedReview">) =>
  task.sharedReview ? router.push({ pathname: "/work/tasks", params: { projectId: task.projectId, taskId: task.id } } as Href) : openTask(task.id);

// These pages use a ScrollView. Only working avatars need visibility checks.
const TaskViewport = createContext<Set<() => void> | null>(null);

export function TaskScroll(props: Omit<ComponentProps<typeof FaceScroll>, "onViewportChange">) {
  const [checks] = useState(() => new Set<() => void>());
  const check = useCallback(() => checks.forEach((measure) => measure()), [checks]);
  return <TaskViewport.Provider value={checks}><FaceScroll {...props} onViewportChange={check} /></TaskViewport.Provider>;
}

export function WorkingFace({ bot }: { bot: Bot }) {
  const checks = useContext(TaskViewport);
  const ref = useRef<ComponentRef<typeof View>>(null);
  const { height } = useWindowDimensions();
  const [still, setStill] = useState(false);
  const measure = useCallback(() => {
    ref.current?.measureInWindow((_x, y, _width, h) => {
      if (h > 0) setStill(y + h <= 0 || y >= height);
    });
  }, [height]);
  useEffect(() => {
    checks?.add(measure);
    measure();
    return () => { checks?.delete(measure); };
  }, [checks, measure]);
  return (
    <View ref={ref} collapsable={false} onLayout={measure}>
      <BotAvatar bot={bot} size={40} state="working" still={still} />
    </View>
  );
}

export function TaskRow({
  task,
  bot,
  reviewer,
  projectName,
  epicTitle,
  orchestrator,
  detail,
}: {
  task: BotTask;
  bot?: Bot;
  reviewer?: Bot;
  projectName?: string;
  epicTitle?: string;
  orchestrator?: Bot;
  detail?: string;
}) {
  const { colors } = useTheme();
  const workflows = useWorkflows();
  const editable = useApp((state) => {
    if (!state.synced || state.link !== "online") return false;
    if (!state.unified) return state.parts.meta?.you?.kind !== "member";
    const id = hostOfId(task.id, state.pairing?.serverId ?? null);
    const host = state.unifiedHosts.find((entry) => entry.id === id);
    return host?.state === "online" && !host.member && !host.memberId;
  });
  const chip = task.pipelineId ? stageChip(task, findPipeline(workflows, task.pipelineId)) : null;
  const subtitle = detail
    ? [chip?.label, detail].filter(Boolean).join(" · ")
    : taskSubtitle(task, bot, reviewer, { projectName, epicTitle, orchestrator, ...(chip && { stage: chip.label }) });

  const [busy, setBusy] = useState(false);
  const assignee = effectiveAssignee(task);
  const waiting = task.status === "later" || task.status === "ready";
  const label = task.status === "review" ? "Review"
    : task.status === "done" ? "Reopen"
    : waiting && assignee?.kind === "bot" ? "Start"
    : waiting && !assignee ? "Assign"
    : task.status === "blocked" ? "Open"
    : undefined;
  const act = async () => {
    if (busy || !editable) return;
    if (label !== "Start" && label !== "Reopen") return openTask(task.id);
    setBusy(true);
    try {
      if (label === "Start") await attempt(api.startTask(task.id), "Started");
      else await attempt(api.moveTask(task.id, "ready"), "Reopened");
    } finally {
      setBusy(false);
    }
  };
  const action = editable && label ? (
    <Button
      title={label} variant="ghost" size="sm" loading={busy}
      style={{ borderColor: colors.lineStrong, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.pill }}
      onPress={() => void act()} accessibilityLabel={label + " " + task.title}
    />
  ) : undefined;
  return (
    <SplitRow
      leading={bot ? (
        task.status === "working" && !detail
          ? <WorkingFace bot={bot} />
          : <BotAvatar bot={bot} size={40} state={task.status === "working" ? "working" : "idle"} still />
      ) : <IconTile icon={CircleDashed} color={colors.faint} size={40} />}
      title={task.title}
      titleLines={2}
      subtitle={subtitle}
      muted={task.status === "done"}
      onPress={() => openTask(task.id)}
      label={task.title + ", " + subtitle}
      accessory={action}
    />
  );
}

/** The tasks this person may open. Undefined until the computer has sent them. */
const ownTasks = (tasks: BotTask[] | undefined, access: AccessFor) => tasks?.filter((task) => {
  const viewer = access(task.id);
  return task.status !== "archived" && viewer && (task.sharedReview !== undefined || memberCanAccessTask(task, viewer.personId));
});
export function useOwnTasks() {
  const tasks = usePart("tasks");
  const access = useWorkAccess();
  return useMemo(() => ownTasks(tasks, access), [tasks, access]);
}
