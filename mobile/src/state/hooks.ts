import { useOnShow } from "@/ui/useOnShow";
import { useAppActive } from "./useAppActive";
// How screens read the computer's state.
import { useEffect, useMemo, useState } from "react";
import { botActivity, chatActivity, type AvatarState } from "./sessionActivity";
import { isWorkingState, STATE_META } from "@/ui/avatarEngine";
import { IDLE_SLEEP_MS } from "../../link-host/avatar-activity.mjs";
import type { Bot, ChatSchedule, ChatSummary, ModelInfo, ProviderStatus, Scope, SkillInfo, Workflow, WorkflowRun } from "@/link/types";
import { byId } from "./byId";
import { api, watchChat } from "./link";
import { type ChatView, type PhoneParts, useApp } from "./store";
import { can } from "./team";
import { isReady } from "./bootCacheLogic";
export { isReady };

const NONE: never[] = [];

export function usePart<K extends keyof PhoneParts>(key: K): PhoneParts[K] | undefined {
  return useApp((state) => state.parts[key]);
}
export const useBots = (): Bot[] => usePart("bots") ?? NONE;
export const useWorkflows = (): Workflow[] => usePart("workflows") ?? NONE;
export const useWorkflowRuns = (workflowId?: string): WorkflowRun[] => {
  const runs = usePart("workflowRuns") ?? NONE;
  return useMemo(() => (workflowId ? runs.filter((r) => r.workflowId === workflowId) : runs), [runs, workflowId]);
};
// By id index, rebuilt only when the list is resent: each message row and the Composer ask on every commit.
export const useBot = (id: string | undefined) => useApp((state) => byId(state.parts.bots, id));
export const useChats = (): ChatSummary[] => usePart("chats") ?? NONE;
export const useChat = (id: string | undefined) => useApp((state) => byId(state.parts.chats, id));
export const useSettings = () => usePart("settings");
export const useOnline = () => useApp((state) => state.link === "online");
/**
 * Whether a screen has the computer's state to draw: live (`synced`) or from the boot cache
 * (`hydrated`). For drawing only. Writes back to the computer wait for `synced`.
 */
export const useReady = () => useApp(isReady);
export const useCan = (scope: Scope, action: string) => useApp((state) => can(state.parts, scope, action));
export const useMember = () => useApp((state) => state.parts.meta?.you?.kind === "member");
/**
 * Whether the person may arrange their own view of the bots: pin, hide and order them. With
 * "team-people-v1" a member's arrangement is their own (the computer keeps it for them), so seeing
 * the bots is enough; on an older computer it changes everyone's, and needs "manage".
 */
export const useCanArrange = () =>
  useApp((state) => {
    const member = state.parts.meta?.you?.kind === "member";
    if (member && state.parts.meta?.capabilities.includes("team-people-v1")) return can(state.parts, "agents", "view");
    return can(state.parts, "agents", "manage");
  });
/** Whether the computer's app names a capability (`meta.capabilities`). False until the computer has answered. */
export const useCapability = (name: string) => useApp((state) => state.parts.meta?.capabilities.includes(name) ?? false);

export { activityLabel, botActivity, chatActivity, type AvatarState } from "./sessionActivity";
export function useBotActivity(botId: string): AvatarState {
  // The mounted bot rows share many store updates that change neither the chats nor their activity.
  const select = useMemo(() => {
    let live: PhoneParts["live"] | undefined;
    let chats: ChatSummary[] | undefined;
    let value: AvatarState = "idle";
    return ({ parts }: { parts: Partial<PhoneParts> }) => {
      if (parts.live !== live || parts.chats !== chats) {
        live = parts.live;
        chats = parts.chats;
        value = botActivity(live, chats ?? NONE, botId);
      }
      return value;
    };
  }, [botId]);
  return useApp(select);
}
export const useChatActivity = (chatId: string): AvatarState => useApp((state) => chatActivity(state.parts.live, chatId));

/**
 * Full avatar state for the active chat header: plays a brief Completed/Error outcome when work ends,
 * listens while the person is typing, and dozes off ("sleeping") after 15 minutes of quiet.
 */
