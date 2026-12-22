// What a channel is, for both apps ("channel-work-v1"; the host's side is desktop/desktop/channel-work.mjs).
//
// A channel is a project (its id is the project's) or a topic channel (its id is the chat's). A topic channel that
// took on shared work has a project that points back at it, and the two are shown as one channel, by the project's id.
// Old project links carry a project's id, so they open the channel as they are.

export const CHANNEL_WORK = "channel-work-v1";
export const MAX_TOPIC_BOTS = 6;

/** Who wrote something in a channel. A guest has a name and no account. */
export type ChannelAuthor = { kind: "bot" | "person" | "guest"; id?: string; name: string };
/** Someone let in from outside Botkins, for one channel. */
export type ChannelGuest = { id: string; name: string; access: "read" | "write"; expiresAt?: number };
export type ChannelMember =
  | { kind: "bot"; id: string; lead?: boolean }
  | { kind: "person"; id: string; creator?: boolean }
  | ({ kind: "guest" } & ChannelGuest);

export type ChannelGoal = {
  id: string; text: string; done: boolean; author: ChannelAuthor; createdAt: number; updatedAt: number; updatedBy?: ChannelAuthor;
};
export type RepoPause = {
  reason: "offline" | "access" | "base" | "rewritten" | "missing" | "moved" | "dirty" | "conflict" | "branch" | "unfinished" | "failed";
  message: string; fix: string; at: number; files?: string[];
};
export type RepoBranch = {
  chatId: string; title?: string; botId?: string; branch: string; state: "synced" | "waiting" | "paused";
  note?: string; pause?: RepoPause; recheck?: boolean; at?: number;
};
export type ChannelRepo = {
  repository: string; base: string; state?: "syncing" | "synced" | "waiting" | "paused";
  managed?: boolean; tip?: string; syncedAt?: number; checkedAt?: number; pause?: RepoPause; branches?: RepoBranch[];
};
/** What the host adds to a project. A project without any of it is a channel all the same. */
export type ProjectChannel = {
  channel?: { chatId?: string; botIds?: string[] };
  goals?: ChannelGoal[];
  repo?: ChannelRepo;
};
export type ChannelDetails = { title: string; purpose: string; botIds: string[]; leadId: string | null };
export type ChannelChange = {
  id: string; at: number; what: "details" | "goal" | "brief"; key?: string; author: ChannelAuthor; before: unknown; after: unknown;
};
/** Nothing was written: someone else changed it since. `current` is what is there now, or null when it is gone. */
export type Conflict<T> = { conflict: { current: T | null } };
export type AttachAnswer = ChannelRepo | { needsBase: true; branches: string[] };
export const isConflict = <T,>(answer: unknown): answer is Conflict<T> => !!answer && typeof answer === "object" && "conflict" in answer;

/** The calls, the same on both apps. `ref` is a channel's id. */
export type ChannelWorkCalls = {
  /** The repositories this computer's GitHub sign-in can open, latest first. Empty when it isn't signed in. */
  "channelWork.repositories"(ref: string): string[];
  "channelWork.grow"(ref: string): string;
  "channelWork.update"(ref: string, patch: Partial<ChannelDetails>, base?: Partial<ChannelDetails>): ChannelDetails | Conflict<ChannelDetails>;
  "channelWork.saveGoal"(ref: string, input: { id?: string; text?: string; done?: boolean; base?: number }): ChannelGoal | Conflict<ChannelGoal>;
  "channelWork.removeGoal"(ref: string, id: string, base?: number): null | Conflict<ChannelGoal>;
  "channelWork.saveBrief"(ref: string, text: string, base?: number | null): { text: string; updatedAt: number } | null | Conflict<{ text: string; updatedAt: number }>;
  "channelWork.history"(ref: string): ChannelChange[];
  "channelWork.restore"(ref: string, id: string): unknown;
  "channelWork.attachRepo"(ref: string, input: { repository: string; base?: string }): AttachAnswer;
  "channelWork.detachRepo"(ref: string): null;
  "channelWork.syncRepo"(ref: string, accept?: boolean): ChannelRepo;
  "channelWork.resolveConflict"(ref: string, chatId: string): string;
};

type ChatLike = {
  id: string; title?: string; botId: string; botIds?: string[]; time: number; projectId?: string; projectChat?: boolean; archived?: boolean;
  topicChannel?: { purpose: string }; createdBy?: string; pinned?: boolean;
};
type ProjectLike = ProjectChannel & { id: string; name: string; description?: string; lastUsed: number; coordinator?: { botId: string } };
type BotLike = { id: string; hidden?: boolean };

