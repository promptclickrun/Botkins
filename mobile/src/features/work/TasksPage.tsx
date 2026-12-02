// Every task (the route `/work/tasks`, from "See all" on Work), as a pipeline: the computer's board, left to right.
// Needs you comes first, each as a card that shows what the bot said (its result for a review, what it needs
// when blocked) with the answer right under it. Then a strip of the stages (Later › Ready › Working › Review ›
// Done), each with its count; the chosen stage's tasks are under it. The stages and their order are `overview.ts`.
import { router } from "expo-router";
import { Check, ChevronRight, CircleDashed, Layers, MessageCircle, Plus, RotateCcw, SlidersHorizontal } from "lucide-react-native";
import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import type { Bot, BotTask } from "@/link/types";
import { useBots, useMember, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, Button, Chip, EmptyState, Group, IconButton, IconTile, Label, Loading, Mascot, Page, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { firstStage, partitionEpics, pipeline, STAGES, type TaskStage } from "./overview";
import { openTask, TaskRow } from "./Work";

// The stage the person last chose, kept while the app runs; null opens where something moves.
let lastStage: TaskStage | null = null;
const STAGE_PAGE_SIZE = 40;

const openNew = (params?: { kind?: "task" | "epic"; projectId?: string; parentId?: string }) =>
  router.push({ pathname: "/task/[id]", params: { id: "new", ...(params ?? {}) } });

/** A task that waits on the person (or is under review by its creator bot): who and why, what the bot said, and actions. */
function NeedCard({ task, bot, reviewer }: { task: BotTask; bot?: Bot; reviewer?: Bot }) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const review = task.status === "review";
  const creatorReview = review && Boolean(task.reviewerBotId);
  const said = review ? task.result : task.problem;
  const move = async (to: "done" | "ready", done: string) => {
    if (busy) return;
    setBusy(to);
    await attempt(api.moveTask(task.id, to), done);
    setBusy(null);
  };
  return (
    <View style={{ padding: space.lg, gap: space.md }}>
      <Tap
        onPress={() => openTask(task.id)}
        feel="select"
        sink={0.99}
        hitSlop={0}
        accessibilityLabel={task.title + ", " + (creatorReview ? "reviewing by " + (reviewer?.name ?? "creator") : review ? "ready for review" : "blocked")}
        style={{ flexDirection: "row", alignItems: "center", gap: space.md }}
      >
        {bot ? <BotAvatar bot={bot} size={40} state="waiting" /> : <IconTile icon={CircleDashed} color={colors.warning} size={40} />}
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="callout" weight="600" numberOfLines={1}>
            {task.title}
          </T>
          <T variant="footnote" weight={review ? "400" : "600"} color={creatorReview ? "accent" : review ? "muted" : "warning"} numberOfLines={1}>
            {(bot?.name ?? "No bot") + (creatorReview ? " · Reviewing: " + (reviewer?.name ?? "Creator") : review ? " · ready for review" : " · blocked")}
          </T>
        </View>
      </Tap>
      {!!said && (
        <View style={{ borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2, backgroundColor: review ? colors.sunken : colors.warningSoft }}>
          <T variant="subhead" color="ink2" numberOfLines={4}>
            {said}
          </T>
        </View>
      )}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
        {review ? (
          <>
            <Button title="Request changes" variant="secondary" size="sm" disabled={!!busy} onPress={() => openTask(task.id)} />
            <Button title="Approve" size="sm" loading={busy === "done"} disabled={!!busy} onPress={() => void move("done", "Approved")} />
          </>
        ) : (
          <>
            {!!task.chatId && <Button title="Open chat" variant="secondary" size="sm" disabled={!!busy} onPress={() => openChat(task.chatId!)} />}
            <Button title="Retry" size="sm" loading={busy === "ready"} disabled={!!busy} onPress={() => void move("ready", "Sent back")} />
          </>
        )}
      </View>
    </View>
  );
}

