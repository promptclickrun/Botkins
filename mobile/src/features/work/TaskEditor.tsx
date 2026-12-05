import { router, useLocalSearchParams } from "expo-router";
import { Archive, CheckSquare, CircleAlert, FileText, Layers, MessageCircle, Paperclip, Plus, Trash2, X } from "lucide-react-native";
import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from "react-native";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import { documentPickerModule } from "@/features/chat/native";
import { MAX_BYTES, MAX_FILES, sizeOf, upload } from "@/features/chat/uploads";
import type { BotTask, TaskKind, TaskPriority, TaskReviewMode } from "@/link/types";
import { useBots, useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { ago } from "@/state/time";
import { Badge, Button, Chip, EmptyState, Field, Group, IconTile, Label, Loading, Markdown, radius, Row, Segmented, Sheet, space, T, Tap, useTheme } from "@/ui";
import { BotChips, STATUS_LABEL, STATUS_TONE } from "./bits";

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
const REVIEWS: { value: TaskReviewMode; label: string }[] = [
  { value: "person", label: "Person" },
  { value: "bot", label: "Orchestrator" },
  { value: "auto", label: "Auto" },
];

export default function TaskEditor() {
  const { id, kind, projectId, parentId } = useLocalSearchParams<{
    id: string;
    kind?: string;
    projectId?: string;
    parentId?: string;
  }>();
  const tasks = usePart("tasks");
  const synced = useApp((state) => state.synced);
  const task = tasks?.find((item) => item.id === id);
  if (id !== "new" && !task)
    return <Sheet title="Task">{synced ? <EmptyState title="This task is gone" action="Close" onAction={() => router.back()} /> : <Loading />}</Sheet>;
  return (
    <Editor
      key={task?.id ?? "new-" + (kind ?? "task") + "-" + (parentId ?? "")}
      task={task}
      initialKind={kind === "epic" ? "epic" : "task"}
      initialProjectId={projectId || null}
      initialParentId={parentId || null}
    />
  );
}

function Editor({
  task,
  initialKind,
  initialProjectId,
  initialParentId,
}: {
  task?: BotTask;
  initialKind: TaskKind;
  initialProjectId: string | null;
  initialParentId: string | null;
}) {
  const { colors } = useTheme();
  const bots = useBots();
  const allTasks = usePart("tasks") ?? [];
  const allProjects = usePart("projects") ?? [];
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
  const shownBots = useMemo(
    () => bots.filter((bot) => !bot.hidden || bot.id === task?.botId || bot.id === task?.orchestratorBotId),
    [bots, task?.botId, task?.orchestratorBotId],
  );

  const [kind, setKind] = useState<TaskKind>(task?.kind === "epic" ? "epic" : task ? "task" : initialKind);
  const [title, setTitle] = useState(task?.title ?? "");
  const [body, setBody] = useState(task?.body ?? "");
  const [botId, setBotId] = useState<string | null>(task ? task.botId : null);
  const [orchestratorBotId, setOrchestratorBotId] = useState<string | null>(
    task ? (task.orchestratorBotId ?? null) : (parentEpicInit?.orchestratorBotId ?? null),
  );
  const [projectId, setProjectId] = useState<string | null>(
    task ? (task.projectId ?? null) : (initialProjectId ?? parentEpicInit?.projectId ?? null),
  );
  const [parentId, setParentId] = useState<string | null>(
    task ? (task.parentId ?? null) : initialKind === "epic" ? null : initialParentId,
  );
  const [review, setReview] = useState<TaskReviewMode>(
    task?.review === "creator"
      ? "bot"
      : task?.review ?? ((task ? task.orchestratorBotId : parentEpicInit?.orchestratorBotId) ? "bot" : "person"),
  );
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? "normal");
  const [start, setStart] = useState<"later" | "ready">("ready");
  const [saving, setSaving] = useState(false);
  const canUpload = useCapability("uploads-v1");
  type TaskFile = { key: string; name: string; path?: string; kind?: "file" | "directory"; status: "done" | "uploading" | "failed"; progress: number; error?: string };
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
  const removedKeys = useRef(new Set<string>());
  const fileCounter = useRef(0);

  const isEpic = kind === "epic";
  const working = task?.status === "working";
  const uploading = attachments.some((file) => file.status === "uploading");
  const ready = !!title.trim() && !working && !uploading;
  const children = useMemo(
    () => (task?.kind === "epic" ? allTasks.filter((t) => t.kind !== "epic" && t.status !== "archived" && t.parentId === task.id) : []),
    [allTasks, task],
  );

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
      const size = asset.size ?? sizeOf(asset.uri);
      if (size > MAX_BYTES) {
        showToast(`"${asset.name}" is too large (max 25 MB).`, "error");
        continue;
      }
      const key = "upload:" + (++fileCounter.current);
      setAttachments((prev) => [...prev, { key, name: asset.name, status: "uploading", progress: 0 }]);
      void upload(
        asset.uri,
        asset.name,
        (progress) => setAttachments((prev) => prev.map((f) => (f.key === key ? { ...f, progress } : f))),
        () => removedKeys.current.has(key),
      ).then(
        (uploaded) => {
          if (removedKeys.current.has(key)) return;
          setAttachments((prev) =>
            prev.map((f) => (f.key === key ? { ...f, name: uploaded.name || f.name, path: uploaded.path, kind: "file", status: "done", progress: 1 } : f)),
          );
        },
        (error: unknown) => {
          if (removedKeys.current.has(key)) return;
          const message = error instanceof Error ? error.message : "Upload failed";
          setAttachments((prev) => prev.map((f) => (f.key === key ? { ...f, status: "failed", error: message } : f)));
        },
      );
    }
  };

  const removeAttachment = (key: string) => {
    removedKeys.current.add(key);
    setAttachments((prev) => prev.filter((f) => f.key !== key));
  };

  const save = async () => {
    if (!ready) return;
    setSaving(true);
    const effectiveReview: TaskReviewMode =
      review === "auto" ? "auto" : review === "bot" && (orchestratorBotId || (parentId && allTasks.find((t) => t.id === parentId)?.orchestratorBotId)) ? "bot" : "person";
    const readyAttachments = attachments
      .filter((f): f is TaskFile & { path: string } => f.status === "done" && !!f.path)
      .map((f) => ({ name: f.name, path: f.path, ...(f.kind ? { kind: f.kind } : {}) }));
    const fields = {
      kind,
      title: title.trim(),
      body: body.trim(),
      botId: isEpic ? null : botId,
      orchestratorBotId,
      projectId,
      parentId: isEpic ? null : parentId,
      priority,
      review: effectiveReview,
      attachments: readyAttachments,
    };
    const saved = await attempt(
      api.saveTask(task ? { id: task.id, ...fields } : { ...fields, status: isEpic ? "later" : start }),
      task ? "Saved" : isEpic ? "Epic added" : "Task added",
    );
    setSaving(false);
    if (saved) router.back();
  };

  return (
    <Sheet
      title={task ? (isEpic ? "Epic" : "Task") : isEpic ? "New epic" : "New task"}
      action={working ? undefined : task ? "Save" : "Add"}
      onAction={() => void save()}
      actionDisabled={!ready}
      actionLoading={saving}
    >
      {task && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Badge
            label={
              task.kind === "epic"
                ? task.status === "done"
                  ? "Epic · Done"
                  : "Epic"
                : task.status === "review" && task.reviewerBotId
                  ? "Reviewing: " + (bots.find((b) => b.id === task.reviewerBotId)?.name ?? "Bot")
                  : STATUS_LABEL[task.status]
            }
            tone={
              task.kind === "epic"
                ? task.status === "done"
                  ? "success"
                  : "accent"
                : task.status === "review" && task.reviewerBotId
                  ? "accent"
                  : STATUS_TONE[task.status]
            }
          />
          {working && <ActivityIndicator size="small" color={colors.accent} />}
          <T variant="footnote" color="muted" style={{ flex: 1 }} numberOfLines={1}>
            {working ? "Working on it" : "Updated " + ago(task.updatedAt)}
          </T>
        </View>
      )}

      {!!task?.problem && (
        <View style={{ padding: space.lg, gap: space.sm, borderRadius: radius.lg, backgroundColor: colors.dangerSoft }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <CircleAlert size={15} color={colors.danger} strokeWidth={2.4} />
            <T variant="label" color="danger" style={{ textTransform: "uppercase" }}>
              Problem
            </T>
          </View>
          <Markdown text={task.problem} size="small" />
        </View>
      )}
      {!!task?.result && (
        <View style={{ padding: space.lg, gap: space.sm, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <T variant="label" color="muted" style={{ textTransform: "uppercase" }}>
            Result
          </T>
          <Markdown text={task.result} size="small" />
        </View>
      )}

      {task && <StatusActions task={task} />}

      <View style={{ opacity: working ? 0.5 : 1 }} pointerEvents={working ? "none" : "auto"}>
        <Label>Type</Label>
        <Segmented
          options={KINDS}
          value={kind}
          onChange={(next) => {
            setKind(next);
            if (next === "epic") setParentId(null);
          }}
        />
      </View>

      <View style={{ gap: space.lg }} pointerEvents={working ? "none" : "auto"}>
        <Field label="Title" placeholder={isEpic ? "Ship billing overhaul" : "Write the launch FAQ"} value={title} onChangeText={setTitle} editable={!working} returnKeyType="next" maxLength={160} autoFocus={!task} />
        <Field label="Details" placeholder="Anything the bot should know (plans, specs, requirements)" value={body} onChangeText={setBody} editable={!working} area />
      </View>

      <View style={{ gap: space.sm, opacity: working ? 0.5 : 1 }} pointerEvents={working ? "none" : "auto"}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Label style={{ marginBottom: 0 }}>{"Attachments" + (attachments.length ? " · " + attachments.length : "")}</Label>
          {!working && (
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
        {attachments.length > 0 ? (
          <Group>
            {attachments.map((file) => (
              <Row
                key={file.key}
                leading={<IconTile icon={FileText} color={file.status === "failed" ? colors.danger : colors.ink2} size={32} />}
                title={file.name}
                subtitle={
                  file.status === "uploading"
                    ? `Uploading ${Math.round(file.progress * 100)}%…`
                    : file.status === "failed"
                      ? file.error || "Upload failed"
                      : undefined
                }
                trailing={
                  file.status === "uploading" ? (
                    <ActivityIndicator size="small" color={colors.accent} />
                  ) : !working ? (
                    <Tap onPress={() => removeAttachment(file.key)} accessibilityLabel={"Remove " + file.name} hitSlop={10}>
                      <X size={16} color={colors.muted} />
                    </Tap>
                  ) : undefined
                }
              />
            ))}
          </Group>
        ) : (
          <T variant="footnote" color="muted">
            Attach full plans, specs, or reference files (up to {MAX_FILES}).
          </T>
        )}
      </View>

      {projects.length > 0 && (
        <View style={{ opacity: working ? 0.5 : 1 }} pointerEvents={working ? "none" : "auto"}>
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
              <Chip key={p.id} label={p.name} selected={projectId === p.id} onPress={() => setProjectId(p.id)} />
            ))}
          </ScrollView>
        </View>
      )}

      {!isEpic && selectableEpics.length > 0 && (
        <View style={{ opacity: working ? 0.5 : 1 }} pointerEvents={working ? "none" : "auto"}>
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
                  if (!orchestratorBotId && ep.orchestratorBotId) {
                    setOrchestratorBotId(ep.orchestratorBotId);
                    if (review === "person") setReview("bot");
                  }
                }}
              />
            ))}
          </ScrollView>
        </View>
      )}

      {!isEpic && (
        <View>
          <Label>Assignee bot</Label>
          <BotChips bots={shownBots} value={botId} onChange={setBotId} none="No bot" disabled={working} />
        </View>
      )}

      <View>
        <Label>{isEpic ? "Orchestrator bot" : "Reviewer / orchestrator"}</Label>
        <BotChips
          bots={shownBots}
          value={orchestratorBotId}
          onChange={(next) => {
            setOrchestratorBotId(next);
            if (next && review === "person") setReview("bot");
            if (!next && review === "bot") setReview("person");
          }}
          none="None (person)"
          disabled={working}
        />
      </View>

      {!isEpic && (
        <View style={{ opacity: working ? 0.5 : 1 }} pointerEvents={working ? "none" : "auto"}>
          <Label>Review</Label>
          <Segmented options={REVIEWS} value={review} onChange={setReview} />
        </View>
      )}

      <View style={{ opacity: working ? 0.5 : 1 }} pointerEvents={working ? "none" : "auto"}>
        <Label>Priority</Label>
        <Segmented options={PRIORITIES} value={priority} onChange={setPriority} />
      </View>

      {!task && !isEpic && (
        <View>
          <Label>Start</Label>
          <Segmented options={STARTS} value={start} onChange={setStart} />
          {start === "ready" && !!botId && (
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
              Starts right away.
            </T>
          )}
        </View>
      )}

      {task?.kind === "epic" && (
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Label style={{ marginBottom: 0 }}>{"Child tasks · " + children.length}</Label>
            <Button
              title="Add child"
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
          </View>
          {children.length > 0 ? (
            <Group>
              {children.map((child) => (
                <Row
                  key={child.id}
                  leading={<IconTile icon={CheckSquare} color={colors.accent} size={32} />}
                  title={child.title}
                  subtitle={(bots.find((b) => b.id === child.botId)?.name ?? "No bot") + " · " + STATUS_LABEL[child.status]}
                  chevron
                  onPress={() => router.push({ pathname: "/task/[id]", params: { id: child.id } })}
                />
              ))}
            </Group>
          ) : (
            <T variant="footnote" color="muted">
              No child tasks yet.
            </T>
          )}
        </View>
      )}

      {!!task?.history?.length && (
        <View style={{ gap: space.xs }}>
          <Label>History</Label>
          <Group>
            {task.history.slice(-8).reverse().map((h, idx) => (
              <Row
                key={h.at + "-" + idx}
                title={(h.byName ?? h.by) + " · " + h.from + " → " + h.to}
                subtitle={h.note}
              />
            ))}
          </Group>
        </View>
      )}
      {task && <TaskRows task={task} />}
    </Sheet>
  );
}

