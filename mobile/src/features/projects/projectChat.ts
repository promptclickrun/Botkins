// A project's own chat ("project-chat-v1"), the phone's half of the computer's: one chat per project,
// where the person picks the agent, and its model, for each message. The picks are kept on the phone
// until the message goes (the computer keeps who answered last as `lastAgent`). No React Native
// imports, so tests/project-chat.test.ts runs it.
import { create } from "zustand";
import { canUseProject } from "@/features/bots/projectAccess";
import type { Bot, ChatSummary, Message, ModelChoice, ModelInfo, Preferences, Project } from "@/link/types";
import { modelName } from "@/state/models";
import { nextAgent, type CoordinatorSetting } from "./coordinator";

export const PROJECT_CHAT = "project-chat-v1";

/** What the person picked for the next message in one project chat. */
export type AgentPick = { botId?: string; model?: ModelChoice };

/** The picks, by chat. A store named like a hook, so the React Compiler reads it on every render. */
export const useAgentPicks = create<{ picks: Record<string, AgentPick>; pick: (chatId: string, change: AgentPick) => void }>((set) => ({
  picks: {},
  pick: (chatId, change) => set((state) => ({ picks: { ...state.picks, [chatId]: { ...state.picks[chatId], ...change } } })),
}));

/** The bots that may answer in a project's chat: those that can use the project, as on the computer. */
export function projectAgents<B extends Pick<Bot, "id" | "access" | "hidden">>(bots: B[], settings: Pick<Preferences, "access"> | undefined, project: Pick<Project, "id"> | undefined): B[] {
  return project ? bots.filter((bot) => !bot.hidden && canUseProject(settings, bot, project)) : [];
}

/**
 * Who the next message goes to: the person's pick, else the project's coordinator ("project-coordinator-v1"), else the
 * last agent there, else the chat's first bot.
 */
export function agentFor<B extends Pick<Bot, "id">>(chat: Pick<ChatSummary, "botId" | "lastAgent">, agents: B[], picked?: string, coordinatorId?: string): B | undefined {
  return nextAgent(chat, agents, picked, coordinatorId);
}

/**
 * The model the coordinator answers with when the person picks none: its own setting, with its thinking level on the
 * bot's model when only thinking is set. Undefined when the agent is not the coordinator or nothing is set.
 */
export function coordinatorModel(setting: CoordinatorSetting | undefined, agentId: string | undefined, base: ModelChoice | undefined): ModelChoice | undefined {
  if (!setting || setting.botId !== agentId) return undefined;
  const model = setting.model ?? (setting.thinking ? base : undefined);
  return model ? { ...model, ...(setting.thinking && { reasoningEffort: setting.thinking }) } : undefined;
}

/** What `send` carries in a project chat: the agent, and a model only when the person picked one. */
export function messageAgent(botId: string | undefined, pick: AgentPick | undefined): Message["agent"] {
  if (!botId) return undefined;
  return { botId, ...(pick?.botId === botId && pick.model && { model: pick.model }) };
}

/** The line above the person's message: "To Pip", or "To Pip · Claude Sonnet" when a model was picked for it. */
export function agentCaption(agent: Message["agent"], bots: Pick<Bot, "id" | "name">[], models?: ModelInfo[]): string {
  if (!agent) return "";
  const to = bots.find((bot) => bot.id === agent.botId)?.name ?? "Removed bot";
  return "To " + to + (agent.model ? " · " + modelName(agent.model, models) : "");
}

/** A project chat's header line: "Project chat · Pip, Scout". */
export function projectChatStatus(chat: Pick<ChatSummary, "botIds" | "botId">, bots: Pick<Bot, "id" | "name">[]): string {
  const names = (chat.botIds?.length ? chat.botIds : [chat.botId]).map((id) => bots.find((bot) => bot.id === id)?.name).filter(Boolean);
  return ["Project chat", names.join(", ")].filter(Boolean).join(" · ");
}

// The model a project chat's composer holds while the Model sheet (`/chat/model?scope=message`) is
// open: the pick is for the next message only, so the sheet hands it back instead of saving it.
type HeldModel = { value: ModelChoice | null; set: (choice: ModelChoice | null) => void; coordinator?: ModelChoice };
let heldModel: HeldModel | null = null;

/** Called by the composer before it opens the sheet. */
export function holdMessageModel(value: ModelChoice | null, set: (choice: ModelChoice | null) => void, coordinator?: ModelChoice) {
  heldModel = { value, set, coordinator };
}
export function releaseMessageModel(previous: HeldModel | null) {
  if (previous === heldModel) heldModel = null;
}

/** The composer's choice and where its pick goes, or null when no composer opened the sheet. */
export const heldMessageModel = () => heldModel;
