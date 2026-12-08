// A project as a place to talk ("project-chat-v1"): its threads on the left, the open chat (the project's
// own chat, or one of its threads) in the middle, and what the project knows on the right.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, FolderGit2, GitBranch, KanbanSquare, MessagesSquare, Paperclip, Plus, Settings2, Sparkles } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { chatActiveStatus, folderLabel } from "./projectLogic";
import { projectThreads, taskCounts, type ProjectThread } from "./projectWorkspaceLogic";
import { BriefCard, hasCoordinator } from "./ProjectCoordinator";
import { FactorySummary } from "./TaskFactory";
import { findPipeline } from "./shared/taskPipelines";
import type { TaskFilter } from "./shared/taskFactory";
import { THREAD_FILTERS, type ThreadFilter } from "./shared/projectCoordinator";
import type { Bot, Chat, Project, State } from "./types";
import "./project-workspace.css";

export type ProjectDetailsSection = "overview" | "tasks" | "chats" | "todos" | "artifacts" | "changes" | "access" | "jobs" | "coordinator";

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
}: {
  state: State;
  project: Project;
  /** The chat in the middle. */
  chat: Chat;
  /** The ChatView of that chat. */
  children: ReactNode;
  openChat: (id: string) => void;
  openProjectChat: () => void;
  /** A new chat in the project, when the person may start one. */
  newThread?: () => void;
  /** The project's full page, at one of its sections. */
  details: (section?: ProjectDetailsSection) => void;
  /** The Tasks board for this project; with a task, that task's drawer; with a filter, filtered to it. */
  openTasks: (taskId?: string, filter?: TaskFilter) => void;
}) {
  const [filter, setFilter] = useState<ThreadFilter>("all");
  const { own, groups, counts: shown } = projectThreads(state, project.id, filter);
  const coordinated = hasCoordinator(state);
  const coordinator = coordinated && project.coordinator ? state.bots.find((b) => b.id === project.coordinator!.botId) : undefined;
  const counts = taskCounts(state.tasks ?? [], project.id);
  const artifacts = project.artifacts?.length ?? 0;
  // Throughput, cycle time per stage and stuck tasks ("task-factory-v1"), in the project's pipeline's stage order.
  const projectTasks = (state.tasks ?? []).filter((t) => t.projectId === project.id);
  const pipeline = findPipeline(state.workflows, project.defaultPipelineId);
  return (
    <div className="chat-with-list project-workspace">
      <nav className="pw-threads" aria-label={"Threads in " + project.name}>
        <div className="pw-rail-head">
          <button className="pw-project-name" onClick={() => details("overview")} title="Project details">
            <span className={"pw-dot project-color " + (project.color ?? "")} aria-hidden="true" />
            <span>{project.name}</span>
          </button>
          {newThread && (
            <button className="pw-icon" aria-label="New thread" title="New thread" onClick={newThread}>
              <Plus size={16} strokeWidth={2.2} />
            </button>
          )}
        </div>
        <button
          className={"pw-pinned" + (chat.projectChat ? " current" : "")}
          aria-current={chat.projectChat ? "page" : undefined}
          onClick={openProjectChat}
        >
          <MessagesSquare size={16} strokeWidth={2.2} aria-hidden="true" />
          <span>Project chat</span>
          {own && chatActiveStatus(state, own.id) && <StatusWord status={chatActiveStatus(state, own.id)!} />}
        </button>
        {coordinated && (
          <button className="pw-coordinator" onClick={() => details("coordinator")} title="Coordinator settings">
            {coordinator ? <BotAvatar bot={coordinator} size={20} animated={false} /> : <Sparkles size={15} strokeWidth={2.2} aria-hidden="true" />}
            <span>{coordinator ? coordinator.name + " coordinates" : "Choose a coordinator"}</span>
          </button>
        )}
        {shown.all > 0 && (
          <div className="pw-filters" role="radiogroup" aria-label="Show threads">
            {THREAD_FILTERS.filter((f) => f.id === "all" || f.id === filter || shown[f.id] > 0).map((f) => (
              <button key={f.id} type="button" role="radio" aria-checked={filter === f.id} className="pw-filter" onClick={() => setFilter(f.id)}>
                {f.label}
                {f.id !== "all" && <span className="pw-filter-count">{shown[f.id]}</span>}
              </button>
            ))}
          </div>
        )}
        {groups.map((group) => (
          <section key={group.key} className="pw-group" aria-label={group.title}>
            <h3 className="pw-label">{group.title}</h3>
            <ul>
              {group.threads.map((thread) => (
                <li key={thread.chat.id}>
                  <ThreadRow state={state} thread={thread} current={thread.chat.id === chat.id} open={() => openChat(thread.chat.id)} />
                </li>
              ))}
            </ul>
          </section>
        ))}
        {!groups.length && <p className="pw-empty">{filter === "all" ? "Threads you and your agents start here show up in this list." : "No threads here."}</p>}
      </nav>
      {children}
      <aside className="pw-context" aria-label="Project context">
        {coordinated && <BriefCard state={state} project={project} />}
        <ContextCard icon={<Settings2 size={16} strokeWidth={2.2} />} title="About" open={() => details("overview")}>
          <p className={project.description ? "pw-text" : "pw-text pw-muted"}>{project.description || "Add a description so every agent knows what this project is for."}</p>
        </ContextCard>
        <ContextCard icon={<KanbanSquare size={16} strokeWidth={2.2} />} title="Board" open={() => openTasks()}>
          {counts.total ? (
            <ul className="pw-counts">
              {counts.lanes.map(([lane, n]) => (
                <li key={lane}>
                  <b>{n}</b> {lane}
                </li>
              ))}
            </ul>
          ) : (
            <p className="pw-text pw-muted">No tasks yet.</p>
          )}
          {counts.total > 0 && (
            <FactorySummary
              tasks={projectTasks}
              stageOrder={pipeline?.stages ?? []}
              openTask={(t) => openTasks(t.id)}
              showStuck={() => openTasks(undefined, { project: project.id, stuck: true })}
            />
          )}
        </ContextCard>
        {project.folder && (
          <ContextCard icon={<FolderGit2 size={16} strokeWidth={2.2} />} title="Repo" open={() => details("changes")}>
            <p className="pw-text pw-mono" title={project.folder}>{folderLabel(project.folder)}</p>
            <p className="pw-text pw-muted">Changes, Bring in and Catch up</p>
          </ContextCard>
        )}
        <ContextCard icon={<Paperclip size={16} strokeWidth={2.2} />} title="Files" open={() => details("artifacts")}>
          <p className="pw-text pw-muted">{artifacts ? artifacts + (artifacts === 1 ? " artifact" : " artifacts") : "No artifacts yet."}</p>
        </ContextCard>
      </aside>
    </div>
  );
}

