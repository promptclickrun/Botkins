import { useOnShow } from "@/ui/useOnShow";
import { useAppActive } from "./useAppActive";
// How screens read the computer's state.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { botActivity, chatActivity, type AvatarState } from "./sessionActivity";
import { isWorkingState, STATE_META } from "@/ui/avatarEngine";
import { IDLE_SLEEP_MS } from "../../link-host/avatar-activity.mjs";
import type { Bot, ChatSchedule, ChatSummary, ModelInfo, ProviderStatus, Scope, SkillInfo, Workflow, WorkflowRun } from "@/link/types";
import { byId } from "./byId";
import { api, callHost, watchChat } from "./link";
import { type ChatView, onComputerChange, type PhoneParts, useApp } from "./store";
import { can } from "./team";
import { activeSettingsHostId, itemListHost, shouldCommitHostList } from "./unified";
import { createHostLists, hostListsWatch } from "./hostLists";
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

// Lists the computer is asked for. Keyed by (list, host, revision) with per-list sequence guards so an out-of-order
// response from a previous settings host is discarded and can never overwrite or bind to the newly selected host.
const inFlight = new Map<string, Promise<void>>();
const askedSeq: Record<"models" | "providers" | "skills", number> = { models: 0, providers: 0, skills: 0 };

function currentAskedHostId(): string | null {
  const { unified, pairing, settingsHostId } = useApp.getState();
  return activeSettingsHostId({
    unified,
    settingsHost: settingsHostId,
    primaryHostId: pairing?.serverId ?? null,
  });
}

function hostKeyOf(name: "models" | "providers" | "skills"): "modelsHostId" | "providersHostId" | "skillsHostId" {
  return (name + "HostId") as "modelsHostId" | "providersHostId" | "skillsHostId";
}

function useAsked<T>(
  name: "models" | "providers" | "skills",
  revision: unknown,
  loadForHost: (hostId: string | null, unified: boolean) => Promise<T>,
): T | undefined {
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const settingsHost = useApp((state) => state.settingsHostId);
  const targetHostId = activeSettingsHostId({ unified, settingsHost, primaryHostId });
  const value = useApp((state) => (state[hostKeyOf(name)] === targetHostId ? state[name] : undefined)) as T | undefined;
  const online = useOnline();
  useEffect(() => {
    if (!online) return;
    const key = name + ":" + (targetHostId ?? "") + ":" + JSON.stringify(revision);
    if (inFlight.has(key)) return;
    const seq = ++askedSeq[name];
    inFlight.set(
      key,
      loadForHost(targetHostId, unified)
        .then((result) => {
          if (
            !shouldCommitHostList({
              requestHostId: targetHostId,
              currentHostId: currentAskedHostId(),
              requestSeq: seq,
              latestSeq: askedSeq[name],
            })
          ) {
            return;
          }
          useApp.setState({ [name]: result, [hostKeyOf(name)]: targetHostId });
        })
        .catch(() => {})
        .finally(() => setTimeout(() => inFlight.delete(key), 1500)),
    );
  }, [online, name, targetHostId, unified, revision, loadForHost]);
  return value;
}

const loadModels = (hostId: string | null, unified: boolean) =>
  unified && hostId ? callHost<ModelInfo[]>(hostId, "models") : api.models();
const loadProviders = (hostId: string | null, unified: boolean) =>
  unified && hostId ? callHost<ProviderStatus[]>(hostId, "providers") : api.providers();
const loadSkills = (hostId: string | null, unified: boolean) =>
  (unified && hostId ? callHost<{ skills: SkillInfo[] }>(hostId, "skills") : api.skills()).then((result) => result.skills);