export function useChatAvatarState(
  chatId: string,
  opts?: { failed?: boolean; idleSince?: number; composerTyping?: boolean },
): AvatarState {
  const activity = useChatActivity(chatId);
  const failed = !!opts?.failed;
  const [shown, setShown] = useState<{ after: AvatarState; outcome: AvatarState | null }>({ after: activity, outcome: null });
  if (shown.after !== activity) {
    const worked = isWorkingState(shown.after) || shown.after === "talking";
    setShown({ after: activity, outcome: activity === "idle" && worked ? (failed ? "error" : "completed") : null });
  }
  const outcome = shown.outcome;
  useEffect(() => {
    if (!outcome) return;
    const ms = (STATE_META[outcome]?.durationMs ?? 1500) + 1800;
    const timer = setTimeout(() => setShown((s) => ({ ...s, outcome: null })), ms);
    return () => clearTimeout(timer);
  }, [outcome, shown.after]);

  const idleSince = opts?.idleSince;
  const [sleepTick, setSleepTick] = useState(0);
  useEffect(() => {
    if (activity !== "idle" || outcome || !idleSince) return;
    const remaining = IDLE_SLEEP_MS - (Date.now() - idleSince);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setSleepTick((n) => n + 1), remaining + 250);
    return () => clearTimeout(timer);
  }, [activity, outcome, idleSince, sleepTick]);

  if (activity !== "idle") return activity;
  if (outcome) return outcome;
  if (opts?.composerTyping) return "listening";
  if (idleSince && Date.now() - idleSince >= IDLE_SLEEP_MS) return "sleeping";
  return "idle";
}

/** Keeps a chat's messages and running turn in step while the calling screen is shown. */
export function useWatchedChat(chatId: string | undefined, showsReply = false): ChatView | undefined {
  const visible = useAppActive(useOnShow(!!chatId));
  useEffect(() => (chatId && visible ? watchChat(chatId, showsReply) : undefined), [chatId, visible, showsReply]);
  return useApp((state) => (chatId ? state.chats[chatId] : undefined));
}

// Lists the computer is asked for. One request per list and revision, however many screens ask.
const inFlight = new Map<string, Promise<void>>();
function useAsked<T>(name: "models" | "providers" | "skills", revision: unknown, load: () => Promise<T>): T | undefined {
  const value = useApp((state) => state[name]) as T | undefined;
  const online = useOnline();
  useEffect(() => {
    if (!online) return;
    const key = name + ":" + JSON.stringify(revision);
    if (inFlight.has(key)) return;
    inFlight.set(
      key,
      load()
        .then((result) => useApp.setState({ [name]: result }))
        .catch(() => {})
        .finally(() => setTimeout(() => inFlight.delete(key), 1500)),
    );
  }, [online, name, revision, load]);
  return value;
}
const loadModels = () => api.models();
const loadProviders = () => api.providers();
const loadSkills = () => api.skills().then((result) => result.skills);

export function useModels(): ModelInfo[] | undefined {
  const revision = useApp((state) => state.parts.revs?.providers);
  return useAsked("models", revision, loadModels);
}
export function useProviders(): ProviderStatus[] | undefined {
  const revision = useApp((state) => state.parts.revs?.providers);
  return useAsked("providers", revision, loadProviders);
}
export function useSkills(): SkillInfo[] | undefined {
  const revision = usePart("skills");
  return useAsked("skills", revision, loadSkills);
}
/** Asks the computer again for a list after the phone changed something behind it. */
export async function refresh(name: "models" | "providers" | "skills") {
  try {
    if (name === "models") useApp.setState({ models: await loadModels() });
    else if (name === "providers") useApp.setState({ providers: await loadProviders(), models: await loadModels() });
    else useApp.setState({ skills: await loadSkills() });
  } catch {
    // The list on screen stays as it was.
  }
}

export type RoutineEntry = { id: string; chat: ChatSummary; entry: ChatSchedule; bot?: Bot };
/** Routines live in their own chats; this lists them, soonest next run first. */
export function useRoutines(): RoutineEntry[] {
  const chats = useChats();
  const bots = useBots();
  return useMemo(() => {
    const out: RoutineEntry[] = [];
    for (const chat of chats) {
      const entry = chat.schedules?.find((schedule) => schedule.routine);
      if (entry) out.push({ id: chat.id, chat, entry, bot: bots.find((bot) => bot.id === chat.botId) });
    }
    const rank = (routine: RoutineEntry) => (routine.entry.enabled === false || routine.entry.nextAt == null ? Number.MAX_SAFE_INTEGER : routine.entry.nextAt);
    return out.sort((a, b) => rank(a) - rank(b) || (b.entry.createdAt ?? 0) - (a.entry.createdAt ?? 0));
  }, [chats, bots]);
}

/** Conversations a person opens: not archived, and not the chats that hold a routine's or panel's runs. */
export function isConversation(chat: ChatSummary) {
  return !chat.archived && !chat.panelId && !chat.schedules?.some((schedule) => schedule.routine);
}
