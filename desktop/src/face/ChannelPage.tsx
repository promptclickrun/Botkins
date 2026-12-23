// Everything a channel holds, in its Lead's color: who is in it, its goals and Brief, and behind the tabs its chats,
// work, notes, wiki and files, with the settings last. A project is a channel (src/shared/channel.ts), so an old
// project link opens here. A topic channel gets its project the first time it needs one (channelWork.grow); until then
// its page is About alone, with no tabs over nothing.
import { ChevronRight, MessageCircle, Pencil, UserPlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BotAvatar } from "../Avatar";
import { PeopleDialog } from "../ChatPeople";
import { CoordinatorSettings, hasCoordinator } from "../ProjectCoordinator";
import { ProjectArtifacts, hasProjectArtifacts } from "../ProjectExtras";
import ProjectChanges from "../ProjectChanges";
import ProjectJobs from "../ProjectJobs";
import ProjectNotebook from "../ProjectNotebook";
import ProjectSpaces from "../ProjectSpaces";
import { Card, ProjectAccess, ProjectChats, ProjectDelete, ProjectFolders, ProjectPanels, ProjectTasks, TodoList } from "../Projects";
import { FactorySummary } from "../TaskFactory";
import { ProjectPipelineSettings, hasPipelines } from "../TaskPipeline";
import { TeamWork } from "../TeamWork";
import { colorOf, lookOf } from "../botkins";
import { notebookAccess } from "../notebookAccess";
import type { PageActions } from "../Pages";
import { chatPeopleView } from "../peopleView";
import { hasSpaces } from "../spaces";
import { findPipeline } from "../shared/taskPipelines";
import { channelMembers, findChannel, type ChannelGuest, type ChannelView } from "../shared/channel";
import { faceColors } from "../shared/face";
import { briefByline } from "../shared/projectCoordinator";
import { memberTeam, teamCan } from "../teamAccess";
import type { Artifact, Bot, Project, State } from "../types";
import { projectAttention } from "../projectWorkspaceLogic";
import { useDismissals } from "../useDismissals";
import { useInboxDay, useWorkDecisions } from "../useInboxDay";
import type { WorkNav } from "../WorkBar";
import { ChannelForm, hasChannelWork, said } from "./ChannelForm";
import { ChannelBrief, ChannelGoals, ChannelHistory } from "./ChannelGoals";
import { ChannelRepo } from "./ChannelRepo";
import { Dismissed, DismissButton } from "./Dismissed";
import FacePage, { FaceAction } from "./FacePage";
import { GuestInvite, useChannelGuests } from "./GuestInvite";
import "./channel.css";

export type ChannelTab = "about" | "chats" | "work" | "notes" | "files" | "settings";
const TABS: [ChannelTab, string][] = [["about", "About"], ["chats", "Chats"], ["work", "Work"], ["notes", "Notes and wiki"], ["files", "Files"], ["settings", "Settings"]];
/** The channel's color is its Lead's. */
export const channelColors = (state: State, channel: Pick<ChannelView, "leadId">) => {
  const lead = state.bots.find((b) => b.id === channel.leadId);
  return lead && faceColors(lookOf(lead), colorOf(lead));
};
const RECENT = 60_000;

export type ChannelPageProps = {
  state: State;
  /** A project's id, a topic channel's or a project chat's. */
  channelId: string;
  tab?: ChannelTab;
  actions: PageActions;
  work: WorkNav;
  back: () => void;
  /** Where back leads: Channels, or the chat whose link opened this. */
  backLabel: string;
  /** Opens a chat of the channel; its back button returns to Channels. */
  openChat: (id: string, messageIndex?: number) => void;
  /** Opens the channel's own conversation, which the computer makes the first time. */
  openMain: (channel: ChannelView) => void;
  openTask: (taskId?: string, projectId?: string) => void;
  openWiki: (path?: string) => void;
  openSpace: (id: string) => void;
  openNew: (chatId: string) => void;
  /** The guests let in by link, and the control that lets one in (another part of Face draws it). */
  guests?: ChannelGuest[];
  invite?: ReactNode;
  fail: (e: unknown) => void;
};

export default function ChannelPage(props: ChannelPageProps) {
  const { state, channelId, back, backLabel } = props;
  const channel = findChannel(channelId, state.projects ?? [], state.chats, state.bots);
  if (!channel) return <FacePage title="Channel" back={{ label: backLabel, go: back }}><p>This channel is no longer here.</p></FacePage>;
  // Guest links are the owner's: a teammate's page doesn't ask for them.
  const member = !!memberTeam(state) || state.remote?.using?.member === true;
  const Page = member ? Channel : OwnersChannel;
  return <Page key={channel.chatId ?? channel.id} {...props} channel={channel} />;
}
function OwnersChannel(props: ChannelPageProps & { channel: ChannelView }) {
  const { id, title } = props.channel;
  const guests = useChannelGuests(id);
  return <Channel {...props} guests={props.guests ?? guests} invite={props.invite ?? <GuestInvite channel={{ id, name: title }} />} />;
}