export default function TasksPage() {
  const { colors } = useTheme();
  const synced = useApp((state) => state.synced);
  const allBots = useBots();
  const allTasks = usePart("tasks");
  const allProjects = usePart("projects");
  const member = !!useMember();
  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const projects = useMemo(
    () => [...(allProjects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [allProjects],
  );
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const activeAll = useMemo(() => (allTasks ?? []).filter((task) => task.status !== "archived"), [allTasks]);
  const epics = useMemo(() => activeAll.filter((task) => task.kind === "epic"), [activeAll]);
  const epicMap = useMemo(() => new Map(epics.map((e) => [e.id, e])), [epics]);

  const [projectFilter, setProjectFilter] = useState<string>("");
  const [epicFilter, setEpicFilter] = useState<string>("");
  const [showDoneEpics, setShowDoneEpics] = useState(false);

  const matchesProject = (task: BotTask) => {
    if (!projectFilter) return true;
    if (projectFilter === "__none") return !task.projectId;
    return task.projectId === projectFilter;
  };

  const visibleEpics = useMemo(() => epics.filter(matchesProject), [epics, projectFilter]);
  const { open: openEpics, done: doneEpics, shown: shownEpics } = useMemo(
    () => partitionEpics(visibleEpics, showDoneEpics),
    [visibleEpics, showDoneEpics],
  );
  useEffect(() => {
    if (epicFilter && !shownEpics.some((e) => e.id === epicFilter)) setEpicFilter("");
  }, [epicFilter, shownEpics]);
  const activeEpic = epicFilter ? epicMap.get(epicFilter) : undefined;
  const filteredTasks = useMemo(
    () => activeAll.filter((task) => task.kind !== "epic" && matchesProject(task) && (!epicFilter || task.parentId === epicFilter)),
    [activeAll, projectFilter, epicFilter],
  );

  const { needs, stages } = useMemo(() => pipeline(filteredTasks), [filteredTasks]);
  const [chosen, choose] = useState<TaskStage | null>(lastStage);
  const stage = chosen ?? firstStage(stages);
  const deferredStage = useDeferredValue(stage);
  const [stageLimit, setStageLimit] = useState(STAGE_PAGE_SIZE);
  const prevStage = useRef(deferredStage);
  if (prevStage.current !== deferredStage) {
    prevStage.current = deferredStage;
    if (stageLimit !== STAGE_PAGE_SIZE) setStageLimit(STAGE_PAGE_SIZE);
  }
  const pick = (next: TaskStage) => {
    lastStage = next;
    choose(next);
  };
  const botOf = (task: BotTask) => (task.botId ? bots.get(task.botId) : undefined);
  const add = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
      <IconButton
        icon={Layers}
        label="New epic"
        variant="soft"
        size={44}
        onPress={() => openNew({ kind: "epic", ...(projectFilter && projectFilter !== "__none" ? { projectId: projectFilter } : {}) })}
      />
      <IconButton
        icon={Plus}
        label="New task"
        variant="accent"
        size={44}
        onPress={() =>
          openNew({
            kind: "task",
            ...(projectFilter && projectFilter !== "__none" ? { projectId: projectFilter } : {}),
            ...(epicFilter ? { parentId: epicFilter } : {}),
          })
        }
      />
    </View>
  );
  if (member)
    return (
      <Page title="Tasks">
        <EmptyState title="Tasks are your computer owner’s" />
      </Page>
    );
  const allShown = stages[deferredStage];
  const shown = allShown.length > stageLimit ? allShown.slice(0, stageLimit) : allShown;
  const remaining = allShown.length - shown.length;
  return (
    <Page title="Tasks" actions={add}>
      {!synced ? (
        <Loading />
      ) : activeAll.length === 0 ? (
        <EmptyState art={<Mascot size={104} state="working" />} title="No tasks yet" action="New task" onAction={() => openNew({ kind: "task" })} />
      ) : (
        <>
          {projects.length > 0 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ marginHorizontal: -space.xl }}
              contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
            >
              <Chip label="All projects" selected={!projectFilter} onPress={() => setProjectFilter("")} />
              {projects.map((p) => (
                <Chip
                  key={p.id}
                  label={p.name}
                  selected={projectFilter === p.id}
                  onPress={() => setProjectFilter((cur) => (cur === p.id ? "" : p.id))}
                />
              ))}
              {activeAll.some((t) => !t.projectId) && (
                <Chip
                  label="No project"
                  selected={projectFilter === "__none"}
                  onPress={() => setProjectFilter((cur) => (cur === "__none" ? "" : "__none"))}
                />
              )}
            </ScrollView>
          )}

          {visibleEpics.length > 0 && (
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, flexWrap: "wrap" }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Label style={{ marginBottom: 0 }}>{"Epics · " + openEpics.length}</Label>
                  {doneEpics.length > 0 && (
                    <Chip
                      label={showDoneEpics ? "Hide completed" : "Completed (" + doneEpics.length + ")"}
                      icon={Check}
                      selected={showDoneEpics}
                      onPress={() => setShowDoneEpics((v) => !v)}
                    />
                  )}
                </View>
                {activeEpic && (
                  <Tap onPress={() => setEpicFilter("")} feel="select">
                    <T variant="footnote" weight="600" color="accentText">
                      Clear epic filter
                    </T>
                  </Tap>
                )}
              </View>
              {shownEpics.length > 0 && (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={{ marginHorizontal: -space.xl }}
                  contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
                >
                  {shownEpics.map((epic) => {
                    const kids = activeAll.filter((t) => t.kind !== "epic" && t.parentId === epic.id);
                    const done = kids.filter((k) => k.status === "done").length;
                    const pct = kids.length ? Math.round((done / kids.length) * 100) : 0;
                    const orch = epic.orchestratorBotId ? bots.get(epic.orchestratorBotId) : undefined;
                    const proj = epic.projectId ? projectMap.get(epic.projectId) : undefined;
                    const selected = epicFilter === epic.id;
                    const isDone = epic.status === "done";
                    const allKidsDone = kids.length > 0 && done === kids.length;
                    return (
                      <View
                        key={epic.id}
                        style={{
                          width: 240,
                          padding: space.md,
                          gap: space.sm,
                          borderRadius: radius.lg,
                          backgroundColor: selected ? tint(colors.accent, 0.14) : isDone ? tint(colors.success, 0.06) : colors.surface,
                          borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                          borderColor: selected ? colors.accent : colors.line,
                        }}
                      >
                        <Tap
                          onPress={() => setEpicFilter((cur) => (cur === epic.id ? "" : epic.id))}
                          feel="select"
                          accessibilityLabel={epic.title + ", " + (isDone ? "done, " : "") + done + " of " + kids.length + " done"}
                          style={{ gap: 6 }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {isDone ? (
                              <Check size={13} color={colors.success} strokeWidth={2.4} />
                            ) : (
                              <Layers size={13} color={colors.accentText} strokeWidth={2.2} />
                            )}
                            <T variant="caption" weight="600" color={isDone ? "success" : "accentText"} numberOfLines={1} style={{ flex: 1 }}>
                              {isDone ? (proj ? "Done · " + proj.name : "Done") : proj ? proj.name : "Epic"}
                            </T>
                          </View>
                          <T variant="callout" weight="600" color={isDone ? "ink2" : "ink"} numberOfLines={2}>
                            {epic.title}
                          </T>
                          <View style={{ height: 5, borderRadius: 999, backgroundColor: colors.sunken, overflow: "hidden" }}>
                            <View
                              style={{
                                width: `${isDone && !kids.length ? 100 : pct}%`,
                                height: 5,
                                borderRadius: 999,
                                backgroundColor: isDone || allKidsDone ? colors.success : colors.accent,
                              }}
                            />
                          </View>
                          <T variant="caption" color="muted">
                            {done}/{kids.length} done{orch ? " · Orch: " + orch.name : ""}
                          </T>
                        </Tap>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.xs }}>
                          {isDone ? (
                            <IconButton
                              icon={RotateCcw}
                              label={"Reopen " + epic.title}
                              size={32}
                              variant="soft"
                              onPress={() => void attempt(api.moveTask(epic.id, "later"), "Epic reopened")}
                            />
                          ) : allKidsDone ? (
                            <Button
                              title="Mark done"
                              icon={Check}
                              size="sm"
                              variant="secondary"
                              onPress={() => void attempt(api.moveTask(epic.id, "done"), "Epic completed")}
                            />
                          ) : (
                            <IconButton
                              icon={Check}
                              label={"Mark " + epic.title + " done"}
                              size={32}
                              variant="soft"
                              onPress={() => void attempt(api.moveTask(epic.id, "done"), "Epic completed")}
                            />
                          )}
                          {!!epic.orchestrationChatId && (
                            <IconButton icon={MessageCircle} label="Open orchestration chat" size={32} variant="soft" onPress={() => openChat(epic.orchestrationChatId!)} />
                          )}
                          <IconButton icon={SlidersHorizontal} label={"Edit " + epic.title} size={32} variant="soft" onPress={() => openTask(epic.id)} />
                        </View>
                      </View>
                    );
                  })}
                </ScrollView>
              )}
            </View>
          )}

          {needs.length > 0 && (
            <View>
              <Label>{"Needs you · " + needs.length}</Label>
              <Group inset={0}>
                {needs.map((task) => (
                  <NeedCard key={task.id} task={task} bot={botOf(task)} />
                ))}
              </Group>
            </View>
          )}
          <StageStrip stages={stages} stage={stage} onPick={pick} />
          {allShown.length === 0 ? (
            <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
              {STAGES.find((item) => item.id === deferredStage)!.empty}
            </T>
          ) : deferredStage === "reviewing" ? (
            <Group inset={0}>
              {shown.map((task) => (
                <NeedCard key={task.id} task={task} bot={botOf(task)} reviewer={task.reviewerBotId ? bots.get(task.reviewerBotId) : undefined} />
              ))}
            </Group>
          ) : (
            <Group inset={space.lg + 40 + space.md}>
              {shown.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  bot={botOf(task)}
                  reviewer={task.reviewerBotId ? bots.get(task.reviewerBotId) : undefined}
                  orchestrator={task.orchestratorBotId ? bots.get(task.orchestratorBotId) : undefined}
                  projectName={task.projectId ? projectMap.get(task.projectId)?.name : undefined}
                  epicTitle={!epicFilter && task.parentId ? epicMap.get(task.parentId)?.title : undefined}
                />
              ))}
            </Group>
          )}
          {remaining > 0 && (
            <Button
              title={`Show more (${remaining} left)`}
              variant="secondary"
              onPress={() => setStageLimit((n) => n + STAGE_PAGE_SIZE)}
            />
          )}
        </>
      )}
    </Page>
  );
}

