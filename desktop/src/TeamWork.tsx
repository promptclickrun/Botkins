// Member pages use only the shared fields of a project. The owner's project
// browser, job controls and task dispatcher are separate.
import { useEffect, useState } from "react";
import { useAsk } from "./Pages";
import { ProjectArtifacts } from "./ProjectExtras";
import { Group, More, Row, errorText } from "./SettingsRows";
import { WorkBar, type WorkNav } from "./WorkBar";
import { taskOwner } from "./shared/botSpace";
import { teamCan } from "./teamAccess";
import type { Bot, Project, State, WikiPage, WikiTree } from "./types";

const api = window.botkins;
type Props = {
  state: State;
  /** Work's bar, where the page has no Face bar of its own. */
  work?: WorkNav;
  tab: "Projects" | "Tasks";
  openChat: (id: string) => void;
  /** A channel's own work: this one, without the picker. */
  projectId?: string;
  /** On a bot's page: its tasks, and on the first bot those with none. */
  bot?: Bot;
};

export function TeamWork({ state, work, tab, openChat, projectId, bot }: Props) {
  const [picked, pick] = useState("");
  const projects = teamCan(state, "projects") ? state.projects ?? [] : [];
  const project = projects.find((item) => item.id === picked) ?? projects[0];
  if (projectId) {
    const own = projects.find((item) => item.id === projectId);
    return own ? <SharedProject state={state} project={own} tab={tab} openChat={openChat} /> : <p className="muted">This channel’s work isn’t shared with your role.</p>;
  }
  const allowed = tab === "Projects" || teamCan(state, "tasks");
  return (
    <div className="page work-page team-settings">
      <WorkBar lede={projects.length === 1 ? "From " + project.name + ", shared with your role." : tab === "Tasks" ? "Tasks shared with your role." : "Channels shared with your role."} />
      {allowed && project ? (
        <>
          {(projects.length > 1 || project.description) && <Group>
            {projects.length > 1 && <Row label="Channel">{(id) => (
              <select id={id} value={project.id} onChange={(event) => pick(event.target.value)}>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}</Row>}
            {project.description && <div className="set-row">{project.description}</div>}
          </Group>}
          <SharedProject key={project.id} state={state} project={project} tab={tab} openChat={openChat} bot={bot} />
        </>
      ) : <p className="muted">No {tab === "Tasks" ? "tasks" : "channels"} shared with your role.</p>}
    </div>
  );
}

function SharedProject({ state, project, tab, openChat, bot }: Omit<Props, "work" | "projectId"> & { project: Project }) {
  const dialogs = useAsk();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [botId, setBot] = useState(bot?.id ?? "");
  const [title, setTitle] = useState("");
  const tasks = state.tasks?.filter((task) => task.projectId === project.id && task.status !== "archived" && (!bot || (taskOwner(task, state.bots) ?? state.bots[0]?.id) === bot.id)) ?? [];
  const chats = state.chats.filter((chat) => chat.projectId === project.id);
  const edit = teamCan(state, "projects", "contribute");
  const run = async (call: () => Promise<unknown>) => {
    setError("");
    setBusy(true);
    try { await call(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const item = async (todo?: Project["todos"][number]) => {
    const text = await dialogs.ask({ title: todo ? "Edit item" : "Add item", field: { label: "To-do", value: todo?.text ?? "", max: 240 }, confirm: todo ? "Save" : "Add" });
    if (text) void run(() => todo ? api.updateTodo(project.id, todo.id, { text }) : api.addTodo(project.id, text));
  };
  return (
    <>
      {dialogs.node}
      {error && <p className="field-error" role="alert">{error}</p>}
      {tab === "Projects" ? (
        <>
          <Group title="Checklist" actions={edit && <button className="set-button" disabled={busy} onClick={() => void item()}>Add item</button>}>
            {!project.todos.length && <div className="set-row muted">No items yet.</div>}
            {project.todos.map((todo) => (
              <div key={todo.id} className="set-row">
                <label className="set-label"><span>
                  <input type="checkbox" disabled={!edit || busy} checked={todo.done} onChange={() => void run(() => api.updateTodo(project.id, todo.id, { done: !todo.done }))} /> {todo.text}
                </span></label>
                <div className="set-control">
                  {edit && <button className="set-button" disabled={busy} onClick={() => void item(todo)}>Edit</button>}
                  {teamCan(state, "projects", "deleteTodo") && (
                    <button className="set-button danger" disabled={busy} onClick={async () => {
                      if (await dialogs.ask({ title: "Delete item?", body: todo.text, confirm: "Delete", danger: true }))
                        void run(() => api.deleteTodo(project.id, todo.id));
                    }}>Delete</button>
                  )}
                </div>
              </div>
            ))}
          </Group>
          {!!chats.length && <Group title="Your chats">{chats.map((c) => (
            <button className="group-row" key={c.id} onClick={() => openChat(c.id)}>{c.title}</button>
          ))}</Group>}
          {teamCan(state, "projects", "files") && <ProjectArtifacts state={state} project={project} openChat={openChat} />}
        </>
      ) : (
        <>
          <Group title="Tasks">
            {!tasks.length && <div className="set-row muted">No tasks yet.</div>}
            {tasks.map((task) => (
              <div className="set-row" key={task.id}>
                <div className="set-label">
                  <strong>{task.title}</strong>
                  {task.proposedBy && <small>Proposed by {task.proposedBy}</small>}
                  <small>{state.bots.find((bot) => bot.id === task.botId)?.name ?? "Unassigned"} · {task.status[0].toUpperCase() + task.status.slice(1)}</small>
                  {task.body && <p>{task.body}</p>}
                  {task.result && <p>{task.result}</p>}
                  {task.chatId && <button className="set-link" onClick={() => openChat(task.chatId!)}>Open chat</button>}
                </div>
                {teamCan(state, "tasks", "review") && task.status === "review" && task.sharedReview === true && (
                  <div className="set-control">
                    <button className="set-button" disabled={busy} onClick={async () => {
                      const note = await dialogs.ask({ title: "Return to Later", field: { label: "What needs to change?", value: "", max: 600 }, confirm: "Return" });
                      if (note) void run(() => api.moveTask(task.id, "later", { note }));
                    }}>Return to Later</button>
                    <button className="set-button primary" disabled={busy} onClick={() => void run(() => api.moveTask(task.id, "done"))}>Approve</button>
                  </div>
                )}
              </div>
            ))}
          </Group>
          {teamCan(state, "tasks", "create") && (
            <More label="Propose a task"><Group footer="Proposed tasks wait in Later until the owner starts them.">
              <Row label="Task">{(id) => <input id={id} value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} />}</Row>
              <Row label="Bot">{(id) => (
                <select id={id} value={botId} onChange={(event) => setBot(event.target.value)}>
                  <option value="">Unassigned</option>
                  {state.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
              )}</Row>
              <div className="set-actions"><button className="set-button primary" disabled={busy || !title.trim()} onClick={() => void run(async () => {
                await api.saveTask({ projectId: project.id, title: title.trim(), botId: botId || null, status: "later" });
                setTitle("");
              })}>Propose task</button></div>
            </Group></More>
          )}
        </>
      )}
    </>
  );
}

export function TeamWiki({ state }: { state: State }) {
  const [tree, setTree] = useState<WikiTree>();
  const [path, setPath] = useState("");
  const [page, setPage] = useState<WikiPage>();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const canView = teamCan(state, "wiki");
  const edit = teamCan(state, "wiki", "manage");
  useEffect(() => {
    let live = true;
    if (canView) api.wikiTree().then((value) => live && setTree(value), (e) => live && setError(errorText(e)));
    return () => { live = false; };
  }, [canView, state.wiki?.revision]);
  useEffect(() => {
    let live = true;
    if (canView && path && draft === undefined) api.wikiPage(path).then((value) => live && setPage(value), (e) => live && setError(errorText(e)));
    return () => { live = false; };
  }, [canView, path, draft === undefined, state.wiki?.revision]);
  return (
    <div className="content"><div className="page work-page team-settings">
      <h1 className="page-title">Wiki</h1>
      {error && <p role="alert" className="field-error">{error}</p>}
      {canView && <Group title="Pages">
        <Row label="Page">{(id) => (
          <select id={id} value={path} disabled={draft !== undefined} onChange={(e) => { setPath(e.target.value); setError(""); setPage(undefined); }}>
            <option value="">Choose a page</option>
            {tree?.pages.map((p) => <option key={p.path} value={p.path}>{p.path}</option>)}
          </select>
        )}</Row>
      </Group>}
      {canView && page && <Group title={page.title}>
        {edit && draft !== undefined ? (
          <>
            <textarea className="team-wiki-text" aria-label="Page text" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <div className="set-actions">
              <button className="set-button" disabled={busy} onClick={() => { setDraft(undefined); setError(""); }}>Cancel</button>
              <button className="set-button primary" disabled={busy} onClick={async () => {
                setBusy(true);
                try { setPage(await api.saveWikiPage(path, draft, page.base)); setDraft(undefined); setError(""); }
                catch (e) { setError(errorText(e)); } finally { setBusy(false); }
              }}>Save</button>
            </div>
          </>
        ) : (
          <>
            <div className="team-wiki-text">{page.content}</div>
            {edit && !page.generated && <div className="set-actions"><button className="set-button" onClick={() => setDraft(page.content)}>Edit page</button></div>}
          </>
        )}
      </Group>}
    </div></div>
  );
}