function Channel({ state, channel, tab: first, actions, work, back, backLabel, openChat, openMain, openTask, openWiki, openSpace, openNew, guests, invite, fail }: ChannelPageProps & { channel: ChannelView }) {
  const [chosen, setTab] = useState<ChannelTab>(first ?? "about");
  const [editing, setEditing] = useState(false);
  const [inviting, setInviting] = useState(false);
  const project = channel.projectId ? state.projects?.find((p) => p.id === channel.projectId) : undefined;
  const chat = channel.chatId ? state.chats.find((c) => c.id === channel.chatId) : undefined;
  const host = project?.hostId ?? chat?.hostId;
  const member = !!memberTeam(state) || state.remote?.using?.member === true;
  const shared = hasChannelWork(state, host);
  const canEdit = member ? false : !!project || !!chat;
  const canGoal = shared && (!member || (!!project && teamCan(state, "projects", "contribute")));
  const nameOf = (id: string) => state.bots.find((b) => b.id === id)?.name ?? "A bot";
  const repo = project?.repo;
  // Opening a channel looks at its repository again, unless that just happened.
  useEffect(() => {
    if (!member && shared && project?.repo && Date.now() - (project.repo.checkedAt ?? 0) > RECENT) void window.botkins["channelWork.syncRepo"](project.id).catch(() => {});
  }, [project?.id]);
  const people = chat && chatPeopleView(state, chat);
  const tabs = !project ? [] : member ? TABS.filter(([id]) => id === "about" || id === "chats" || id === "work") : TABS;
  const tab = tabs.some(([id]) => id === chosen) ? chosen : "about";
  // The tabs arrive with the project, where its button was: they get the focus it had.
  const grown = useRef(false);
  useEffect(() => { if (project && grown.current) document.getElementById("channel-tab-about")?.focus(); grown.current = false; }, [project?.id]);
  const grow = async () => {
    grown.current = true;
    setTab("about");
    try { await window.botkins["channelWork.grow"](channel.id); } catch (e) { grown.current = false; fail(said(e)); }
  };
  const move = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = tabs[(tabs.findIndex(([id]) => id === tab) + step + tabs.length) % tabs.length][0];
    setTab(next);
    document.getElementById("channel-tab-" + next)?.focus();
  };
  return (
    <FacePage title={channel.title} back={{ label: backLabel, go: back }} accent={channelColors(state, channel)}
      actions={<>
        {canEdit && <FaceAction onClick={() => setEditing(true)}><Pencil size={16} aria-hidden="true" />Edit</FaceAction>}
        {(chat || project && !member) && <FaceAction primary onClick={() => openMain(channel)}><MessageCircle size={17} aria-hidden="true" />Open chat</FaceAction>}
      </>}>
      {channel.purpose && <p className="channel-purpose">{channel.purpose}</p>}
      {tabs.length > 0 && <div className="channel-tabs" role="tablist" aria-label="Channel" onKeyDown={move}>
        {tabs.map(([id, label]) => (
          <button key={id} id={"channel-tab-" + id} type="button" role="tab" aria-selected={tab === id} aria-controls="channel-panel" tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}>
            {label}{id === "settings" && (repo?.state === "paused") && <i aria-label="Sync paused" />}
          </button>
        ))}
      </div>}
      <div id="channel-panel" className="channel-panel" {...(tabs.length > 0 && { role: "tabpanel", "aria-labelledby": "channel-tab-" + tab })}>
        {tab === "about" || !project ? (
          <>
            {project && !member && <Needs state={state} project={project} openChat={openChat} openTask={openTask} />}
            <Members state={state} channel={channel} people={people} invited={chat?.invited} guests={guests} botPage={member ? undefined : actions.botPage}>
              {people?.mayInvite && <button type="button" className="face-pill" onClick={() => setInviting(true)}><UserPlus size={16} aria-hidden="true" />Add people</button>}
              {!member && invite}
            </Members>
            {(shared || !!project?.goals?.length) && <ChannelGoals channelId={channel.id} goals={project?.goals ?? []} edit={canGoal} />}
            {!member && shared && project && <ChannelBrief project={project} byline={briefByline(project.brief, (id) => state.bots.find((b) => b.id === id)?.name) ?? ""} />}
            {!project && !member && (
              <section className="channel-block" aria-label="Shared work">
                <p className="channel-quiet">{shared ? "Give this channel a place for chats, tasks, notes and files. The conversation stays as it is." : "Update Botkins on this channel’s computer to keep shared work here."}</p>
                {shared && canEdit && <button type="button" className="face-pill" onClick={() => void grow()}>Add shared work</button>}
              </section>
            )}
          </>
        ) : member ? (
          <TeamWork state={state} tab={tab === "work" ? "Tasks" : "Projects"} work={work} openChat={openChat} projectId={project.id} />
        ) : (
          <Shared {...{ state, channel, project, tab, actions, back, openChat, openTask, openWiki, openSpace, openNew, fail, nameOf, shared, setTab }} />
        )}
      </div>
      {editing && <ChannelForm state={state} channel={channel} close={() => setEditing(false)} />}
      {inviting && chat && <PeopleDialog state={state} chat={chat} close={() => setInviting(false)} left={back} />}
    </FacePage>
  );
}

