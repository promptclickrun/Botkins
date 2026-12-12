import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, SearchField } from "glisse";
import {
  ArrowDown,
  ArrowUp,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  FolderGit2,
  FolderKanban,
  FolderOpen,
  GitCompareArrows,
  Layers,
  LayoutDashboard,
  ListTodo,
  MessagesSquare,
  Paperclip,
  Plus,
  ShieldCheck,
  SquarePen,
  Trash2,
  Users,
  X,
  Info,
  Rocket,
  Zap,
  Sparkles,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import { Block } from "./Today";
import { ChatRow, dateLabel, shortTime, useAsk, type PageActions } from "./Pages";
import ProjectChanges from "./ProjectChanges";
import { accessVia, canUseProject, globalAccess, grantOf } from "./access";
import type { Artifact, Bot, Project, ProjectColor, ProjectTodo, State } from "./types";
import "./records.css";
import "./workspaces.css";
import "./projects.css";

import { WorkBar, WorkNeeds, type WorkNav } from "./WorkBar";
import { BrandBot, BrandTrio } from "./BrandBots";
import { AddChatDialog, ProjectArtifacts, chatsToAdd, hasProjectArtifacts } from "./ProjectExtras";
import { CloneFields, projectCapability } from "./ProjectFolders";
import { FolderBrowserSheet } from "./PluginsSettings";
import ProjectSpaces from "./ProjectSpaces";
import ProjectJobs from "./ProjectJobs";
import { CoordinatorSettings, hasCoordinator } from "./ProjectCoordinator";
import { ProjectPipelineSettings, hasPipelines } from "./TaskPipeline";
import { jobStage, projectJobs } from "./jobs";
import { hasSpaces } from "./spaces";
import {
  buildDesktopProjectIndex,
  groupProjectChats,
  PROJECT_PAGE_SIZE,
  type DesktopIndexRow,
  type DesktopIndexRowKey,
} from "./projectLogic";
import { projectAttention, type AttentionItem } from "./projectWorkspaceLogic";
import { inboxDecisions } from "./inboxQueue";
const api = window.botkins;
const COLORS: ProjectColor[] = ["coral", "amber", "green", "teal", "blue", "violet", "pink", "gray"];
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

/** `details` opens the project's full page at that section; without it a project opens in its workspace, when the computer has one ("project-chat-v1"). */
export type ProjectsTarget = { projectId?: string; details?: Section; n: number };

/** Projects by name. */
export function sortedProjects(state: State) {
  return [...(state.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export default function Projects({
  state,
  target,
  work,
  actions,
  openChat,
  openTask,
  botPage,
  openSpace,
  openNew,
  openProjectChat,
  fail,
}: {
  state: State;
  target: ProjectsTarget;
  /** Opens a project's own chat in its workspace ("project-chat-v1"). Without it a project opens on its page. */
  openProjectChat?: (projectId: string) => void;
  actions: PageActions;
  /** Work's tabs and tools, shown above the list of projects. */
  work: WorkNav;
  openChat: (id: string, messageIndex?: number) => void;
  openTask?: (taskId?: string, projectId?: string) => void;
  botPage: (id: string) => void;
  /** With Spaces: opens a space, and a chat the computer just made. */
  openSpace: (id: string) => void;
  openNew: (chatId: string) => void;
  fail: (e: unknown) => void;
}) {
  // A project opens in its workspace when the computer has one; its full page is one step further (`details`).
  const workspace = !!openProjectChat;
  const [selected, setSelected] = useState(target.projectId && (target.details || !workspace) ? target.projectId : "");
  useEffect(() => {
    if (target.projectId && !target.details && workspace) openProjectChat(target.projectId);
  }, []);
  const choose = (id: string) => (workspace ? openProjectChat(id) : setSelected(id));
  const [creating, setCreating] = useState(false);
  const project = state.projects?.find((p) => p.id === selected);
  const projects = sortedProjects(state);
  const decisions = useMemo(() => inboxDecisions(state), [state.tasks, state.requests, state.team, state.remote]);
  return (
    <div className={"page work-page " + (project ? "project-page-wrap" : "projects-page")}>
      {project ? (
        <ProjectPage
          key={project.id}
          state={state}
          project={project}
          initial={target.projectId === project.id ? target.details : undefined}
          back={() => setSelected("")}
          openProjectChat={workspace ? () => openProjectChat(project.id) : undefined}
          actions={actions}
          openChat={openChat}
          openTask={openTask}
          botPage={botPage}
          openSpace={openSpace}
          openNew={openNew}
          fail={fail}
        />
      ) : (
        <>
          <WorkBar
            work={work}
            tab="Projects"
            add={{ label: "New project", run: () => setCreating(true) }}
            lede="Chats, panels and a to-do list for each piece of work."
          />
          <WorkNeeds state={state} openChat={openChat} openTask={() => work.go("Tasks")} fail={fail} />
          {!projects.length ? (
            <div className="empty-detail projects-empty">
              <BrandTrio heads={["clover", "orbit", "ripple"]} size={72} />
              <h2>Start a project</h2>
              <p>Give a piece of work a home. Add a folder to make it a coding project.</p>
              <Button variant="filled" className="lg-compact" icon={<Plus size={16} />} onClick={() => setCreating(true)}>
                New project
              </Button>
            </div>
          ) : (
            <section className="page-section project-group" aria-label="Projects">
              <h2 className="group-label">Projects · {projects.length}</h2>
              <ul className="edit-list project-list group">
                {projects.map((p) => (
                  <li key={p.id} className="link-row">
                    <ProjectRow state={state} project={p} attention={projectAttention(state, p.id, decisions)} open={() => choose(p.id)} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      {creating && (
        <NewProjectDialog
          clone={projectCapability(state, "project-clone-v1")}
          close={() => setCreating(false)}
          created={(id) => {
            setCreating(false);
            choose(id);
          }}
        />
      )}
    </div>
  );
}

function ProjectRow({ state, project: p, attention, open }: { state: State; project: Project; attention: AttentionItem[]; open: () => void }) {
  const todo = p.todos.filter((t) => !t.done).length;
  // As the project's own page counts them: an archived chat is not listed there.
  const chats = state.chats.filter((c) => c.projectId === p.id && !c.archived && !c.projectChat).length;
  const openTasks = (state.tasks ?? []).filter((t) => t.projectId === p.id && t.kind !== "epic" && t.status !== "archived" && t.status !== "done").length;
  const panels = state.panels.filter((x) => x.projectId === p.id).length;
  const blocked = attention.some((item) => item.tone === "negative");
  return (
    <button className="record-row" onClick={open}>
      <span className={"project-tile project-color " + (p.color ?? "")} aria-hidden="true">
        {p.folder ? <FolderGit2 size={16} /> : <FolderKanban size={16} />}
      </span>
      <span className="row-main">
        <span className="row-title">{p.name}</span>
        <span className="row-sub">
          {[
            p.folder ? p.folder.split(/[\\/]/).pop() : p.description?.split("\n")[0],
            plural(chats, "chat"),
            openTasks ? plural(openTasks, "open task") : "",
            plural(todo, "open to-do"),
            panels ? plural(panels, "panel") : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      {attention.length > 0 && (
        <span className={"pw-status " + (blocked ? "negative" : "needs-you")}>
          {attention.length === 1 ? attention[0].badge : attention.length + " need you"}
        </span>
      )}
      {p.lastUsed > 0 && (
        <time className="row-value" title="Last used">
          {dateLabel(p.lastUsed)}
        </time>
      )}
      <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
    </button>
  );
}

function NewProjectDialog({
  clone,
  close,
  created,
}: {
  close: () => void;
  created: (id: string) => void;
  clone: boolean;
}) {
  const [repo, setRepo] = useState("");
  const [parent, setParent] = useState("");
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="task-dialog" aria-label="New project" onCancel={close} onClose={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const data = { name: name.trim() || undefined, description: description.trim() };
            created(repo.trim() ? await api.cloneProjectRepository(repo, parent, undefined, data) : await api.createProject(data));
          } catch (err) {
            setError(clean(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="sectionhead">
          <h2>New project</h2>
          <button type="button" aria-label="Close dialog" onClick={close}>
            <X size={19} />
          </button>
        </div>
        <label className="field">
          Name
          <input required={!repo.trim()} autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          Description
          <textarea rows={3} maxLength={2000} placeholder="Optional" value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        {clone && <CloneFields {...{ repo, parent, setRepo, setParent }} />}
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="ask-actions">
          <button type="button" className="secondary" onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={busy || (!name.trim() && !repo.trim())}>
            {busy && repo ? "Cloning…" : "Create project"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export type Section = "jobs" | "overview" | "coordinator" | "tasks" | "chats" | "panels" | "todos" | "artifacts" | "access" | "changes";

function ProjectPage({
  state,
  project,
  initial,
  openProjectChat,
  back,
  actions,
  openChat,
  openTask,
  botPage,
  openSpace,
  openNew,
  fail,
}: {
  state: State;
  project: Project;
  /** The section it opens at. */
  initial?: Section;
  /** Back to the project's workspace ("project-chat-v1"). */
  openProjectChat?: () => void;
  back: () => void;
  actions: PageActions;
  openChat: (id: string, messageIndex?: number) => void;
  openTask?: (taskId?: string, projectId?: string) => void;
  botPage: (id: string) => void;
  openSpace: (id: string) => void;
  openNew: (chatId: string) => void;
  fail: (e: unknown) => void;
}) {
  // With a project chat, the chat is where work starts and this page holds the project's details: it opens on
  // its Overview. Without one (an older computer), it opens on its Jobs (src/ProjectJobs.tsx).
  const [section, setSection] = useState<Section>(initial ?? (openProjectChat ? "overview" : "jobs"));
  const [repo, setRepo] = useState(false);
  const [changedFiles, setChangedFiles] = useState<number | null>(null);
  const [artifactsPreview, setArtifactsPreview] = useState<Artifact[]>();
  const chats = state.chats.filter((c) => c.projectId === project.id && !c.archived && !c.projectChat).sort((a, b) => b.time - a.time);
  const panels = state.panels.filter((p) => p.projectId === project.id);
  const projectTasks = (state.tasks ?? []).filter((t) => t.projectId === project.id && t.status !== "archived");
  const open = project.todos.filter((t) => !t.done).length;
  const allowed = state.bots.filter((b) => canUseProject(state, b, project)).length;
  // With Spaces, Panels becomes "Spaces and panels": the attached spaces, then the single panels.
  const spaces = hasSpaces(state);
  const attached = spaces ? (state.spaces ?? []).filter((s) => s.projectId === project.id).length : 0;
  // Changes shows only for a folder that is a git repository.
  useEffect(() => {
    setRepo(false);
    setChangedFiles(null);
    if (!project.folder) return;
    let live = true;
    api
      .projectChanges(project.id)
      .then((c) => {
        if (!live) return;
        setRepo(c.repo || (project.folders?.length ?? 0) > 1);
        setChangedFiles(c.repo ? c.files.length : null);
      })
      .catch(() => {
        if (live && (project.folders?.length ?? 0) > 1) setRepo(true);
      });
    return () => {
      live = false;
    };
  }, [project.id, project.folder, project.folders?.length]);
  const artifactIds = (project.artifacts ?? []).join("\n");
  useEffect(() => {
    if (!hasProjectArtifacts(state) || !(project.artifacts?.length)) {
      setArtifactsPreview(undefined);
      return;
    }
    let live = true;
    api
      .projectArtifacts(project.id)
      .then((ans) => live && setArtifactsPreview(ans.items))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [project.id, artifactIds, state.artifacts?.revision]);
  useEffect(() => {
    if (section === "changes" && !repo) setSection("overview");
  }, [repo]);
  // The same sections, in the same order and by the same names, as the phone app's project page.
  // Overview (the name, the description and the folder) and Changes are the computer's own.
  // The coordinator ("project-coordinator-v1"): its setting is a section here, and it replaces the jobs composer.
  const coordinated = !!openProjectChat && hasCoordinator(state);
  const working = projectJobs(state, project.id).filter((c) => ["working", "setting-up", "needs-you"].includes(jobStage(state, c))).length;
  const menu: [Section, string, typeof Info, string][] = [
    // With a project chat, the jobs box steps back: worktree jobs stay here until the coordinator starts them (phase 2).
    ...(openProjectChat ? [] : ([["jobs", "Jobs", Rocket, working ? String(working) : ""]] as [Section, string, typeof Info, string][])),
    ["overview", "Overview", Info, ""],
    ...(coordinated ? ([["coordinator", "Coordinator", Sparkles, project.coordinator ? "On" : ""]] as [Section, string, typeof Info, string][]) : []),
    ["tasks", "Tasks & Epics", CheckSquare, projectTasks.length ? String(projectTasks.length) : ""],
    ["todos", "To-do", ListTodo, open ? String(open) : ""],
    ["chats", "Chats", MessagesSquare, chats.length ? String(chats.length) : ""],
    ...(hasProjectArtifacts(state) ? ([["artifacts", "Artifacts", Paperclip, project.artifacts?.length ? String(project.artifacts.length) : ""]] as [Section, string, typeof Info, string][]) : []),
    ["panels", spaces ? "Spaces and panels" : "Panels", LayoutDashboard, panels.length + attached ? String(panels.length + attached) : ""],
    ["access", "Access", ShieldCheck, globalAccess(state) ? "All" : allowed + "/" + state.bots.length],
    ...(repo ? ([["changes", "Changes", GitCompareArrows, ""]] as [Section, string, typeof Info, string][]) : []),
    ...(openProjectChat ? ([["jobs", coordinated ? "Worktree threads" : "Worktree jobs", Rocket, working ? String(working) : ""]] as [Section, string, typeof Info, string][]) : []),
  ];
  return (
    <div className="project-page page-section">
      <div className="work-back">
        <button type="button" className="link-button" onClick={openProjectChat ?? back}>
          <ChevronLeft size={16} aria-hidden="true" />
          {openProjectChat ? "Project chat" : "All projects"}
        </button>
      </div>
      <header className="page-head project-head">
        <span className={"project-tile large project-color " + (project.color ?? "")} aria-hidden="true">
          {project.folder ? <FolderGit2 size={24} /> : <FolderKanban size={24} />}
        </span>
        <div className="page-heading">
          <h1 className="page-title">{project.name}</h1>
          {project.folder && (
            <small className="project-meta">
              <span title={project.folder}>{project.folder}</span>
            </small>
          )}
          {project.description && <p className="page-sub project-desc">{project.description.split("\n")[0]}</p>}
        </div>
      </header>
      <div className="project-layout">
        <nav className="project-menu" aria-label="Project sections">
          {menu.map(([id, label, Icon, count]) => (
            <button key={id} aria-current={section === id ? "page" : undefined} onClick={() => setSection(id)}>
              <Icon size={16} />
              <span>{label}</span>
              {count && <small>{count}</small>}
            </button>
          ))}
        </nav>
        <div className="project-section">
          {section === "jobs" && <ProjectJobs key={project.id} state={state} project={project} openChat={openChat} manageAccess={() => setSection("access")} fail={fail} composer={!coordinated} />}
          {section === "coordinator" && coordinated && (
            <Card
              title="Coordinator"
              note="The coordinator answers in the project chat when you pick no other agent. It starts threads, files tasks, keeps the Brief, and reports back. It asks you before anything that can't be undone, such as a merge or a push."
            >
              <CoordinatorSettings state={state} project={project} />
            </Card>
          )}
          {section === "coordinator" && hasPipelines(state) && (
            <Card
              title="Pipeline"
              note="A pipeline moves each new task in this project through its stages, each with a gate: a person's approval, reviewers, checks, or a merge. An epic can pick its own."
            >
              <ProjectPipelineSettings state={state} project={project} fail={fail} />
            </Card>
          )}
          {section === "tasks" && <ProjectTasks state={state} project={project} openTask={openTask} fail={fail} />}
          {section === "overview" && (
            <Overview
              key={project.id}
              state={state}
              project={project}
              repo={repo}
              changedFiles={changedFiles}
              artifacts={artifactsPreview}
              selectSection={setSection}
              openChat={openChat}
              deleted={back}
              fail={fail}
            />
          )}
          {section === "chats" && <ProjectChats state={state} project={project} chats={chats} actions={actions} openChat={openChat} botPage={botPage} />}
          {section === "panels" && !spaces && <ProjectPanels state={state} panels={panels} />}
          {section === "panels" && spaces && (
            <ProjectSpaces
              state={state}
              project={project}
              panels={(panels.length > 0 || !attached) && <ProjectPanels state={state} panels={panels} />}
              openSpace={openSpace}
              openNew={openNew}
              fail={fail}
            />
          )}
          {section === "todos" && <TodoList project={project} fail={fail} />}
          {section === "artifacts" && <ProjectArtifacts state={state} project={project} openChat={openChat} />}
          {section === "access" && <ProjectAccess state={state} project={project} botPage={botPage} fail={fail} />}
          {section === "changes" && repo && (
            <ProjectChanges key={project.id} state={state} projectId={project.id} close={() => setSection("overview")} />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A section of a project's page as the phone draws it: an uppercase label with its action at the
 * right, a card, and a quiet note under it. `rows` makes the card's lists run edge to edge.
 */
function Card({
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

function OverviewIndexRow({
  row,
  onClick,
}: {
  row: DesktopIndexRow;
  onClick: () => void;
}) {
  const icons: Record<DesktopIndexRowKey, { icon: typeof Zap; cls: string }> = {
    jobs: { icon: Zap, cls: "amber" },
    todos: { icon: ListTodo, cls: "green" },
    chats: { icon: MessagesSquare, cls: "blue" },
    artifacts: { icon: Paperclip, cls: "coral" },
    panels: { icon: LayoutDashboard, cls: "teal" },
    changes: { icon: GitCompareArrows, cls: "gray" },
    access: { icon: Users, cls: "gray" },
    folders: { icon: FolderOpen, cls: "gray" },
  };
  const { icon: Icon, cls } = icons[row.key];
  return (
    <button type="button" className="record-row project-index-row" onClick={onClick}>
      <span className={"project-index-tile project-color " + cls} aria-hidden="true">
        <Icon size={16} />
      </span>
      <span className="row-main">
        <span className="row-title">{row.title}</span>
        {row.subtitle && <span className="row-sub">{row.subtitle}</span>}
      </span>
      {row.badge ? (
        <span className={"project-index-badge " + row.badge.tone}>{row.badge.label}</span>
      ) : (
        row.count !== undefined && <span className="row-value">{row.count}</span>
      )}
      <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
    </button>
  );
}

function Overview({
  state,
  project,
  repo: isGitRepo,
  changedFiles,
  artifacts,
  selectSection,
  openChat,
  deleted,
  fail,
}: {
  state: State;
  project: Project;
  repo: boolean;
  changedFiles: number | null;
  artifacts?: Artifact[];
  selectSection: (section: Section) => void;
  openChat: (id: string, messageIndex?: number) => void;
  deleted: () => void;
  fail: (e: unknown) => void;
}) {
  const initial = useMemo(
    () => ({ name: project.name, description: project.description ?? "", color: project.color ?? "" }),
    [project.name, project.description, project.color],
  );
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [repo, setRepo] = useState("");
  const [parent, setParent] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [cloning, setCloning] = useState(false);
  const foldersRef = useRef<HTMLDivElement>(null);
  const dialogs = useAsk();
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(() => {
    if (!dirty) setDraft(initial);
  }, [initial]);
  const chats = state.chats.filter((c) => c.projectId === project.id && !c.projectChat).length;

  const index = useMemo(
    () =>
      buildDesktopProjectIndex({
        state,
        project,
        artifacts,
        changedFiles,
        features: {
          jobs: true,
          artifacts: hasProjectArtifacts(state),
          spaces: hasSpaces(state),
          changes: isGitRepo,
        },
      }),
    [state, project, artifacts, changedFiles, isGitRepo],
  );
  const recentChat = index.recentChat;
  const recentBot = recentChat ? state.bots.find((b) => b.id === recentChat.botId) : undefined;

  async function save() {
    setBusy(true);
    setError("");
    try {
      await api.updateProject(project.id, {
        name: draft.name.trim(),
        description: draft.description.trim(),
        color: (draft.color || null) as ProjectColor | null,
      });
      setSaved(true);
    } catch (e) {
      setError(clean(e));
    } finally {
      setBusy(false);
    }
  }
  const run = (p: Promise<unknown>) => void p.catch((e) => setError(clean(e)));
  const handleRowClick = (row: DesktopIndexRow) => {
    if (row.key === "folders") {
      foldersRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    selectSection(row.target);
  };
  return (
    <div className="record-detail">
      {recentChat && (
        <Card title="Pick up where you left off" label="overview-recent" rows>
          <ul className="edit-list project-index-list">
            <li className="link-row">
              <button type="button" className="record-row project-index-row" onClick={() => openChat(recentChat.id)}>
                {recentBot && <BotAvatar bot={recentBot} size={32} />}
                <span className="row-main">
                  <span className="row-title">{recentChat.title || recentBot?.name || "Chat"}</span>
                  <span className="row-sub">
                    {[recentBot?.name, shortTime(recentChat.time)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
              </button>
            </li>
          </ul>
        </Card>
      )}

      <Card title="Work" label="overview-work" rows>
        <ul className="edit-list project-index-list">
          {index.work.map((row) => (
            <li key={row.key} className="link-row">
              <OverviewIndexRow row={row} onClick={() => handleRowClick(row)} />
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Files and views" label="overview-files" rows>
        <ul className="edit-list project-index-list">
          {index.files.map((row) => (
            <li key={row.key} className="link-row">
              <OverviewIndexRow row={row} onClick={() => handleRowClick(row)} />
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Settings" label="overview-settings" rows>
        <ul className="edit-list project-index-list">
          {index.settings.map((row) => (
            <li key={row.key} className="link-row">
              <OverviewIndexRow row={row} onClick={() => handleRowClick(row)} />
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Details" label="overview-details">
        <div className="field-grid">
          <label className="field">
            Name
            <input required maxLength={60} value={draft.name} onChange={(e) => (setSaved(false), setDraft({ ...draft, name: e.target.value }))} />
          </label>
          <label className="field wide">
            Description
            <textarea
              rows={3}
              maxLength={2000}
              placeholder="What this project is for"
              value={draft.description}
              onChange={(e) => (setSaved(false), setDraft({ ...draft, description: e.target.value }))}
            />
          </label>
          <div className="field wide">
            <span id="project-color-label">Color</span>
            <div className="swatches" role="radiogroup" aria-labelledby="project-color-label">
              {COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={draft.color === c}
                  aria-label={c[0].toUpperCase() + c.slice(1)}
                  className={"swatch " + c}
                  onClick={() => (setSaved(false), setDraft({ ...draft, color: draft.color === c ? "" : c }))}
                />
              ))}
            </div>
          </div>
        </div>
        {(dirty || saved || error) && (
          <div className="savebar inline">
            <small role={error ? "alert" : "status"} className={error ? "field-error" : ""}>
              {error || (saved && !dirty ? "Saved" : "Unsaved changes")}
            </small>
            {dirty && (
              <button className="secondary" onClick={() => setDraft(initial)}>
                Discard
              </button>
            )}
            <button className="primary" disabled={!dirty || busy || !draft.name.trim()} onClick={() => void save()}>
              Save changes
            </button>
          </div>
        )}
      </Card>
      <div ref={foldersRef}>
        <Card title={projectCapability(state, "project-folders-v1") ? "Folders" : "Folder"}>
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
        </Card>
      </div>
      <Card title="Delete project" note={(chats === 1 ? "Its chat stays" : chats ? "Its " + chats + " chats stay" : "Nothing in Chats changes") + (chats ? " in Chats, outside any project." : ".") + " Its to-do list is deleted."}>
        <div className="actionrow">
          <button
            className="danger"
            onClick={async () => {
              const ok = await dialogs.ask({
                title: "Delete “" + project.name + "”?",
                body: "Chats and panels stay, outside any project. The to-do list is deleted. Nothing in the folder is touched.",
                confirm: "Delete project",
                danger: true,
              });
              if (!ok) return;
              try {
                await api.removeProject(project.id);
                deleted();
              } catch (e) {
                fail(e);
              }
            }}
          >
            <Trash2 size={15} /> Delete project…
          </button>
        </div>
      </Card>
      {dialogs.node}
    </div>
  );
}

function ProjectChats({
  state,
  project,
  chats,
  actions,
  openChat,
  botPage,
}: {
  state: State;
  project: Project;
  chats: State["chats"];
  /** For each chat's row menu: pin, rename, archive, "Remove from project" and delete. */
  actions: PageActions;
  openChat: (id: string, messageIndex?: number) => void;
  botPage: (id: string) => void;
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
        note={chats.length ? plural(chats.length, "chat") : "No chats in this project yet"}
        action={
          <>
            <button type="button" className="secondary" disabled={!chatsToAdd(state, project).length} onClick={() => setAdding(true)}>
              <Plus size={14} /> Add a chat…
            </button>
            {/* The usual New chat dialog, with this project picked: the bot's own settings decide what it may do. */}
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

function ProjectPanels({ state, panels }: { state: State; panels: State["panels"] }) {
  if (!panels.length)
    return (
      <div className="empty-detail">
        <BrandBot head="mallow" size={56} />
        <h2>No panels yet</h2>
        <p>Ask a bot in one of this project's chats for a Today panel.</p>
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

function TodoList({ project, fail }: { project: Project; fail: (e: unknown) => void }) {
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

function ProjectAccess({ state, project, botPage, fail }: { state: State; project: Project; botPage: (id: string) => void; fail: (e: unknown) => void }) {
  const everyone = globalAccess(state);
  return (
    <div className="record-detail">
      <Card
        title="Access"
        rows
        note={
          everyone
            ? "All bots can use every project. Choose per bot in Settings › Access."
            : "Bots with access can chat in this project and keep its to-do list."
        }
      >
        <ul className="edit-list access-list" aria-label="Bots with access">
          {state.bots.map((b) => {
            const via = accessVia(state, b, project);
            const reason =
              via === "everyone"
                ? "All bots have access"
                : via === "all"
                  ? "Has all projects"
                  : via === "project"
                    ? "Granted for this project"
                    : "No access";
            const locked = via === "everyone" || via === "all";
            return (
              <li key={b.id}>
                <input
                  type="checkbox"
                  aria-label={"Let " + b.name + " use this project"}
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

function ProjectTasks({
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
            placeholder={kind === "epic" ? "Create an epic in this project" : "Create a task in this project"}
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
            <select aria-label="Add existing task or epic to this project" value={attachId} onChange={(e) => setAttachId(e.target.value)}>
              <option value="">Link an existing unassigned task or epic…</option>
              {unassigned.map((t) => (
                <option key={t.id} value={t.id}>
                  {(t.kind === "epic" ? "[Epic] " : "") + t.title}
                </option>
              ))}
            </select>
            <button type="button" className="secondary" disabled={busy || !attachId} onClick={() => void attachExisting()}>
              Link to project
            </button>
          </div>
        )}
      </Card>

      {epics.length > 0 && (
        <Card title="Epics" rows>
          <ul className="edit-list" aria-label="Project epics">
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

      <Card title="Tasks" rows note={!tasks.length ? "No tasks linked to this project yet." : undefined}>
        {tasks.length > 0 && (
          <ul className="edit-list" aria-label="Project tasks">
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
