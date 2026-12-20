// Desktop Studio project workspace ("project-chat-v1"): real project canvas (Plan, Threads, Tasks,
// Notebook for owners, Files, Activity) beside the always-mounted project ChatView + composer dock (responsive drawer on narrow widths).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FileText,
  Files,
  FolderGit2,
  FolderKanban,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  KanbanSquare,
  Layers,
  LayoutDashboard,
  ListChecks,
  ListTodo,
  MessageSquareText,
  MessagesSquare,
  NotebookText,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Plus,
  Rocket,
  Settings2,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import { chatActiveStatus, folderLabel } from "./projectLogic";
import {
  STUDIO_TABS,
  TASK_STATUS_LABEL,
  projectActivity,
  projectAttention,
  projectDockLabel,
  projectMembers,
  projectTasksSummary,
  projectThreads,
  gateReasonLabel,
  taskCounts,
  type ProjectThread,
  type StudioTab,
  type StudioTaskFilter,
  type StudioTaskStatus,
} from "./projectWorkspaceLogic";
import { useWorkDecisions } from "./useInboxDay";
import { BriefCard, hasCoordinator } from "./ProjectCoordinator";
import { ProjectArtifacts, hasProjectArtifacts } from "./ProjectExtras";
import { FactorySummary } from "./TaskFactory";
import { dateLabel, shortTime } from "./Pages";
import { hasSpaces, spaceLine, spaceName } from "./spaces";
import { memberTeam } from "./teamAccess";
import { findPipeline, stageOf } from "./shared/taskPipelines";
import { actorDisplayName, effectiveAssignee, type PersonOption } from "./shared/taskViews";
import type { TaskFilter } from "./shared/taskFactory";
import { THREAD_FILTERS, type ThreadFilter } from "./shared/projectCoordinator";
import type { Artifact, Bot, BotTask, Chat, Project, ProjectChanges as RepoChanges, State } from "./types";
import { isMarkdownFile, isPdfFile } from "./shared/htmlFile";
import { openMarkdown } from "./markdownSession";
import { openPdf, pdfHost } from "./pdfSession";
import { StudioDivider } from "./desk/StudioDivider";
import ProjectNotebook from "./ProjectNotebook";
import { notebookAccess } from "./notebookAccess";
import "./project-workspace.css";

const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
const STUDIO_DRAWER_WIDTH = 900;

export type ProjectDetailsSection = "overview" | "tasks" | "chats" | "todos" | "artifacts" | "panels" | "changes" | "access" | "jobs" | "coordinator";

export type ProjectWorkspaceProps = {
  state: State;
  project: Project;
  chat: Chat;
  /** Mounted ChatView + composer for `chat`; stays mounted across tab switches and chat dock toggles. */
  children: ReactNode;
  openChat: (id: string) => void;
  openProjectChat: () => void;
  newThread?: () => void;
  details: (section?: ProjectDetailsSection) => void;
  openTasks: (taskId?: string, filter?: TaskFilter) => void;
  openProject: (projectId: string) => void;
  onVisibleChat: (id: string | undefined) => void;
  /** Opens a wiki page in the Wiki (to edit a project page from the Notebook). */
  openWiki?: (path: string) => void;
};

const TAB_ICONS: Record<StudioTab, typeof BookOpen> = {
  plan: BookOpen,
  threads: MessageSquareText,
  tasks: ListChecks,
  notebook: NotebookText,
  files: Files,
  activity: Activity,
};