function Members({ state, channel, people, invited, guests, botPage, children }: {
  state: State; channel: ChannelView; people: ReturnType<typeof chatPeopleView> | undefined; invited?: string[]; guests?: ChannelGuest[]; botPage?: (id: string) => void; children: ReactNode;
}) {
  const members = channelMembers(channel, { creator: people?.createdBy, people: people ? invited : [], guests });
  const person = (id: string) => people?.people.find((p) => p.id === id);
  return (
    <section className="channel-block" aria-labelledby="channel-members">
      <h2 id="channel-members">Members</h2>
      <ul className="channel-members">
        {members.map((m) => {
          if (m.kind === "bot") {
            const bot = state.bots.find((b) => b.id === m.id) as Bot;
            const face = <><BotAvatar bot={bot} size={40} animated={false} /><span className="channel-main"><strong>{bot.name}</strong><small>{m.lead ? "Lead" : bot.role || "Bot"}</small></span></>;
            return <li key={"b" + m.id} data-lead={m.lead || undefined}>{botPage ? <button type="button" aria-label={bot.name + (m.lead ? ", Lead" : "")} onClick={() => botPage(bot.id)}>{face}</button> : face}</li>;
          }
          const name = m.kind === "guest" ? m.name : person(m.id)?.name ?? "A teammate";
          return <li key={m.kind + m.id}><span className="channel-person" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
            <span className="channel-main"><strong>{name}</strong><small>{m.kind === "guest" ? "Guest · can " + (m.access === "write" ? "write" : "read") : m.creator ? "Started this channel" : "Member"}</small></span></li>;
        })}
      </ul>
      <span className="channel-buttons">{children}</span>
    </section>
  );
}

/** What waits on the person here: bots' requests, and the tasks to review or unblock. */
function Needs({ state, project, openChat, openTask }: Pick<ChannelPageProps, "state" | "openChat" | "openTask"> & { project: Project }) {
  const dismissals = useDismissals(state, useInboxDay());
  const all = projectAttention(state, project.id, useWorkDecisions(state).decisions);
  const items = all.filter((item) => !dismissals.hides(item.ref));
  if (!all.length) return null;
  return (
    <section className="channel-block" aria-labelledby="channel-needs">
      <h2 id="channel-needs">Needs you</h2>
      {items.length > 0 && <ul>
        {items.map((item) => {
          const bot = state.bots.find((b) => b.id === item.botId);
          return (
            <li key={item.id}>
              {bot && <BotAvatar bot={bot} size={36} animated={false} />}
              <span className="channel-main"><strong>{item.title}</strong><small>{[item.badge, item.subtitle].filter(Boolean).join(" · ")}</small></span>
              <button type="button" className="face-pill" onClick={() => (item.taskId ? openTask(item.taskId, project.id) : item.chatId && openChat(item.chatId))}>Open</button>
              <DismissButton item={item} title={item.title} by={dismissals} />
            </li>
          );
        })}
      </ul>}
      <Dismissed items={all.filter((item) => dismissals.hides(item.ref))} by={dismissals} />
    </section>
  );
}