export function useModels(): ModelInfo[] | undefined {
  const revision = useApp((state) => state.parts.revs?.providers);
  return useAsked("models", revision, loadModels);
}
export function useProviders(): ProviderStatus[] | undefined {
  const revision = useApp((state) => state.parts.revs?.providers);
  return useAsked("providers", revision, loadProviders);
}
// The models and providers of one computer of the unified view, kept apart for each computer. A picker
// for a bot, chat, routine or task on another computer than the one Settings applies to lists that
// computer's models: its providers run the turn. Each computer's lists are asked again when its
// providers revision goes up or it comes back online, and forgotten when it leaves the view or another
// computer is paired. (Kept here, beside the Settings computer's lists, so it shares their link.)
const listError = (e: unknown) => (e instanceof Error && e.message ? e.message : "Couldn't load the models.");
let watchingHosts = false;
const watchHostsOnFirstUse = () => watchHostLists();
const hostModels = createHostLists<ModelInfo[]>((hostId) => callHost<ModelInfo[]>(hostId ?? "", "models"), { onFirstUse: watchHostsOnFirstUse, plainError: listError });
const hostProviders = createHostLists<ProviderStatus[]>((hostId) => callHost<ProviderStatus[]>(hostId ?? "", "providers"), { onFirstUse: watchHostsOnFirstUse, plainError: listError });
function watchHostLists() {
  if (watchingHosts) return;
  watchingHosts = true;
  const seen = hostListsWatch();
  const look = () => {
    const { unified, unifiedHosts, settingsHostId } = useApp.getState();
    for (const signal of seen({ remote: { unified, settingsHost: settingsHostId ?? undefined, unifiedHosts: unified ? unifiedHosts : [] } })) {
      if (signal.kind === "reset") {
        hostModels.reset(signal.key);
        hostProviders.reset(signal.key);
      } else {
        hostModels.reloadIfUsed(signal.key);
        hostProviders.reloadIfUsed(signal.key);
      }
    }
  };
  look();
  useApp.subscribe((state, before) => {
    if (state.unifiedHosts !== before.unifiedHosts || state.unified !== before.unified || state.settingsHostId !== before.settingsHostId) look();
  });
}
// Another computer was paired or used: nothing of the last one's lists may show.
onComputerChange(() => {
  hostModels.resetAll();
  hostProviders.resetAll();
});
const noSubscribe = () => () => {};
const noValue = () => undefined;
/** One computer's list, or undefined while it loads (the picker shows its loading grid) or with no computer. */
function useHostList<T>(lists: ReturnType<typeof createHostLists<T>>, hostId: string | null): T | undefined {
  return useSyncExternalStore(hostId ? lists.subscribe(hostId) : noSubscribe, hostId ? () => lists.get(hostId).value : noValue);
}

/**
 * The computer whose models a picker for an item lists, when it is not the Settings computer: the
 * item's own (`hostId` on a bot or chat of the unified view). Null: the Settings computer's.
 */
export function useItemListHost(hostId: string | null | undefined): string | null {
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const settingsHost = useApp((state) => state.settingsHostId);
  return itemListHost({ unified, settingsHost, primaryHostId }, hostId);
}
/**
 * The models a picker for a bot, chat, routine or task shows: those of the computer it runs on (its
 * `hostId` in the unified view), never another computer's. Undefined while they load.
 */
export function useModelsFor(hostId: string | null | undefined): ModelInfo[] | undefined {
  const listHost = useItemListHost(hostId);
  const settingsModels = useModels();
  const own = useHostList(hostModels, listHost);
  return listHost ? own : settingsModels;
}
/** The providers of the computer an item runs on, as for useModelsFor. */
export function useProvidersFor(hostId: string | null | undefined): ProviderStatus[] | undefined {
  const listHost = useItemListHost(hostId);
  const settingsProviders = useProviders();
  const own = useHostList(hostProviders, listHost);
  return listHost ? own : settingsProviders;
}
/** The host ID that supplied the currently cached `useProviders()` list (used to bind provider writes to their source host). */
export function useProvidersHostId(): string | null {
  return useApp((state) => state.providersHostId ?? null);
}
export function useSkills(): SkillInfo[] | undefined {
  const revision = usePart("skills");
  return useAsked("skills", revision, loadSkills);
}
/** Asks the computer again for a list after the phone changed something behind it. */
export async function refresh(name: "models" | "providers" | "skills", explicitHostId?: string | null) {
  const { unified } = useApp.getState();
  const targetHostId = explicitHostId !== undefined ? explicitHostId : currentAskedHostId();
  try {
    if (name === "models") {
      const seq = ++askedSeq.models;
      const models = await loadModels(targetHostId, unified);
      if (shouldCommitHostList({ requestHostId: targetHostId, currentHostId: currentAskedHostId(), requestSeq: seq, latestSeq: askedSeq.models })) {
        useApp.setState({ models, modelsHostId: targetHostId });
      }
    } else if (name === "providers") {
      const pSeq = ++askedSeq.providers;
      const mSeq = ++askedSeq.models;
      const [providers, models] = await Promise.all([loadProviders(targetHostId, unified), loadModels(targetHostId, unified)]);
      if (shouldCommitHostList({ requestHostId: targetHostId, currentHostId: currentAskedHostId(), requestSeq: pSeq, latestSeq: askedSeq.providers })) {
        useApp.setState({ providers, providersHostId: targetHostId });
      }
      if (shouldCommitHostList({ requestHostId: targetHostId, currentHostId: currentAskedHostId(), requestSeq: mSeq, latestSeq: askedSeq.models })) {
        useApp.setState({ models, modelsHostId: targetHostId });
      }
    } else {
      const seq = ++askedSeq.skills;
      const skills = await loadSkills(targetHostId, unified);
      if (shouldCommitHostList({ requestHostId: targetHostId, currentHostId: currentAskedHostId(), requestSeq: seq, latestSeq: askedSeq.skills })) {
        useApp.setState({ skills, skillsHostId: targetHostId });
      }
    }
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
