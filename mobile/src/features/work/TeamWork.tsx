import { type Href, router, useLocalSearchParams } from "expo-router";
import { Check, Plus, Trash2 } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { ArtifactRow } from "@/features/artifacts/ArtifactBits";
import { openChat } from "@/features/chat/navigate";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { panelText } from "../../../../desktop/src/shared/legacyCard";
import type { Artifact, BotTask, Project } from "@/link/types";
import { useBots, useCan, useChats, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { FaceScroll } from "@/features/bots/FaceScroll";
import { FacePage } from "@/features/face/FacePage";
import { STATUS_LABEL } from "./bits";
import { Button, EmptyState, Field, Group, IconButton, Label, More, ReviewSheet, Row, space, T, useTextPrompt, useTheme } from "@/ui";

export default function TeamWork({ tasks = false }: { tasks?: boolean }) {
  const route = useLocalSearchParams<{ projectId?: string; taskId?: string; project?: string; item?: string }>();
  // A channel's page and a moved link name them `project` and `item`.
  const [projectId, taskId] = [route.projectId ?? route.project, route.taskId ?? route.item];
  const [picked, pick] = useState(projectId ?? "");
  useEffect(() => pick(projectId ?? ""), [projectId, taskId]);
  const projects = usePart("projects") ?? [];
  const shared = useCan("projects", "view");
  const seeTasks = useCan("tasks", "view");
  const project = projects.find((item) => item.id === picked) ?? projects[0];
  const title = tasks ? "Tasks" : "Channels";
  return (
    <FacePage title={title} scroll={false}>
      <FaceScroll>
      {!shared || !project || (tasks && !seeTasks) ? <EmptyState title={"No " + title.toLowerCase() + " shared with your role"} /> : (
        <>
          {projects.length > 1 && <View><Label>Channel</Label><Group>
            {projects.map((p) => <Row key={p.id} title={p.name} trailing={project.id === p.id ? <Check size={18} /> : undefined} onPress={() => pick(p.id)} />)}
          </Group></View>}
          {!!project.description && <T variant="subhead" color="muted">{project.description}</T>}
          {tasks ? <SharedTasks key={project.id} project={project} selected={taskId} /> : <>
            {seeTasks && <Group><Row title="Tasks" subtitle="Shared with your role" chevron onPress={() => router.push({ pathname: "/work/tasks", params: { projectId: project.id } } as Href)} /></Group>}
            <Checklist key={project.id} project={project} />
          </>}
        </>
      )}
      </FaceScroll>
    </FacePage>
  );
}

export function Checklist({ project }: { project: Project }) {
  const { colors } = useTheme();
  const prompt = useTextPrompt();
  const online = useOnline();
  const edit = useCan("projects", "contribute");
  const remove = useCan("projects", "deleteTodo");
  const files = useCan("projects", "files");
  const chats = useChats().filter((chat) => chat.projectId === project.id);
  const [items, setItems] = useState<Artifact[]>([]);
  const ids = project.artifacts?.join(",");
  const revision = usePart("revs")?.artifacts;
  useEffect(() => {
    let live = true;
    if (files && ids && online) void attempt(api.projectArtifacts(project.id)).then((result) => {
      if (live && result) setItems(result.items);
    });
    return () => { live = false; };
  }, [project.id, ids, online, files, revision]);
  return (
    <>
      <Label>Checklist</Label>
      <Group>
        {project.todos.map((todo) => (
          <Row key={todo.id} title={todo.text} subtitle={todo.done ? "Done" : "To do"}
            leadingAction={<IconButton icon={Check} color={todo.done ? colors.success : colors.faint} label={todo.done ? "Mark as to do" : "Mark as done"} disabled={!edit || !online} onPress={() => void attempt(api.updateTodo(project.id, todo.id, { done: !todo.done }))} />}
            action={remove ? <IconButton icon={Trash2} color={colors.danger} label="Delete item" disabled={!online} onPress={() => Alert.alert("Delete item?", todo.text, [
              { text: "Cancel", style: "cancel" },
              { text: "Delete", style: "destructive", onPress: () => void attempt(api.deleteTodo(project.id, todo.id)) },
            ])} /> : undefined}
            onPress={edit && online ? () => prompt.ask({ title: "Edit item", value: todo.text, onSubmit: (text) => void attempt(api.updateTodo(project.id, todo.id, { text })) }) : undefined} />
        ))}
        {edit ? <Row title="Add item" tone="accent" disabled={!online} onPress={() => prompt.ask({ title: "Add item", value: "", onSubmit: (text) => void attempt(api.addTodo(project.id, text)) })} /> : !project.todos.length && <Row title="No items yet" />}
      </Group>
      {!!chats.length && <><Label>Your chats</Label><Group>{chats.map((c) => <Row key={c.id} title={c.title} chevron onPress={() => openChat(c.id)} />)}</Group></>}
      {files && !!ids && <><Label>Artifacts</Label><Group>{items.filter((a) => project.artifacts?.includes(a.id)).map((a) => <ArtifactRow key={a.id} artifact={a} />)}</Group></>}
      {prompt.node}
    </>
  );
}

function SharedReview({ task, online }: { task: BotTask; online: boolean }) {
  const [note, setNote] = useState("");
  const text = task.result || task.body;
  const result = text && <A2uiSurface rich panel="markdown" chatId="" surface={panelText(text, "body")} />;
  return <ReviewSheet title={task.title} preview={result} choices={["Return to Later", "Approve"]} actions={<>
    <Button variant="secondary" title="Return to Later" disabled={!online || !note.trim()} onPress={() => void attempt(api.moveTask(task.id, "later", { note: note.trim() }))} />
    <Button title="Approve" disabled={!online} onPress={() => void attempt(api.moveTask(task.id, "done"), "Approved")} />
  </>}>
    {result}
    <Field label="What needs to change?" value={note} onChangeText={setNote} area />
  </ReviewSheet>;
}

export function SharedTasks({ project, selected }: { project: Project; selected?: string }) {
  const bots = useBots();
  const tasks = (usePart("tasks") ?? []).filter((task) => task.projectId === project.id && task.status !== "archived")
    .sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
  const propose = useCan("tasks", "create");
  const review = useCan("tasks", "review");
  const online = useOnline();
  const [title, setTitle] = useState("");
  const [botId, setBot] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const id = await attempt(api.saveTask({ projectId: project.id, title: title.trim(), botId, status: "later" }), "Task proposed");
    if (id) setTitle("");
    setBusy(false);
  };
  return (
    <>
      <Label>Tasks</Label>
      {!tasks.length && <T variant="subhead" color="muted">No tasks yet.</T>}
      {tasks.map((task) => (
        <Group key={task.id}>
          {task.proposedBy && <Row title={"Proposed by " + task.proposedBy} />}
          <Row title={task.title} subtitle={(bots.find((bot) => bot.id === task.botId)?.name ?? "Unassigned") + " · " + STATUS_LABEL[task.status]} />
          {(!!task.body || !!task.result) && <View style={{ padding: space.lg, gap: space.sm }}>
            {!!task.body && <T variant="subhead">{task.body}</T>}
            {!!task.result && <T variant="callout">{task.result}</T>}
          </View>}
          {task.chatId && <Row title="Open chat" chevron onPress={() => openChat(task.chatId!)} />}
          {review && task.status === "review" && task.sharedReview === true && <SharedReview task={task} online={online} />}
        </Group>
      ))}
      {propose && <More title="Propose a task"><View style={{ gap: space.sm }}>
        <Field label="Task" value={title} maxLength={160} onChangeText={setTitle} />
        <Group>
          <Row title="Bot" value={bots.find((bot) => bot.id === botId)?.name ?? "Unassigned"} expanded={picking} chevron onPress={() => setPicking(!picking)} />
          {picking && [null, ...bots].map((bot) => <Row key={bot?.id ?? "none"} title={bot?.name ?? "Unassigned"}
            trailing={botId === (bot?.id ?? null) ? <Check size={18} /> : undefined}
            onPress={() => { setBot(bot?.id ?? null); setPicking(false); }} />)}
        </Group>
        <T variant="footnote" color="muted">Proposed tasks wait in Later until the owner starts them.</T>
        <Button icon={Plus} title="Propose task" wide disabled={!title.trim() || !online} loading={busy} onPress={() => void submit()} />
      </View></More>}
    </>
  );
}