/** What the channel's project holds, a tab at a time. The parts are the ones projects always had. */
function Shared({ state, channel, project, tab, actions, back, openChat, openTask, openWiki, openSpace, openNew, fail, nameOf, shared, setTab }: Pick<ChannelPageProps, "state" | "actions" | "back" | "openChat" | "openTask" | "openWiki" | "openSpace" | "openNew" | "fail"> & {
  channel: ChannelView; project: Project; tab: ChannelTab; nameOf: (id: string) => string; shared: boolean; setTab: (tab: ChannelTab) => void;
}) {
  const [changes, setChanges] = useState(false);
  const notebook = notebookAccess(state, project);
  const artifacts = useArtifacts(state, project, tab === "notes");
  const chats = useMemo(() => state.chats.filter((c) => c.projectId === project.id && !c.archived && c.id !== channel.chatId).sort((a, b) => b.time - a.time), [state.chats, project.id, channel.chatId]);
  const tasks = useMemo(() => (state.tasks ?? []).filter((t) => t.projectId === project.id && t.kind !== "epic" && t.status !== "archived"), [state.tasks, project.id]);
  const pipeline = findPipeline(state.workflows, project.defaultPipelineId);
  const panels = state.panels.filter((p) => p.projectId === project.id);
  const spaces = hasSpaces(state);
  if (tab === "chats")
    return <>
      <ProjectChats state={state} project={project} chats={chats} actions={actions} openChat={openChat} />
      <ProjectJobs state={state} project={project} openChat={openChat} manageAccess={() => setTab("settings")} fail={fail} />
    </>;
  if (tab === "work")
    return <>
      <ProjectTasks state={state} project={project} openTask={openTask} fail={fail} />
      {tasks.length > 0 && <FactorySummary tasks={tasks} stageOrder={pipeline?.stages ?? []} openTask={(t) => openTask(t.id, project.id)} showStuck={() => openTask(undefined, project.id)} />}
      <TodoList project={project} fail={fail} />
    </>;
  if (tab === "notes")
    return <ProjectNotebook key={project.id} state={state} project={project} access={notebook} openTask={(id) => openTask(id, project.id)} openWiki={openWiki}
      artifactFor={(ref) => {
        const item = artifacts.find((file) => file.id === ref || file.path === ref);
        const { openLink, artifactCopy, openChatPath } = window.botkins;
        // A file on another computer is copied here before it opens.
        return item && { name: item.name, open: () => void (item.url ? openLink(item.url) : state.remote?.using || item.id.startsWith("rh~") ? artifactCopy(item.id, "open") : openChatPath(item.path, "open")).catch(fail) };
      }} />;
  if (tab === "files")
    return <>
      {hasProjectArtifacts(state) && <ProjectArtifacts state={state} project={project} openChat={openChat} />}
      <ProjectFolders state={state} project={project} fail={fail} />
      {project.folder && (changes ? <ProjectChanges state={state} projectId={project.id} close={() => setChanges(false)} />
        : <button type="button" className="face-pill" onClick={() => setChanges(true)}>Show changes</button>)}
      {spaces ? <ProjectSpaces state={state} project={project} panels={panels.length > 0 && <ProjectPanels state={state} panels={panels} />} openSpace={openSpace} openNew={openNew} fail={fail} />
        : <ProjectPanels state={state} panels={panels} />}
    </>;
  return <>
    {hasCoordinator(state) && <Card title="Lead"><CoordinatorSettings state={state} project={project} /></Card>}
    {hasPipelines(state) && <Card title="Pipeline"><ProjectPipelineSettings state={state} project={project} fail={fail} /></Card>}
    <ProjectAccess state={state} project={project} botPage={actions.botPage} fail={fail} />
    {/* Connected, it stands open: a paused sync is never folded away. */}
    {shared && (project.repo ? <ChannelRepo channelId={channel.id} repo={project.repo} lead={channel.leadId && nameOf(channel.leadId)} openChat={openChat} />
      : <details className="channel-advanced">
        <summary>GitHub repository<ChevronRight size={15} aria-hidden="true" /></summary>
        <ChannelRepo channelId={channel.id} openChat={openChat} />
      </details>)}
    {shared && <ChannelHistory channelId={channel.id} nameOf={nameOf} stamp={JSON.stringify([project.name, project.description, project.brief?.updatedAt, project.goals?.map((g) => g.updatedAt), channel.botIds, channel.leadId])} />}
    <ProjectDelete state={state} project={project} keepsChat={!!state.chats.find((c) => c.id === channel.chatId)?.topicChannel} deleted={back} fail={fail} />
  </>;
}

function useArtifacts(state: State, project: Project, wanted: boolean) {
  const [items, setItems] = useState<Artifact[]>([]);
  const ids = (project.artifacts ?? []).join("\n");
  const has = hasProjectArtifacts(state);
  useEffect(() => {
    if (!wanted || !has || !ids) return setItems([]);
    let live = true;
    window.botkins.projectArtifacts(project.id).then((answer) => live && setItems(answer.items), () => {});
    return () => { live = false; };
  }, [wanted, has, project.id, ids]);
  return items;
}