/** What the person can do next, for the task's state. */
function StatusActions({ task }: { task: BotTask }) {
  const [askingNote, setAskingNote] = useState(false);
  const [note, setNote] = useState("");
  const move = (status: "done" | "ready" | "later", done: string, options?: { note?: string }) =>
    void attempt(api.moveTask(task.id, status, options), done);
  if (task.kind === "epic") {
    if (task.status === "done") return <Button title="Reopen epic" variant="secondary" wide onPress={() => move("later", "Epic reopened")} />;
    if (task.status !== "archived") return <Button title="Mark epic done" wide onPress={() => move("done", "Epic completed")} />;
    return null;
  }
  if (task.status === "review")
    return (
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button title="Approve" onPress={() => move("done", "Approved")} style={{ flex: 1 }} />
          <Button title="Request changes" variant="secondary" onPress={() => setAskingNote((v) => !v)} style={{ flex: 1 }} />
        </View>
        {askingNote && (
          <View style={{ gap: space.sm }}>
            <Field
              label="Changes requested"
              placeholder="Tell the bot what to change in this chat"
              value={note}
              onChangeText={setNote}
              area
            />
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button title="Move to Later" variant="secondary" onPress={() => move("later", "Moved to Later", note.trim() ? { note: note.trim() } : undefined)} style={{ flex: 1 }} />
              <Button
                title="Send back"
                disabled={!note.trim()}
                onPress={() => {
                  move("ready", "Sent back", { note: note.trim() });
                  setAskingNote(false);
                  setNote("");
                }}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        )}
      </View>
    );
  if (task.status === "done") return <Button title="Reopen" variant="secondary" wide onPress={() => move("ready", "Reopened")} />;
  if (task.status === "blocked") return <Button title="Retry" wide onPress={() => move("ready", "Sent back")} />;
  if ((task.status === "later" || task.status === "ready") && task.botId) return <Button title="Start now" wide onPress={() => void attempt(api.startTask(task.id), "Started")} />;
  return null;
}

