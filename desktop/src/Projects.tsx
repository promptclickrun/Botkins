// The parts of a project that a channel's page shows (src/face/ChannelPage.tsx): its chats, tasks, to-dos,
// panels, folders and access. A project is a channel (src/shared/channel.ts); it has no page of its own.
import { useMemo, useState, type ReactNode } from "react";
import { SearchField } from "glisse";
import { ArrowDown, ArrowUp, CheckSquare, ChevronRight, FolderOpen, Layers, Plus, SquarePen, Trash2 } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { BrandBot } from "./BrandBots";
import { Block } from "./Today";
import { ChatRow, useAsk, type PageActions } from "./Pages";
import { FolderBrowserSheet } from "./PluginsSettings";
import { AddChatDialog, chatsToAdd } from "./ProjectExtras";
import { CloneFields, projectCapability } from "./ProjectFolders";
import { accessVia, globalAccess, grantOf } from "./access";
import { groupProjectChats, PROJECT_PAGE_SIZE } from "./projectLogic";
import type { Project, ProjectTodo, State } from "./types";
import "./records.css";
import "./workspaces.css";
import "./projects.css";

const api = window.botkins;
const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

/** Projects by name. */
export function sortedProjects(state: State) {
  return [...(state.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export function Card({
  title,
  note,
  action,
  children,
  label,
  rows,
}: {
  title: string;
  note?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  label?: string;
  rows?: boolean;
}) {
  const id = "card-" + (label ?? title).replace(/\W+/g, "-").toLowerCase();
  return (
    <section className="page-section" aria-labelledby={id}>
      <div className="group-label">
        <h3 id={id} className="card-title">
          {title}
        </h3>
        {action && <span className="card-action">{action}</span>}
      </div>
      {children && <div className={"group " + (rows ? "rows" : "padded")}>{children}</div>}
      {note && <p className="group-foot">{note}</p>}
    </section>
  );
}

/** The folders this channel works in, and a way to clone one more. */
export function ProjectFolders({ state, project, fail }: { state: State; project: Project; fail: (e: unknown) => void }) {
  const [repo, setRepo] = useState("");
  const [parent, setParent] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [cloning, setCloning] = useState(false);
  const dialogs = useAsk();
  const run = (p: Promise<unknown>) => void p.catch(fail);
  return (
    <Card title="Folders">
      <ul className="edit-list">
        {(project.folders ?? (project.folder ? [project.folder] : [])).map((path, index) => (
          <li key={path}>
            <span className="grow mono">{path}{!index && project.folders && " · Default"}</span>
            <button aria-label="Reveal folder" onClick={() => run(api.revealProject(project.id, path))}><FolderOpen size={16} /></button>
            {!!index && <button onClick={() => run(api.editProjectFolder(project.id, "default", path))}>Make default</button>}
            <button onClick={async () => {
              if (await dialogs.ask({ title: "Remove folder?", body: path + " stays on the computer.", confirm: "Remove folder", danger: true }))
                run(project.folders ? api.editProjectFolder(project.id, "remove", path) : api.updateProject(project.id, { folder: null }));
            }}>Remove folder</button>
          </li>
        ))}
      </ul>
      <button onClick={() => state.remote?.using ? setBrowsing(true) : run(api.chooseProjectFolder(project.id, !!project.folders))}><FolderOpen size={15} /> {project.folders ? "Add folder…" : "Choose folder…"}</button>
      {browsing && <FolderBrowserSheet project close={() => setBrowsing(false)} choose={(path) => {
        setBrowsing(false);
        run(project.folders ? api.editProjectFolder(project.id, "add", path) : api.updateProject(project.id, { folder: path }));
      }} />}
      {projectCapability(state, "project-clone-v1") && <CloneFields {...{ repo, parent, setRepo, setParent }} />}
      {repo.trim() && <button disabled={cloning} onClick={() => {
        setCloning(true);
        run(api.cloneProjectRepository(repo, parent, project.id).then(() => setRepo("")).finally(() => setCloning(false)));
      }}>{cloning ? "Cloning…" : "Clone repository"}</button>}
    {dialogs.node}
    </Card>
  );
}

/** Takes the shared work away. A topic channel stays, with its conversation. */
export function ProjectDelete({ state, project, keepsChat, deleted, fail }: {
  state: State; project: Project; keepsChat: boolean; deleted: () => void; fail: (e: unknown) => void;
}) {
  const dialogs = useAsk();
  const chats = state.chats.filter((c) => c.projectId === project.id && !c.projectChat && !c.topicChannel).length;
  const what = keepsChat ? "Remove shared work" : "Delete channel";
  const body = (chats ? "Its " + plural(chats, "chat") + " " + (chats === 1 ? "stays" : "stay") + " with " + (chats === 1 ? "its bot. " : "their bots. ") : "") +
    "Its goals, brief, notes and to-dos are deleted. Nothing in its folders is touched." + (keepsChat ? " The conversation stays a channel." : "");
  return (
    <Card title={what} note={body}>
      <div className="actionrow">
        <button className="danger" onClick={async () => {
          if (!(await dialogs.ask({ title: (keepsChat ? "Remove shared work from “" : "Delete “") + project.name + "”?", body, confirm: what, danger: true }))) return;
          try {
            await api.removeProject(project.id);
            deleted();
          } catch (e) {
            fail(e);
          }
        }}>
          <Trash2 size={15} /> {what}…
        </button>
      </div>
      {dialogs.node}
    </Card>
  );
}

export function ProjectChats({
  state,
  project,
  chats,
  actions,
  openChat,
}: {
  state: State;
  project: Project;
  chats: State["chats"];
  /** For each chat's row menu: pin, rename, archive, "Remove from project" and delete. */
  actions: PageActions;
  openChat: (id: string, messageIndex?: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PROJECT_PAGE_SIZE);
  const [adding, setAdding] = useState(false);
  const botNames = useMemo(() => new Map(state.bots.map((b) => [b.id, b.name])), [state.bots]);
  const grouped = useMemo(
    () =>
      groupProjectChats(chats, state, {
        query,
        botName: (botId) => botNames.get(botId),
        limit,
      }),
    [chats, state, query, botNames, limit],
  );
  return (
    <div className="record-detail">
      <Card
        title="Chats"
        rows
        note={chats.length ? plural(chats.length, "chat") : "No chats in this channel yet"}
        action={
          <>
            <button type="button" className="secondary" disabled={!chatsToAdd(state, project).length} onClick={() => setAdding(true)}>
              <Plus size={14} /> Add a chat…
            </button>
            {/* The usual New chat dialog, with this channel picked: the bot's own settings decide what it may do. */}
            {actions.newChatIn && (
              <button type="button" className="primary" onClick={() => actions.newChatIn!(project.id)}>
                <SquarePen size={14} /> New chat
              </button>
            )}
          </>
        }
      >
        {chats.length > 0 && (
          <div className="project-list-tools">
            <SearchField
              className="lg-search-compact project-search-field"
              aria-label="Search chats"
              placeholder="Search chats"
              value={query}
              onValueChange={(next) => {
                setQuery(next);
                setLimit(PROJECT_PAGE_SIZE);
              }}
            />
          </div>
        )}
        {chats.length > 0 && grouped.groups.length === 0 && (
          <p className="muted project-list-empty">No chats match.</p>
        )}
        {grouped.groups.map((bucket) => (
          <div key={bucket.key} className="project-chat-bucket">
            <div className="project-bucket-label">{bucket.title}</div>
            <div className="project-chats">
              {bucket.chats.map((c) => (
                <ChatRow key={c.id} state={state} chat={c} open={openChat} actions={actions} />
              ))}
            </div>
          </div>
        ))}
        {grouped.older > 0 && (
          <div className="project-list-more">
            <button type="button" className="textbutton" onClick={() => setLimit((n) => n + PROJECT_PAGE_SIZE)}>
              Show {grouped.older} older
            </button>
          </div>
        )}
      </Card>
      {adding && <AddChatDialog state={state} project={project} close={() => setAdding(false)} />}
    </div>
  );
}

export function ProjectPanels({ state, panels }: { state: State; panels: State["panels"] }) {
  if (!panels.length)
    return (
      <div className="empty-detail">
        <BrandBot head="mallow" size={56} />
        <h2>No panels yet</h2>
        <p>Ask a bot in one of this channel’s chats for a panel.</p>
      </div>
    );
  return (
    <div className="panel-grid project-panels">
      {panels.map((p) => {
        const bot = state.bots.find((b) => b.id === p.botId);
        return (
          <section className={"live-panel today-panel " + p.size} key={p.id} aria-label={p.title}>
            <div className="panel-top">
              {bot && <BotAvatar bot={bot} size={24} />}
              <small>{bot?.name}</small>
            </div>
            <h2>{p.title}</h2>
            <div className="panel-blocks">
              {p.blocks.map((b, i) => (
                <Block key={i} block={b} />
              ))}
            </div>
            <footer>
              <small>Updated {new Date(p.updatedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
            </footer>
          </section>
        );
      })}
    </div>
  );
}

export function TodoList({ project, fail }: { project: Project; fail: (e: unknown) => void }) {
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [showDone, setShowDone] = useState(false);
  const dialogs = useAsk();
  const open = project.todos.filter((t) => !t.done);
  const done = project.todos.filter((t) => t.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
  const run = (p: Promise<unknown>) => void p.catch(fail);
  // Up and down move among the open items, which skip over done ones in the stored order.
  function move(t: ProjectTodo, delta: -1 | 1) {
    const all = project.todos;
    let i = all.indexOf(t),
      steps = 0;
    do {
      i += delta;
      steps++;
    } while (i >= 0 && i < all.length && all[i].done);
    if (i < 0 || i >= all.length) return;
    run(
      (async () => {
        for (let s = 0; s < steps; s++) await api.moveTodo(project.id, t.id, delta);
      })(),
    );
  }
  const row = (t: ProjectTodo, index: number, list: ProjectTodo[]) => (
    <li key={t.id} className={"todo-row" + (t.done ? " done" : "")}>
      <input
        type="checkbox"
        checked={t.done}
        aria-label={(t.done ? "Reopen " : "Check off ") + t.text}
        onChange={(e) => run(api.updateTodo(project.id, t.id, { done: e.target.checked }))}
      />
      {editing?.id === t.id ? (
        <form
          className="grow todo-edit"
          onSubmit={(e) => {
            e.preventDefault();
            if (editing.text.trim() && editing.text.trim() !== t.text) run(api.updateTodo(project.id, t.id, { text: editing.text.trim() }));
            setEditing(undefined);
          }}
        >
          <input
            autoFocus
            aria-label="To-do text"
            maxLength={500}
            value={editing.text}
            onChange={(e) => setEditing({ id: t.id, text: e.target.value })}
            onBlur={(e) => e.currentTarget.form?.requestSubmit()}
            onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), setEditing(undefined))}
          />
        </form>
      ) : (
        <button className="grow todo-text" title="Rename" onClick={() => setEditing({ id: t.id, text: t.text })}>
          {t.text}
        </button>
      )}
      {!t.done && (
        <>
          <button className="icon-button" aria-label={"Move " + t.text + " up"} disabled={index === 0} onClick={() => move(t, -1)}>
            <ArrowUp size={15} />
          </button>
          <button className="icon-button" aria-label={"Move " + t.text + " down"} disabled={index === list.length - 1} onClick={() => move(t, 1)}>
            <ArrowDown size={15} />
          </button>
        </>
      )}
      <button
        className="icon-button"
        aria-label={"Delete " + t.text}
        title="Delete"
        onClick={async () => {
          const ok = await dialogs.ask({ title: "Delete this to-do?", body: t.text, confirm: "Delete", danger: true });
          if (ok) run(api.deleteTodo(project.id, t.id));
        }}
      >
        <Trash2 size={15} />
      </button>
    </li>
  );
  return (
    <div className="record-detail">
      <Card title="To-do" note={plural(open.length, "open item") + (done.length ? " · " + done.length + " done" : "")}>
        <form
          className="inline-add todo-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim()) return;
            run(api.addTodo(project.id, text.trim()).then(() => setText("")));
          }}
        >
          <input aria-label="New to-do" placeholder="Add a to-do" maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
          <button className="secondary" disabled={!text.trim()}>
            <Plus size={14} /> Add
          </button>
        </form>
        {open.length ? (
          <ul className="edit-list todo-list" aria-label="Open to-dos">
            {open.map(row)}
          </ul>
        ) : (
          <p className="muted list-note">{done.length ? "Everything's done." : "Nothing to do yet. Bots in this project can add to it too."}</p>
        )}
        {done.length > 0 && (
          <>
            <button className="textbutton todo-done-toggle" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
              <ChevronRight size={14} style={{ transform: showDone ? "rotate(90deg)" : undefined }} /> {done.length} done
            </button>
            {showDone && (
              <ul className="edit-list todo-list" aria-label="Done to-dos">
                {done.map(row)}
              </ul>
            )}
          </>
        )}
      </Card>
      {dialogs.node}
    </div>
  );
}

export function ProjectAccess({ state, project, botPage, fail }: { state: State; project: Project; botPage: (id: string) => void; fail: (e: unknown) => void }) {
  const everyone = globalAccess(state);
  return (
    <div className="record-detail">
      <Card
        title="Access"
        rows
        note={
          everyone
            ? "All bots can use every channel’s work. Choose per bot in Settings › Bot access."
            : "Bots with access can chat here and keep the to-do list."
        }
      >
        <ul className="edit-list access-list" aria-label="Bots with access">
          {state.bots.map((b) => {
            const via = accessVia(state, b, project);
            const reason =
              via === "everyone"
                ? "All bots have access"
                : via === "all"
                  ? "Has every channel"
                  : via === "project"
                    ? "Granted for this channel"
                    : "No access";
            const locked = via === "everyone" || via === "all";
            return (
              <li key={b.id}>
                <input
                  type="checkbox"
                  aria-label={"Let " + b.name + " work in this channel"}
                  checked={!!via}
                  disabled={locked}
                  onChange={(e) => {
                    const g = grantOf(b);
                    const projects = e.target.checked ? [...new Set([...g.projects, project.id])] : g.projects.filter((id) => id !== project.id);
                    void api.setBotAccess(b.id, { ...g, projects }).catch(fail);
                  }}
                />
                <BotAvatar bot={b} size={28} />
                <span className="grow">
                  <strong>{b.name}</strong>
                  <small className={via ? "" : "no-access"}>{reason}</small>
                </span>
                <button className="icon-button" aria-label={"Open " + b.name} title="Bot page" onClick={() => botPage(b.id)}>
                  <ChevronRight size={16} />
                </button>
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}

export function ProjectTasks({
  state,
  project,
  openTask,
  fail,
}: {
  state: State;
  project: Project;
  openTask?: (taskId?: string, projectId?: string) => void;
  fail: (e: unknown) => void;
}) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"task" | "epic">("task");
  const [attachId, setAttachId] = useState("");
  const [busy, setBusy] = useState(false);

  const allActive = (state.tasks ?? []).filter((t) => t.status !== "archived");
  const inProject = allActive.filter((t) => t.projectId === project.id);
  const epics = inProject.filter((t) => t.kind === "epic");
  const tasks = inProject.filter((t) => t.kind !== "epic");
  const unassigned = allActive.filter((t) => !t.projectId);
  const botName = (id?: string | null) => state.bots.find((b) => b.id === id)?.name;
  const epicTitle = (id?: string | null) => allActive.find((e) => e.id === id)?.title;

  async function addQuick(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      await api.saveTask({
        kind,
        title: title.trim(),
        projectId: project.id,
        botId: kind === "epic" ? null : (state.bots[0]?.id ?? null),
        status: kind === "epic" ? "later" : "ready",
      });
      setTitle("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function attachExisting() {
    if (!attachId || busy) return;
    const found = allActive.find((t) => t.id === attachId);
    if (!found) return;
    setBusy(true);
    try {
      await api.saveTask({
        id: found.id,
        kind: found.kind ?? "task",
        title: found.title,
        body: found.body,
        botId: found.botId,
        orchestratorBotId: found.orchestratorBotId ?? null,
        parentId: found.parentId ?? null,
        priority: found.priority,
        review: found.review,
        projectId: project.id,
      });
      setAttachId("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="record-detail">
      <Card
        title="Tasks & Epics"
        note={plural(epics.length, "epic") + " · " + plural(tasks.length, "task")}
        action={
          openTask && (
            <button type="button" className="secondary" onClick={() => openTask(undefined, project.id)}>
              Open in Tasks board
            </button>
          )
        }
      >
        <form className="inline-add" onSubmit={(e) => void addQuick(e)}>
          <select aria-label="Type" value={kind} onChange={(e) => setKind(e.target.value as "task" | "epic")}>
            <option value="task">Task</option>
            <option value="epic">Epic</option>
          </select>
          <input
            aria-label="New task or epic title"
            placeholder={kind === "epic" ? "Create an epic in this channel" : "Create a task in this channel"}
            maxLength={160}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <button className="primary" disabled={busy || !title.trim()}>
            <Plus size={14} /> Add
          </button>
        </form>
        {unassigned.length > 0 && (
          <div className="inline-add" style={{ marginTop: 8 }}>
            <select aria-label="Add an existing task or epic to this channel" value={attachId} onChange={(e) => setAttachId(e.target.value)}>
              <option value="">Link an existing unassigned task or epic…</option>
              {unassigned.map((t) => (
                <option key={t.id} value={t.id}>
                  {(t.kind === "epic" ? "[Epic] " : "") + t.title}
                </option>
              ))}
            </select>
            <button type="button" className="secondary" disabled={busy || !attachId} onClick={() => void attachExisting()}>
              Link to channel
            </button>
          </div>
        )}
      </Card>

      {epics.length > 0 && (
        <Card title="Epics" rows>
          <ul className="edit-list" aria-label="Channel epics">
            {epics.map((ep) => {
              const kids = allActive.filter((t) => t.kind !== "epic" && t.parentId === ep.id);
              const done = kids.filter((k) => k.status === "done").length;
              const orch = botName(ep.orchestratorBotId);
              return (
                <li key={ep.id} className="link-row">
                  <button type="button" className="record-row" onClick={() => openTask?.(ep.id, project.id)}>
                    <span className="project-tile" aria-hidden="true">
                      <Layers size={15} />
                    </span>
                    <span className="row-main">
                      <span className="row-title">{ep.title}</span>
                      <span className="row-sub">
                        {ep.status === "done" ? "Done · " : ""}
                        {done}/{kids.length} done{orch ? " · Orch: " + orch : ""}
                      </span>
                    </span>
                    <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <Card title="Tasks" rows note={!tasks.length ? "No tasks in this channel yet." : undefined}>
        {tasks.length > 0 && (
          <ul className="edit-list" aria-label="Channel tasks">
            {tasks.map((t) => {
              const assignee = botName(t.botId) ?? "Anyone";
              const parentName = epicTitle(t.parentId);
              return (
                <li key={t.id} className="link-row">
                  <button type="button" className="record-row" onClick={() => openTask?.(t.id, project.id)}>
                    <span className="project-tile" aria-hidden="true">
                      <CheckSquare size={15} />
                    </span>
                    <span className="row-main">
                      <span className="row-title">{t.title}</span>
                      <span className="row-sub">
                        {[t.status, assignee, parentName ? "Epic: " + parentName : ""].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                    <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