export default function ProjectWorkspace({
  state,
  project,
  chat,
  children,
  openChat,
  openProjectChat,
  newThread,
  details,
  openTasks,
  openProject,
  onVisibleChat,
  openWiki,
}: ProjectWorkspaceProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1280));
  const narrow = width <= STUDIO_DRAWER_WIDTH;

  const [tab, selectTab] = useState<StudioTab>("plan");
  const [desktopChatOpen, setDesktopChatOpen] = useState(true);
  const [drawerChatOpen, setDrawerChatOpen] = useState(false);
  const [threadFilter, setThreadFilter] = useState<ThreadFilter>("all");
  const [taskFilter, setTaskFilter] = useState<StudioTaskFilter>("all");
  const [activityLimit, setActivityLimit] = useState(30);
  const [newTodo, setNewTodo] = useState("");
  const [addingTodo, setAddingTodo] = useState(false);
  const [menu, setMenu] = useState<"" | "projects" | "more">("");
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [repoChanges, setRepoChanges] = useState<RepoChanges | null>(null);
  const [error, setError] = useState("");

  const canEdit = !memberTeam(state) && state.remote?.using?.member !== true;
  const people = useMemo<PersonOption[]>(() => {
    const raw = state.team?.people;
    if (Array.isArray(raw) && raw.length) return raw;
    return [{ id: "owner", name: "You" }, ...(state.team && "members" in state.team ? state.team.members.map((m) => ({ id: m.id, name: m.name })) : [])];
  }, [state.team]);
  const coordinated = hasCoordinator(state);
  const hasArtifactsCap = hasProjectArtifacts(state);
  const spacesOn = hasSpaces(state);
  const notebook = useMemo(() => notebookAccess(state, project), [state.remote, state.team, project.id, project.hostId]);
  const tabs = useMemo(() => STUDIO_TABS.filter((t) => t.id !== "notebook" || notebook.visible), [notebook.visible]);
  useEffect(() => {
    if (tab === "notebook" && !notebook.visible) selectTab("plan");
  }, [tab, notebook.visible]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => el.clientWidth > 0 && setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const chatVisible = narrow ? drawerChatOpen : desktopChatOpen;
  useEffect(() => {
    if (!chatVisible) return;
    onVisibleChat(chat.id);
    return () => onVisibleChat(undefined);
  }, [chatVisible, chat.id, onVisibleChat]);
  const setChatVisible = useCallback((next: boolean) => (narrow ? setDrawerChatOpen(next) : setDesktopChatOpen(next)), [narrow]);
  const openInDock = (id: string) => { setChatVisible(true); openChat(id); };
  const openOwnInDock = () => { setChatVisible(true); openProjectChat(); };

  useEffect(() => {
    if (!narrow || !chatVisible || menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open], .context-details, .slash-menu, .side-pane.drawer")) return;
      e.preventDefault();
      setChatVisible(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow, chatVisible, menu, setChatVisible]);

  const artifactKey = (project.artifacts ?? []).join("\n");
  useEffect(() => {
    if (!hasArtifactsCap || !project.artifacts?.length) return setArtifacts([]);
    let live = true;
    window.botkins.projectArtifacts(project.id).then((r) => live && setArtifacts(r.items), (e) => live && setError(clean(e)));
    return () => { live = false; };
  }, [project.id, artifactKey, hasArtifactsCap, state.artifacts?.revision]);

  useEffect(() => {
    setRepoChanges(null);
    if (!project.folder) return;
    let live = true;
    window.botkins.projectChanges(project.id).then((r) => live && setRepoChanges(r), (e) => live && setError(clean(e)));
    return () => { live = false; };
  }, [project.id, project.folder]);

  const projects = useMemo(() => [...(state.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })), [state.projects]);
  const { decisions, requests } = useWorkDecisions(state);
  const activityState = { ...state, requests };
  const { own, groups, counts: shown } = useMemo(() => projectThreads(activityState, project.id, threadFilter), [activityState, project.id, threadFilter]);
  const coordinator = coordinated && project.coordinator ? state.bots.find((b) => b.id === project.coordinator!.botId) : undefined;
  const members = useMemo(() => projectMembers(state, project), [state.bots, state.settings, project.id, project.coordinator]);
  const counts = useMemo(() => taskCounts(state.tasks ?? [], project.id), [state.tasks, project.id]);
  const taskSummary = useMemo(() => projectTasksSummary(state.tasks ?? [], project.id, taskFilter), [state.tasks, project.id, taskFilter]);
  const pipeline = useMemo(() => findPipeline(state.workflows, project.defaultPipelineId), [state.workflows, project.defaultPipelineId]);
  const attention = useMemo(() => projectAttention(state, project.id, decisions), [state.chats, state.bots, decisions, project.id]);
  const activity = useMemo(() => tab === "activity" ? projectActivity(state, project, activityLimit) : undefined, [tab, state.chats, state.bots, state.runs, state.tasks, project.id, project.todos, project.brief, activityLimit]);
  const attachedSpaces = useMemo(() => (spacesOn ? (state.spaces ?? []).filter((s) => s.projectId === project.id) : []), [spacesOn, state.spaces, project.id]);
  const projectPanels = useMemo(() => (state.panels ?? []).filter((p) => p.projectId === project.id), [state.panels, project.id]);

  const ownStatus = own ? chatActiveStatus(activityState, own.id) : null;
  const currentStatus = chatActiveStatus(activityState, chat.id);
  const dock = useMemo(() => projectDockLabel(chat, state.bots, coordinated ? project.coordinator?.botId : undefined), [chat, state.bots, coordinated, project.coordinator?.botId]);
  const folders = project.folders?.length ? project.folders : project.folder ? [project.folder] : [];
  const openTodos = project.todos.filter((t) => !t.done);
  const doneTodos = project.todos.filter((t) => t.done);
  const viewsCount = attachedSpaces.length + projectPanels.length;
  const filesCount = (artifacts.length || project.artifacts?.length || 0) + viewsCount;

  const switchProject = (id: string) => {
    setMenu("");
    if (id === project.id) return;
    openProject(id);
  };

  const addTodoNow = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = newTodo.trim();
    if (!text || addingTodo || !canEdit) return;
    setAddingTodo(true);
    try { await window.botkins.addTodo(project.id, text); setNewTodo(""); setError(""); } catch (err) { setError(clean(err)); } finally { setAddingTodo(false); }
  };

  const openArtifact = (item: Artifact) => {
    const api = window.botkins;
    // Markdown and PDFs open in the app's reader and editor, the same as from a chat.
    if (isMarkdownFile(item)) return openMarkdown(item, false);
    if (isPdfFile(item)) return openPdf({ item, local: false, host: pdfHost(state) });
    const work = item.url ? api.openLink(item.url) : state.remote?.using || item.id.startsWith("rh~") ? api.artifactCopy(item.id, "open") : api.openChatPath(item.path, "open");
    void work.then(() => setError(""), (e) => setError(clean(e)));
  };

  const onTabKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.id === tab);
    const next = e.key === "ArrowRight" ? (i + 1) % tabs.length : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    selectTab(tabs[next].id);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const laneTone = (s: StudioTaskStatus) => (s === "blocked" ? "negative" : s === "review" ? "warning" : s === "working" ? "accent" : s === "done" ? "positive" : "neutral");

  return (
    <div ref={rootRef} className={"chat-with-list project-workspace studio-workspace" + (narrow ? " is-narrow" : "")}>
      <div className="studio-bar">
        <div className="studio-bar-left">
          <StudioMenu
            open={menu === "projects"}
            close={() => setMenu("")}
            align="left"
            label="Switch project"
            trigger={
              <button type="button" className="studio-project-btn" aria-haspopup="menu" aria-expanded={menu === "projects"} onClick={() => setMenu(menu === "projects" ? "" : "projects")}>
                <span className={"pw-dot project-color " + (project.color ?? "")} aria-hidden="true" />
                <span className="studio-project-title">{project.name}</span>
                <ChevronDown size={14} className="studio-muted-icon" aria-hidden="true" />
              </button>
            }
          >
            {projects.length > 1 && (
              <div className="studio-menu-group">
                {projects.map((p) => (
                  <button key={p.id} type="button" role="menuitemradio" aria-checked={p.id === project.id} className={"studio-menu-item" + (p.id === project.id ? " current" : "")} onClick={() => switchProject(p.id)}>
                    <span className={"pw-dot project-color " + (p.color ?? "")} aria-hidden="true" />
                    <span className="studio-menu-main">{p.name}</span>
                    {p.id === project.id && <Check size={14} aria-hidden="true" />}
                  </button>
                ))}
              </div>
            )}
            <div className="studio-menu-group">
              <button type="button" role="menuitem" className="studio-menu-item" onClick={() => { setMenu(""); details("overview"); }}>
                <Settings2 size={15} aria-hidden="true" />
                <span>Project settings &amp; details</span>
              </button>
            </div>
          </StudioMenu>
        </div>

        <nav className="studio-tabs-nav" aria-label="Project sections">
          <div className="studio-tabs" role="tablist" aria-label="Project sections" onKeyDown={onTabKey}>
            {tabs.map(({ id, label }) => {
              const Icon = TAB_ICONS[id];
              const active = tab === id;
              const badge = id === "threads" ? shown.all : id === "tasks" ? taskSummary.openCount : id === "files" ? filesCount : 0;
              const alert = (id === "threads" && attention.some((a) => a.kind === "thread")) || (id === "tasks" && attention.some((a) => a.kind === "task"));
              return (
                <button key={id} id={"studio-tab-" + id} type="button" role="tab" aria-selected={active} aria-controls={"studio-panel-" + id} tabIndex={active ? 0 : -1} className={"studio-tab" + (active ? " active" : "")} onClick={() => selectTab(id)}>
                  <Icon size={15} strokeWidth={2} aria-hidden="true" />
                  <span>{label}</span>
                  {badge > 0 && <span className={"studio-tab-count" + (alert ? " alert" : "")} aria-hidden="true">{badge}</span>}
                </button>
              );
            })}
          </div>
        </nav>

        <div className="studio-bar-right">
          {newThread && (
            <button type="button" className="studio-tool-btn" aria-label="New thread" title="New thread" onClick={newThread}>
              <Plus size={16} strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}
          <button ref={toggleRef} type="button" className={"studio-chat-toggle" + (chatVisible ? " active" : "")} aria-pressed={chatVisible} aria-label={chatVisible ? "Hide project chat" : "Show project chat"} onClick={() => setChatVisible(!chatVisible)}>
            {chatVisible ? <PanelRightClose size={16} aria-hidden="true" /> : <PanelRightOpen size={16} aria-hidden="true" />}
            <span className="studio-chat-toggle-label">Chat</span>
            {!chatVisible && (currentStatus || ownStatus) && <span className={"studio-dot-signal " + (currentStatus ?? ownStatus)} aria-hidden="true" />}
          </button>
          <StudioMenu
            open={menu === "more"}
            close={() => setMenu("")}
            align="right"
            label="Project options"
            trigger={
              <button type="button" className="studio-tool-btn" aria-haspopup="menu" aria-expanded={menu === "more"} aria-label="Project options" title="Project options" onClick={() => setMenu(menu === "more" ? "" : "more")}>
                <Ellipsis size={17} aria-hidden="true" />
              </button>
            }
          >
            <div className="studio-menu-group">
              <MenuItem icon={Settings2} label="Overview & settings" onClick={() => { setMenu(""); details("overview"); }} />
              {coordinated && <MenuItem icon={Sparkles} label="Coordinator & pipeline" onClick={() => { setMenu(""); details("coordinator"); }} />}
              <MenuItem icon={ShieldCheck} label="Agent access" onClick={() => { setMenu(""); details("access"); }} />
            </div>
            <div className="studio-menu-group">
              <MenuItem icon={ListTodo} label="All to-dos" onClick={() => { setMenu(""); details("todos"); }} />
              <MenuItem icon={MessagesSquare} label="Manage chats" onClick={() => { setMenu(""); details("chats"); }} />
              <MenuItem icon={KanbanSquare} label="Open Tasks board" onClick={() => { setMenu(""); openTasks(); }} />
              {hasArtifactsCap && <MenuItem icon={Paperclip} label="Artifacts" onClick={() => { setMenu(""); details("artifacts"); }} />}
              <MenuItem icon={LayoutDashboard} label={spacesOn ? "Spaces & panels" : "Panels"} onClick={() => { setMenu(""); details("panels"); }} />
              {project.folder && <MenuItem icon={GitCompareArrows} label="Repo changes" onClick={() => { setMenu(""); details("changes"); }} />}
              {project.folder && <MenuItem icon={Rocket} label={coordinated ? "Worktree threads" : "Worktree jobs"} onClick={() => { setMenu(""); details("jobs"); }} />}
            </div>
          </StudioMenu>
        </div>
      </div>

      <div className={"studio-body" + (chatVisible && !narrow ? " split" : "")}>
        <div className="studio-stage" id={"studio-panel-" + tab} role="tabpanel" aria-labelledby={"studio-tab-" + tab}>
          {error && (
            <div className="studio-inline-error" role="alert">
              <span>{error}</span>
              <button type="button" className="pw-icon small" aria-label="Dismiss error" onClick={() => setError("")}><X size={14} /></button>
            </div>
          )}

          {/* Keep the brief editor and unsaved text local to this project across tab switches. */}
          <div className="studio-scroll" hidden={tab !== "plan"}>
              <div className="studio-paper">
                <div className="studio-doc-head">
                  <div className="studio-doc-title-row">
                    <div className="studio-doc-title-main">
                      <span className={"studio-doc-mark project-color " + (project.color ?? "")} aria-hidden="true">
                        {project.folder ? <FolderGit2 size={19} /> : <FolderKanban size={19} />}
                      </span>
                      <h1>{project.name}</h1>
                    </div>
                    <div className="studio-doc-tools">
                      {members.length > 0 && (
                        <button type="button" className="studio-team-stack" title="Manage agent access" aria-label={plural(members.length, "agent") + " with access"} onClick={() => details("access")}>
                          {members.slice(0, 4).map((b) => <span key={b.id} className="studio-team-face"><BotAvatar bot={b} size={24} animated={false} /></span>)}
                          {members.length > 4 && <span className="studio-team-more">+{members.length - 4}</span>}
                        </button>
                      )}
                      <button type="button" className="pw-icon small" aria-label="Project settings" title="Project settings" onClick={() => details("overview")}>
                        <Settings2 size={15} />
                      </button>
                    </div>
                  </div>
                  {project.description ? (
                    <p className="studio-doc-desc">{project.description}</p>
                  ) : (
                    <button type="button" className="studio-link-quiet" onClick={() => details("overview")}>Add a description…</button>
                  )}
                  <div className="studio-meta-strip">
                    {coordinated && (
                      <button type="button" className="studio-meta-chip" onClick={() => details("coordinator")}>
                        {coordinator ? <BotAvatar bot={coordinator} size={17} animated={false} /> : <Sparkles size={13} aria-hidden="true" />}
                        <span>{coordinator ? coordinator.name + " coordinates" : "Choose a coordinator"}</span>
                      </button>
                    )}
                    {folders.length > 0 && (
                      <button type="button" className="studio-meta-chip pw-mono" title={folders[0]} onClick={() => details(repoChanges?.repo ? "changes" : "overview")}>
                        <FolderGit2 size={13} aria-hidden="true" />
                        <span>{folderLabel(folders[0])}</span>
                        {repoChanges?.repo && repoChanges.branch && <span className="pw-muted">· {repoChanges.branch}</span>}
                        {repoChanges?.repo && repoChanges.files.length > 0 && <span className="pw-status needs-you">{repoChanges.files.length} changed</span>}
                      </button>
                    )}
                    <button type="button" className="studio-meta-chip" onClick={() => selectTab("tasks")}>
                      <ListChecks size={13} aria-hidden="true" />
                      <span>{taskSummary.openCount ? plural(taskSummary.openCount, "open task") : counts.total ? "All tasks done" : "No tasks"}</span>
                    </button>
                    {project.lastUsed > 0 && <span className="studio-meta-time">Active {shortTime(project.lastUsed)}</span>}
                  </div>
                </div>

                {attention.length > 0 && (
                  <section className="studio-section" aria-labelledby="studio-attn">
                    <div className="studio-section-head">
                      <h2 id="studio-attn">Needs your attention</h2>
                      <span className="pw-status needs-you">{attention.length}</span>
                    </div>
                    <ul className="studio-attention-list">
                      {attention.map((item) => {
                        const b = item.botId ? state.bots.find((x) => x.id === item.botId) : undefined;
                        return (
                          <li key={item.id}>
                            <button type="button" className={"studio-attention-row " + item.tone} onClick={() => (item.chatId ? openInDock(item.chatId) : item.taskId && openTasks(item.taskId))}>
                              {b ? <BotAvatar bot={b} size={26} animated={false} /> : <CheckSquare size={16} aria-hidden="true" />}
                              <span className="studio-row-main"><strong>{item.title}</strong><small>{item.subtitle}</small></span>
                              <span className={"pw-status " + (item.tone === "negative" ? "negative" : "needs-you")}>{item.badge}</span>
                              <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}

                {coordinated && (
                  <section className="studio-section studio-brief-wrap" aria-label="Project brief">
                    <BriefCard state={state} project={project} />
                  </section>
                )}

                <section className="studio-section" aria-labelledby="studio-todos">
                  <div className="studio-section-head">
                    <h2 id="studio-todos">To-dos</h2>
                    <span className="pw-muted studio-sub">{openTodos.length ? openTodos.length + " open" : doneTodos.length ? "All done" : "None yet"}</span>
                    <button type="button" className="studio-link-btn" onClick={() => details("todos")}>Manage <ChevronRight size={14} aria-hidden="true" /></button>
                  </div>
                  {canEdit && (
                    <form className="studio-todo-add" onSubmit={(e) => void addTodoNow(e)}>
                      <input aria-label="Add a to-do" placeholder="Add a to-do…" maxLength={500} value={newTodo} onChange={(e) => setNewTodo(e.target.value)} />
                      <button type="submit" className="studio-pill-btn" disabled={addingTodo || !newTodo.trim()}><Plus size={14} aria-hidden="true" />Add</button>
                    </form>
                  )}
                  {openTodos.length > 0 ? (
                    <ul className="studio-todo-list" aria-label="Open to-dos">
                      {openTodos.map((t) => (
                        <li key={t.id} className="studio-todo-row">
                          <input type="checkbox" checked={false} disabled={!canEdit} aria-label={"Check off " + t.text} onChange={(e) => void window.botkins.updateTodo(project.id, t.id, { done: e.target.checked }).catch((err) => setError(clean(err)))} />
                          <span>{t.text}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="pw-text pw-muted">{doneTodos.length ? plural(doneTodos.length, "to-do") + " completed." : "No to-dos yet."}</p>
                  )}
                </section>

                <section className="studio-section" aria-labelledby="studio-board">
                  <div className="studio-section-head">
                    <h2 id="studio-board">Board &amp; throughput</h2>
                    {pipeline && <span className="pw-status neutral">{pipeline.name}</span>}
                    <div className="studio-section-actions">
                      <button type="button" className="studio-link-btn" onClick={() => selectTab("tasks")}>Tasks</button>
                      <button type="button" className="studio-link-btn" onClick={() => openTasks()}>Open Board <ArrowUpRight size={14} aria-hidden="true" /></button>
                    </div>
                  </div>
                  {counts.total > 0 ? (
                    <div className="studio-card">
                      <ul className="pw-counts">{counts.lanes.map(([lane, n]) => <li key={lane}><b>{n}</b> {lane}</li>)}</ul>
                      <FactorySummary tasks={taskSummary.items} stageOrder={pipeline?.stages ?? []} openTask={(t) => openTasks(t.id)} showStuck={() => openTasks(undefined, { project: project.id, stuck: true })} />
                    </div>
                  ) : (
                    <p className="pw-text pw-muted">No tasks in this project yet.</p>
                  )}
                </section>

                <section className="studio-section" aria-labelledby="studio-files-preview">
                  <div className="studio-section-head">
                    <h2 id="studio-files-preview">Project files</h2>
                    <button type="button" className="studio-link-btn" onClick={() => selectTab("files")}>See all <ChevronRight size={14} aria-hidden="true" /></button>
                  </div>
                  {artifacts.length > 0 || folders.length > 0 || viewsCount > 0 ? (
                    <ul className="studio-row-list">
                      {artifacts.slice(0, 3).map((item) => (
                        <li key={item.id}>
                          <button type="button" className="studio-list-row" onClick={() => openArtifact(item)}>
                            <FileText size={16} className="studio-muted-icon" aria-hidden="true" />
                            <span className="studio-row-main"><strong>{item.name}</strong><small>{[item.chatTitle, dateLabel(item.time)].filter(Boolean).join(" · ")}</small></span>
                            <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                      {folders.length > 0 && (
                        <li>
                          <button type="button" className="studio-list-row" onClick={() => details(repoChanges?.repo ? "changes" : "overview")}>
                            <FolderGit2 size={16} className="studio-muted-icon" aria-hidden="true" />
                            <span className="studio-row-main"><strong className="pw-mono">{folderLabel(folders[0])}</strong><small>{repoChanges?.repo ? (repoChanges.files.length ? plural(repoChanges.files.length, "file") + " changed" : "Working tree clean") : "Project folder"}</small></span>
                            <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                          </button>
                        </li>
                      )}
                      {viewsCount > 0 && (
                        <li>
                          <button type="button" className="studio-list-row" onClick={() => details("panels")}>
                            <LayoutDashboard size={16} className="studio-muted-icon" aria-hidden="true" />
                            <span className="studio-row-main">
                              <strong>{attachedSpaces[0] ? spaceName(attachedSpaces[0]) : projectPanels[0].title}</strong>
                              <small>{[attachedSpaces.length ? plural(attachedSpaces.length, "space") : "", projectPanels.length ? plural(projectPanels.length, "panel") : ""].filter(Boolean).join(" · ")}</small>
                            </span>
                            <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                          </button>
                        </li>
                      )}
                    </ul>
                  ) : (
                    <p className="pw-text pw-muted">Nothing attached yet.</p>
                  )}
                </section>
              </div>
          </div>
          <div key={tab} className="studio-scroll" hidden={tab === "plan"}>
            {tab === "threads" && (
              <div className="studio-directory">
                <div className="studio-dir-head">
                  <div><h1>Threads</h1><p className="pw-text pw-muted">{shown.all ? plural(shown.all, "thread") : "Project conversations"}</p></div>
                  {newThread && <button type="button" className="studio-btn-primary" onClick={newThread}><Plus size={15} aria-hidden="true" />New thread</button>}
                </div>
                <button type="button" className={"studio-list-row studio-pinned-chat" + (chat.projectChat ? " current" : "")} aria-current={chat.projectChat ? "page" : undefined} onClick={openOwnInDock}>
                  <MessagesSquare size={17} aria-hidden="true" />
                  <span className="studio-row-main"><strong>Project chat</strong><small>{coordinator ? coordinator.name + " coordinates" : "Pick any agent per message"}</small></span>
                  {ownStatus && <StatusWord status={ownStatus} />}
                  <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                </button>
                {shown.all > 0 && (
                  <div className="pw-filters studio-filters" role="radiogroup" aria-label="Show threads">
                    {THREAD_FILTERS.filter((f) => f.id === "all" || f.id === threadFilter || shown[f.id] > 0).map((f) => (
                      <button key={f.id} type="button" role="radio" aria-checked={threadFilter === f.id} className="pw-filter" onClick={() => setThreadFilter(f.id)}>
                        {f.label}{f.id !== "all" && <span className="pw-filter-count">{shown[f.id]}</span>}
                      </button>
                    ))}
                  </div>
                )}
                {groups.length > 0 ? groups.map((g) => (
                  <section key={g.key} className="studio-group" aria-label={g.title}>
                    <h2 className="studio-group-title">{g.title}</h2>
                    <ul className="studio-row-list">
                      {g.threads.map((t) => <li key={t.chat.id}><StudioThreadRow state={state} thread={t} current={t.chat.id === chat.id} open={() => openInDock(t.chat.id)} /></li>)}
                    </ul>
                  </section>
                )) : (
                  <p className="studio-empty">{shown.all === 0 ? "No threads yet. Start one with New thread or ask in Project chat." : "No threads in this filter."}</p>
                )}
                <footer className="studio-dir-footer">
                  <button type="button" className="studio-link-btn" onClick={() => details("chats")}>Manage &amp; add chats <ChevronRight size={14} aria-hidden="true" /></button>
                  {project.folder && <button type="button" className="studio-link-btn" onClick={() => details("jobs")}><GitBranch size={14} aria-hidden="true" />{coordinated ? "Worktree threads" : "Worktree jobs"}</button>}
                </footer>
              </div>
            )}

            {tab === "tasks" && (
              <div className="studio-directory">
                <div className="studio-dir-head">
                  <div className="studio-inline-head"><h1>Tasks</h1>{pipeline && <span className="pw-status neutral">{pipeline.name}</span>}</div>
                  <div className="studio-dir-actions">
                    {canEdit && <button type="button" className="studio-pill-btn" onClick={() => details("tasks")}><Plus size={14} aria-hidden="true" />Add / link</button>}
                    <button type="button" className="studio-btn-primary" onClick={() => openTasks()}><KanbanSquare size={15} aria-hidden="true" />Open Board</button>
                  </div>
                </div>
                <div className="pw-filters studio-filters" role="radiogroup" aria-label="Filter project tasks">
                  {(["all", ...(taskSummary.counts.blocked ? ["blocked" as const] : []), "working", "review", "ready", "later", "done"] as StudioTaskFilter[]).map((id) => (
                    <button key={id} type="button" role="radio" aria-checked={taskFilter === id} className="pw-filter" onClick={() => setTaskFilter(id)}>
                      {id === "all" ? "All" : TASK_STATUS_LABEL[id]}
                      <span className="pw-filter-count">{taskSummary.counts[id]}</span>
                    </button>
                  ))}
                </div>
                {taskSummary.epics.length > 0 && (
                  <div className="studio-meta-strip" aria-label="Project epics">
                    {taskSummary.epics.map(({ epic, done, total }) => (
                      <button key={epic.id} type="button" className="studio-meta-chip" onClick={() => openTasks(epic.id)}>
                        <Layers size={13} aria-hidden="true" />
                        <span>{epic.title}</span>
                        <span className="pw-muted">{done}/{total}</span>
                      </button>
                    ))}
                  </div>
                )}
                {taskSummary.visible.length > 0 ? (
                  <ul className="studio-row-list">
                    {taskSummary.visible.map((t) => {
                      const actor = effectiveAssignee(t);
                      const b = actor?.kind === "bot" ? state.bots.find((x) => x.id === actor.id) : undefined;
                      const st = (t.status in TASK_STATUS_LABEL ? t.status : "later") as StudioTaskStatus;
                      const stage = pipeline ? stageOf(t, pipeline) : null;
                      return (
                        <li key={t.id}>
                          <button type="button" className="studio-list-row" onClick={() => openTasks(t.id)}>
                            <span className={"pw-status " + laneTone(st)}>{stage ? stage.name : TASK_STATUS_LABEL[st]}</span>
                            <span className="studio-row-main">
                              <strong>{t.title}</strong>
                              <small>{[actorDisplayName(actor, state.bots, people), t.problem || gateReasonLabel(t.gate) || t.branch].filter(Boolean).join(" · ")}</small>
                            </span>
                            {b && <BotAvatar bot={b} size={22} animated={false} />}
                            {t.updatedAt > 0 && <time className="studio-row-time">{shortTime(t.updatedAt)}</time>}
                            <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="studio-empty">{taskSummary.items.length ? "No tasks match this filter." : "No tasks in this project yet."}</p>
                )}
                {taskSummary.items.length > 0 && (
                  <div className="studio-card">
                    <FactorySummary tasks={taskSummary.items} stageOrder={pipeline?.stages ?? []} openTask={(t) => openTasks(t.id)} showStuck={() => openTasks(undefined, { project: project.id, stuck: true })} />
                  </div>
                )}
              </div>
            )}

            {tab === "notebook" && notebook.visible && (
              <ProjectNotebook key={JSON.stringify([notebook.host?.id, project.id])} state={state} project={project} access={notebook}
                openTask={(id) => openTasks(id)} openWiki={openWiki} artifactFor={ref => {
                  const item = artifacts.find(file => project.artifacts?.includes(file.id) && (file.id === ref || file.path === ref));
                  return item && { name: item.name, open: () => openArtifact(item) };
                }} />
            )}

            {tab === "files" && (
              <div className="studio-directory">
                <div className="studio-dir-head">
                  <div><h1>Files</h1><p className="pw-text pw-muted">Artifacts, folders, and views for {project.name}.</p></div>
                  {project.folder && <button type="button" className="studio-pill-btn" onClick={() => details("changes")}><GitCompareArrows size={14} aria-hidden="true" />Repo changes</button>}
                </div>
                {hasArtifactsCap && <div className="studio-files-artifacts"><ProjectArtifacts state={state} project={project} openChat={(id) => openInDock(id)} /></div>}
                <section className="studio-group" aria-label="Folders">
                  <div className="studio-section-head">
                    <h2 className="studio-group-title">Folders</h2>
                    <button type="button" className="studio-link-btn" onClick={() => details("overview")}>Manage <ChevronRight size={14} aria-hidden="true" /></button>
                  </div>
                  {folders.length > 0 ? (
                    <ul className="studio-row-list">
                      {folders.map((path, idx) => (
                        <li key={path} className="studio-static-row">
                          <FolderGit2 size={16} className="studio-muted-icon" aria-hidden="true" />
                          <span className="studio-row-main">
                            <strong className="pw-mono" title={path}>{folderLabel(path)}</strong>
                            <small>{idx === 0 && repoChanges?.repo ? [repoChanges.branch, repoChanges.files.length ? plural(repoChanges.files.length, "file") + " changed" : "Clean"].filter(Boolean).join(" · ") : path}</small>
                          </span>
                          <button type="button" className="studio-pill-btn" onClick={() => void window.botkins.revealProject(project.id, path).catch((e) => setError(clean(e)))}><FolderOpen size={14} aria-hidden="true" />Reveal</button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="pw-text pw-muted">No folder linked.</p>
                  )}
                </section>
                {(attachedSpaces.length > 0 || projectPanels.length > 0) && (
                  <section className="studio-group" aria-label={spacesOn ? "Spaces and panels" : "Panels"}>
                    <div className="studio-section-head">
                      <h2 className="studio-group-title">{spacesOn ? "Spaces & panels" : "Panels"}</h2>
                      <button type="button" className="studio-link-btn" onClick={() => details("panels")}>Manage <ChevronRight size={14} aria-hidden="true" /></button>
                    </div>
                    <ul className="studio-row-list">
                      {attachedSpaces.map((s) => (
                        <li key={s.id}><button type="button" className="studio-list-row" onClick={() => details("panels")}><LayoutDashboard size={16} className="studio-muted-icon" aria-hidden="true" /><span className="studio-row-main"><strong>{spaceName(s)}</strong><small>Space · {spaceLine(s)}</small></span><ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" /></button></li>
                      ))}
                      {projectPanels.map((p) => (
                        <li key={p.id}><button type="button" className="studio-list-row" onClick={() => details("panels")}><LayoutDashboard size={16} className="studio-muted-icon" aria-hidden="true" /><span className="studio-row-main"><strong>{p.title}</strong><small>Panel</small></span><ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" /></button></li>
                      ))}
                    </ul>
                  </section>
                )}
              </div>
            )}

            {activity && (
              <div className="studio-directory">
                <div className="studio-dir-head">
                  <div><h1>Activity</h1><p className="pw-text pw-muted">{activity.total ? plural(activity.total, "event") : "Runs, result cards, task updates, and plan changes."}</p></div>
                </div>
                {activity.items.length > 0 ? (
                  <>
                    <ul className="studio-row-list">
                      {activity.items.map((item) => {
                        const b = item.botId ? state.bots.find((x) => x.id === item.botId) : undefined;
                        return (
                          <li key={item.id}>
                            <button type="button" className="studio-list-row" onClick={() => (item.chatId ? openInDock(item.chatId) : item.taskId ? openTasks(item.taskId) : item.tabTarget && selectTab(item.tabTarget))}>
                              {b ? <BotAvatar bot={b} size={28} animated={false} /> : <Activity size={16} className="studio-muted-icon" aria-hidden="true" />}
                              <span className="studio-row-main"><strong>{item.title}</strong>{item.detail && <small>{item.detail}</small>}</span>
                              {item.badge && <span className={"pw-status " + item.badge.tone}>{item.badge.label}</span>}
                              {item.time > 0 && <time className="studio-row-time">{shortTime(item.time)}</time>}
                              <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {activity.remaining > 0 && (
                      <div className="studio-more-wrap">
                        <button type="button" className="studio-pill-btn" onClick={() => setActivityLimit((n) => n + 30)}>Show {activity.remaining} older</button>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="studio-empty">No project activity yet.</p>
                )}
              </div>
            )}
          </div>
        </div>

        {chatVisible && <StudioDivider key={narrow ? "drawer" : "split"} split="project" drawer={narrow} />}
        {narrow && chatVisible && <div className="studio-drawer-scrim" aria-hidden="true" onClick={() => setChatVisible(false)} />}

        {/* Always-mounted real ChatView + composer dock */}
        <aside className={"studio-chat-dock" + (narrow ? " is-drawer" : "") + (chatVisible ? " is-open" : " is-hidden")} aria-label="Project chat" aria-hidden={!chatVisible || undefined} hidden={!chatVisible}>
          <div className="studio-chat-head">
            <div className="studio-chat-heading">
              <h2>{dock.heading}</h2>
              {dock.subtitle && <small>{dock.subtitle}</small>}
            </div>
            <div className="studio-chat-actions">
              {!dock.isProjectChat && (
                <button type="button" className="studio-pill-btn" onClick={openOwnInDock}>
                  <MessagesSquare size={14} aria-hidden="true" />Project chat
                </button>
              )}
              {newThread && (
                <button type="button" className="pw-icon small" aria-label="New thread" title="New thread" onClick={newThread}>
                  <Plus size={15} />
                </button>
              )}
              <button type="button" className="pw-icon small" aria-label="Close project chat" title="Hide project chat" onClick={() => setChatVisible(false)}>
                {narrow ? <X size={16} /> : <PanelRightClose size={16} />}
              </button>
            </div>
          </div>
          <div className="studio-chat-body">{children}</div>
        </aside>
      </div>
    </div>
  );
}

function StudioThreadRow({ state, thread, current, open }: { state: State; thread: ProjectThread; current: boolean; open: () => void }) {
  const bot = state.bots.find((b) => b.id === thread.chat.botId);
  return (
    <button type="button" className={"studio-list-row" + (current ? " current" : "")} aria-current={current ? "page" : undefined} onClick={open}>
      {bot ? <BotAvatar bot={bot} size={30} animated={false} /> : <MessageSquareText size={16} className="studio-muted-icon" aria-hidden="true" />}
      <span className="studio-row-main">
        <strong>{thread.chat.title || "New chat"}</strong>
        <small className="pw-thread-sub">
          {thread.byCoordinator && <Sparkles size={11} strokeWidth={2.4} aria-label="Started by the coordinator" className="pw-by-coordinator" />}
          <span>{thread.subtitle}</span>
          {thread.branch && <span className="pw-branch" title={thread.branch}><GitBranch size={11} aria-hidden="true" />{thread.branch}</span>}
        </small>
      </span>
      {thread.status ? <StatusWord status={thread.status} /> : thread.chip && <span className={"pw-status " + thread.chip.tone}>{thread.chip.label}</span>}
      {thread.chat.time > 0 && <time className="studio-row-time">{shortTime(thread.chat.time)}</time>}
      <ChevronRight size={15} className="studio-muted-icon" aria-hidden="true" />
    </button>
  );
}

function StatusWord({ status }: { status: "needs-you" | "working" }) {
  return <span className={"pw-status " + status}>{status === "needs-you" ? "Needs you" : "Working"}</span>;
}

function MenuItem({ icon: Icon, label, onClick }: { icon: typeof Settings2; label: string; onClick: () => void }) {
  return (
    <button type="button" role="menuitem" className="studio-menu-item" onClick={onClick}>
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

function StudioMenu({ open, close, align, label, trigger, children }: { open: boolean; close: () => void; align: "left" | "right"; label: string; trigger: ReactNode; children: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key); };
  }, [open, close]);
  return (
    <div ref={wrap} className="studio-menu-wrap">
      {trigger}
      {open && <div className={"studio-menu align-" + align} role="menu" aria-label={label}>{children}</div>}
    </div>
  );
}

/**
 * The agent the next message in a project chat goes to: a chip in the composer that opens the list of
 * bots that may use the project. The person's pick stays for the messages after it.
 */
export function AgentPicker({ bots, value, pick, coordinatorId }: { bots: Bot[]; value: Bot | undefined; pick: (botId: string) => void; coordinatorId?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <span ref={box} style={{ position: "relative" }}>
      <button type="button" className="composer-agent" aria-haspopup="menu" aria-expanded={open} aria-label={"Agent for this message: " + (value?.name ?? "none")} title="Agent for this message" onClick={() => setOpen(!open)}>
        {value && <BotAvatar bot={value} size={22} animated={false} />}
        <span>{value?.name ?? "Choose an agent"}</span>
        {value && value.id === coordinatorId && <Sparkles size={12} strokeWidth={2.4} aria-label="Coordinator" className="composer-agent-mark" />}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="project-agent-menu" role="menu" aria-label="Agents">
          {bots.map((bot) => (
            <button key={bot.id} type="button" role="menuitemradio" aria-checked={bot.id === value?.id} onClick={() => { pick(bot.id); setOpen(false); }}>
              <BotAvatar bot={bot} size={24} animated={false} />
              <span>
                {bot.name}
                {(bot.id === coordinatorId || bot.role) && <small>{bot.id === coordinatorId ? "Coordinator" + (bot.role ? " · " + bot.role : "") : bot.role}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