function StatusWord({ status }: { status: "needs-you" | "working" }) {
  return <span className={"pw-status " + status}>{status === "needs-you" ? "Needs you" : "Working"}</span>;
}

function ThreadRow({ state, thread, current, open }: { state: State; thread: ProjectThread; current: boolean; open: () => void }) {
  const bot = state.bots.find((b) => b.id === thread.chat.botId);
  return (
    <button className={"pw-thread" + (current ? " current" : "")} aria-current={current ? "page" : undefined} onClick={open}>
      {bot ? <BotAvatar bot={bot} size={24} animated={false} /> : <span className="pw-avatar-gap" aria-hidden="true" />}
      <span className="pw-thread-text">
        <span className="pw-thread-title">{thread.chat.title || "New chat"}</span>
        <span className="pw-thread-sub">
          {thread.byCoordinator && <Sparkles size={11} strokeWidth={2.4} aria-label="Started by the coordinator" className="pw-by-coordinator" />}
          {thread.subtitle}
          {thread.branch && (
            <span className="pw-branch" title={thread.branch}>
              <GitBranch size={11} strokeWidth={2.4} aria-hidden="true" />
              {thread.branch}
            </span>
          )}
        </span>
      </span>
      {thread.status ? <StatusWord status={thread.status} /> : thread.chip && <span className={"pw-status " + thread.chip.tone}>{thread.chip.label}</span>}
    </button>
  );
}

function ContextCard({ icon, title, open, children }: { icon: ReactNode; title: string; open: () => void; children: ReactNode }) {
  return (
    <section className="pw-card">
      <button className="pw-card-head" onClick={open}>
        <span className="pw-card-icon" aria-hidden="true">{icon}</span>
        <span className="pw-card-title">{title}</span>
        <ChevronRight size={15} strokeWidth={2.2} aria-hidden="true" />
      </button>
      {children}
    </section>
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
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <span ref={box} style={{ position: "relative" }}>
      <button
        type="button"
        className="composer-agent"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={"Agent for this message: " + (value?.name ?? "none")}
        title="Agent for this message"
        onClick={() => setOpen(!open)}
      >
        {value && <BotAvatar bot={value} size={22} animated={false} />}
        <span>{value?.name ?? "Choose an agent"}</span>
        {value && value.id === coordinatorId && <Sparkles size={12} strokeWidth={2.4} aria-label="Coordinator" className="composer-agent-mark" />}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="project-agent-menu" role="menu" aria-label="Agents">
          {bots.map((bot) => (
            <button
              key={bot.id}
              type="button"
              role="menuitemradio"
              aria-checked={bot.id === value?.id}
              onClick={() => {
                pick(bot.id);
                setOpen(false);
              }}
            >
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