/** The pipeline as a row of stages, each its count over its name; the chosen one is filled. A task moves left to right. */
function StageStrip({ stages, stage, onPick }: { stages: Record<TaskStage, unknown[]>; stage: TaskStage; onPick: (stage: TaskStage) => void }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const idleBg = hasBackdrop ? tint(colors.surface, dark ? 0.56 : 0.78) : colors.surface;
  const idleBorder = hasBackdrop ? tint(colors.line, 0.75) : colors.line;
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
      {STAGES.map((item, index) => {
        const on = item.id === stage;
        const count = stages[item.id].length;
        return (
          <Fragment key={item.id}>
            {index > 0 && <ChevronRight size={12} color={colors.faint} strokeWidth={2.4} />}
            <Tap onPress={() => onPick(item.id)} feel="select" sink={0.95} accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={item.label + ", " + count} style={{ flex: 1, minWidth: 0 }}>
              <View
                style={{
                  height: 62,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 1,
                  borderRadius: radius.lg,
                  backgroundColor: on ? colors.accent : idleBg,
                  borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                  borderColor: on ? "transparent" : idleBorder,
                }}
              >
                <T variant="title3" weight="700" color={on ? "onAccent" : count ? "ink" : "faint"}>
                  {String(count)}
                </T>
                <T variant="caption" weight={on ? "700" : "600"} color={on ? "onAccent" : "muted"} numberOfLines={1}>
                  {item.label}
                </T>
              </View>
            </Tap>
          </Fragment>
        );
      })}
    </View>
  );
}