function TaskRows({ task }: { task: BotTask }) {
  const { colors } = useTheme();
  const remove = () =>
    Alert.alert("Delete this task?", task.title, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          router.back();
          void attempt(api.deleteTask(task.id), "Task deleted");
        },
      },
    ]);
  const archive = () => {
    router.back();
    void attempt(api.moveTask(task.id, "archived"), "Archived");
  };
  const chatId = task.chatId;
  const orchChatId = task.orchestrationChatId;
  const reviewChatId = task.reviewChatId && task.reviewChatId !== orchChatId ? task.reviewChatId : undefined;
  const openTargetChat = (targetId: string) => {
    router.back();
    openChatRoute(targetId);
  };
  return (
    <Group>
      {!!chatId && <Row leading={<IconTile icon={MessageCircle} color={colors.info} />} title="Open chat" chevron onPress={() => openTargetChat(chatId)} />}
      {!!orchChatId && <Row leading={<IconTile icon={MessageCircle} color={colors.accent} />} title="Open orchestration chat" chevron onPress={() => openTargetChat(orchChatId)} />}
      {!!reviewChatId && <Row leading={<IconTile icon={MessageCircle} color={colors.accent} />} title="Open review chat" chevron onPress={() => openTargetChat(reviewChatId)} />}
      {task.status !== "working" && task.status !== "archived" && <Row leading={<IconTile icon={Archive} color={colors.ink2} />} title="Archive" onPress={archive} />}
      <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title={task.kind === "epic" ? "Delete epic" : "Delete task"} tone="danger" onPress={remove} />
    </Group>
  );
}