export type ChannelView = {
  /** What a link to it carries. */
  id: string; title: string; purpose: string; botIds: string[]; leadId?: string; time: number;
  /** Its conversation, once it has one. A project gets its own the first time someone opens it. */
  chatId?: string; projectId?: string;
};

function viewOf(project: ProjectLike | undefined, chat: ChatLike | undefined, chats: readonly ChatLike[], bots: readonly BotLike[]): ChannelView {
  const known = (ids: (string | undefined)[]) => [...new Set(ids)].filter((id): id is string => !!id && bots.some((b) => b.id === id && !b.hidden));
  const topic = chat?.topicChannel;
  const inIt = project ? chats.filter((c) => c.projectId === project.id && !c.archived) : [];
  const botIds = known(topic ? (chat.botIds?.length ? chat.botIds : [chat.botId])
    : project?.channel?.botIds ?? [project?.coordinator?.botId, ...(chat ? chat.botIds ?? [] : []), ...inIt.flatMap((c) => (c.botIds?.length ? c.botIds : [c.botId]))]);
  const lead = topic ? botIds[0] : project?.coordinator && botIds.includes(project.coordinator.botId) ? project.coordinator.botId : botIds[0];
  return {
    id: project?.id ?? chat!.id,
    title: (topic ? chat.title : project?.name) || "Channel",
    purpose: (topic ? topic.purpose : project?.description) ?? "",
    botIds, leadId: lead, chatId: chat?.id, projectId: project?.id,
    time: Math.max(project?.lastUsed ?? 0, chat?.time ?? 0, ...inIt.map((c) => c.time)),
  };
}
const chatOf = (project: ProjectLike, chats: readonly ChatLike[]) =>
  chats.find((c) => c.id === project.channel?.chatId && c.topicChannel) ?? chats.find((c) => c.projectChat && c.projectId === project.id);

/** Every channel, latest first: each project, and each topic channel that hasn't grown into one. */
export function channelList(projects: readonly ProjectLike[], chats: readonly ChatLike[], bots: readonly BotLike[]): ChannelView[] {
  const taken = new Set(projects.map((p) => chatOf(p, chats)?.id));
  return [
    ...projects.map((p) => viewOf(p, chatOf(p, chats), chats, bots)),
    ...chats.filter((c) => c.topicChannel && !c.archived && !taken.has(c.id)).map((c) => viewOf(undefined, c, chats, bots)),
  ].sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
}
/** The channel an id names: a project's id (an old project link too), a topic channel's or a project chat's. */
export function findChannel(ref: string, projects: readonly ProjectLike[], chats: readonly ChatLike[], bots: readonly BotLike[]): ChannelView | undefined {
  const chat = chats.find((c) => c.id === ref && (c.topicChannel || c.projectChat));
  const project = projects.find((p) => p.id === ref || (chat && chatOf(p, chats)?.id === chat.id));
  return project ? viewOf(project, chatOf(project, chats), chats, bots) : chat && viewOf(undefined, chat, chats, bots);
}

export function channelMembers(channel: Pick<ChannelView, "botIds" | "leadId">, { people = [], creator, guests = [] }: {
  people?: readonly string[]; creator?: string; guests?: readonly ChannelGuest[];
} = {}): ChannelMember[] {
  return [
    ...channel.botIds.map((id): ChannelMember => ({ kind: "bot", id, ...(id === channel.leadId && { lead: true }) })),
    ...[...new Set([...(creator ? [creator] : []), ...people])].map((id): ChannelMember => ({ kind: "person", id, ...(id === creator && { creator: true }) })),
    ...guests.map((g): ChannelMember => ({ kind: "guest", ...g })),
  ];
}
/** The bots after one is removed. A removed Lead needs a successor, chosen by the person: `needsLead` until then. */
export function withoutBot(channel: { botIds: string[]; leadId?: string | null }, id: string, successor?: string) {
  const botIds = channel.botIds.filter((b) => b !== id);
  if (channel.leadId !== id) return { botIds, leadId: channel.leadId ?? null, needsLead: false };
  return successor && botIds.includes(successor) ? { botIds, leadId: successor, needsLead: false } : { botIds, leadId: null, needsLead: true };
}

/** How a repository stands, in a few words, and the tone they are said in. Synced is only ever the host's word. */
export function repoStatus(repo: ChannelRepo): { label: string; tone: "good" | "busy" | "warn" } {
  if (repo.state === "syncing") return { label: repo.syncedAt || repo.tip ? "Syncing" : "Connecting", tone: "busy" };
  if (repo.state === "synced") return { label: "Synced", tone: "good" };
  if (repo.state === "paused") return { label: "Paused", tone: "warn" };
  return { label: "Waiting", tone: "busy" };
}
export const REPO_POLICY = "Work in this channel stays current with the latest version on GitHub. Botkins never discards your work or force-pushes.";
