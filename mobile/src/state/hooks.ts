import { useOnShow } from "@/ui/useOnShow";
import { useAppActive } from "./useAppActive";
import { useInboxDay } from "./useInboxDay";
import { inboxDay } from "../../../desktop/src/shared/inboxUpdates";
// How screens read the computer's state.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { botActivity, chatActivity, type AvatarState } from "./sessionActivity";
import { isWorkingState, STATE_META } from "@/ui/avatarEngine";
import { IDLE_SLEEP_MS } from "../../link-host/avatar-activity.mjs";
import type { Bot, ChatSchedule, ChatSummary, ModelInfo, ProviderCliUpdateOptions, ProviderCliUpdateResult, ProviderStatus, Scope, SkillInfo, Workflow, WorkflowRun } from "@/link/types";
import { byId } from "./byId";
import { api, callHost, hostView, pooledEntries, watchChat } from "./link";
import { threadProjects } from "./threadProjects";
import { type ChatView, onComputerChange, type PhoneParts, useApp } from "./store";
import { can } from "./team";
import { activeSettingsHostId, itemListHost, resolveHostCapability, resolveHostMember, shouldCommitHostList } from "./unified";
import { createHostLists, type HostListEntry, hostListsWatch } from "./hostLists";
import { resolveListHostMeta } from "./hostListError";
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

/** In Unified the merged settings and role belong to just one computer. */
export function useThreadProjects() {
  const hosts = useApp(state => state.unified ? state.unifiedHosts : null);
  const pairing = useApp(state => state.pairing);
  const synced = useApp(state => state.synced);
  const link = useApp(state => state.link);
  const meta = usePart("meta");
  const team = usePart("team");
  const settings = useSettings();
  const projects = usePart("projects");
  return useMemo(() => {
    if (hosts) return pooledEntries().flatMap(entry => threadProjects(entry, true));
    return threadProjects({ pairing, synced, link, parts: { meta, team, settings, projects } });
  }, [hosts, pairing, synced, link, meta, team, settings, projects]);
}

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
export const MODELS_REFRESH_CAPABILITY = "models-refresh-v1";
export const PROVIDER_CLI_UPDATE_CAPABILITY = "provider-cli-update-v1";

/** Whether the computer's app names a capability (`meta.capabilities`). False until the computer has answered. */
export const useCapability = (name: string) => useApp((state) => state.parts.meta?.capabilities.includes(name) ?? false);
/** Whether a specific host (or the active Settings host when null/undefined) names a capability. Never leaks primary capabilities onto a secondary unified host. */
export function useHostCapability(name: string, hostId?: string | null): boolean {
  const activeCaps = useApp((state) => state.parts.meta?.capabilities);
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const settingsHost = useApp((state) => state.settingsHostId);
  // Subscribe to unifiedHosts changes so hostView refreshes when capabilities arrive.
  useApp((state) => state.unifiedHosts);
  return resolveHostCapability({
    name,
    hostId,
    unified,
    primaryHostId,
    settingsHost,
    activeCaps,
    capsForHost: (id) => hostView(id).parts.meta?.capabilities,
  });
}
/** Whether the person is a team member on a specific host (or the active Settings host when null/undefined). */
export function useHostMember(hostId?: string | null): boolean {
  const activeMember = useApp((state) => state.parts.meta?.you?.kind === "member");
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const settingsHost = useApp((state) => state.settingsHostId);
  useApp((state) => state.unifiedHosts);
  return resolveHostMember({
    hostId,
    unified,
    primaryHostId,
    settingsHost,
    activeMember,
    metaForHost: (id) => hostView(id).parts.meta,
  });
}

export { activityLabel, botActivity, chatActivity, type AvatarState } from "./sessionActivity";
export function useBotActivity(botId: string): AvatarState {
  const day = useInboxDay(useApp(state => !!state.parts.live?.requests?.length));
  // The mounted bot rows share many store updates that change neither the chats nor their activity.
  const select = useMemo(() => {
    const today = inboxDay(day);
    let live: PhoneParts["live"] | undefined;
    let chats: ChatSummary[] | undefined;
    let value: AvatarState = "idle";
    return ({ parts }: { parts: Partial<PhoneParts> }) => {
      if (parts.live !== live || parts.chats !== chats) {
        live = parts.live;
        chats = parts.chats;
        value = botActivity(live, chats ?? NONE, botId, today);
      }
      return value;
    };
  }, [botId, day]);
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
type AskedName = "models" | "providers" | "skills";
type AskedMeta = { hostId: string | null; error?: string; loading: boolean };
export type HostListState<T> = {
  value: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => Promise<void>;
};

const inFlight = new Map<string, Promise<void>>();
const askedSeq: Record<AskedName, number> = { models: 0, providers: 0, skills: 0 };
const IDLE_ASKED: AskedMeta = Object.freeze({ hostId: null, loading: false });
const askedMeta: Record<AskedName, AskedMeta> = { models: IDLE_ASKED, providers: IDLE_ASKED, skills: IDLE_ASKED };
const askedListeners: Record<AskedName, Set<() => void>> = { models: new Set(), providers: new Set(), skills: new Set() };
const askedSubscribers: Record<AskedName, (fn: () => void) => () => void> = {
  models: (fn) => {
    askedListeners.models.add(fn);
    return () => {
      askedListeners.models.delete(fn);
    };
  },
  providers: (fn) => {
    askedListeners.providers.add(fn);
    return () => {
      askedListeners.providers.delete(fn);
    };
  },
  skills: (fn) => {
    askedListeners.skills.add(fn);
    return () => {
      askedListeners.skills.delete(fn);
    };
  },
};
const askedGetters: Record<AskedName, () => AskedMeta> = {
  models: () => askedMeta.models,
  providers: () => askedMeta.providers,
  skills: () => askedMeta.skills,
};

function setAskedMeta(name: AskedName, next: AskedMeta) {
  const prev = askedMeta[name];
  if (prev.hostId === next.hostId && prev.error === next.error && prev.loading === next.loading) return;
  askedMeta[name] = next;
  askedListeners[name].forEach((fn) => fn());
}

const askedError = (name: AskedName, e: unknown) =>
  e instanceof Error && e.message
    ? e.message
    : name === "providers"
      ? "Couldn't load the providers."
      : name === "skills"
        ? "Couldn't load the skills."
        : "Couldn't load the models.";

function currentAskedHostId(): string | null {
  const { unified, pairing, settingsHostId } = useApp.getState();
  return activeSettingsHostId({
    unified,
    settingsHost: settingsHostId,
    primaryHostId: pairing?.serverId ?? null,
  });
}

function hostKeyOf(name: AskedName): "modelsHostId" | "providersHostId" | "skillsHostId" {
  return (name + "HostId") as "modelsHostId" | "providersHostId" | "skillsHostId";
}

async function refreshOne<T>(
  name: AskedName,
  targetHostId: string | null,
  unified: boolean,
  load: (hostId: string | null, unified: boolean) => Promise<T>,
) {
  const seq = ++askedSeq[name];
  if (targetHostId === currentAskedHostId()) {
    const prev = askedMeta[name];
    setAskedMeta(name, { hostId: targetHostId, error: prev.hostId === targetHostId ? prev.error : undefined, loading: true });
  }
  try {
    const result = await load(targetHostId, unified);
    if (shouldCommitHostList({ requestHostId: targetHostId, currentHostId: currentAskedHostId(), requestSeq: seq, latestSeq: askedSeq[name] })) {
      useApp.setState({ [name]: result, [hostKeyOf(name)]: targetHostId });
      setAskedMeta(name, { hostId: targetHostId, error: undefined, loading: false });
    }
  } catch (e) {
    if (shouldCommitHostList({ requestHostId: targetHostId, currentHostId: currentAskedHostId(), requestSeq: seq, latestSeq: askedSeq[name] })) {
      setAskedMeta(name, { hostId: targetHostId, error: askedError(name, e), loading: false });
    }
  }
}

function useAskedState<T>(
  name: AskedName,
  revision: unknown,
  loadForHost: (hostId: string | null, unified: boolean) => Promise<T>,
  active = true,
): HostListState<T> {
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const settingsHost = useApp((state) => state.settingsHostId);
  const targetHostId = activeSettingsHostId({ unified, settingsHost, primaryHostId });
  const value = useApp((state) => (state[hostKeyOf(name)] === targetHostId ? state[name] : undefined)) as T | undefined;
  const meta = useSyncExternalStore(askedSubscribers[name], askedGetters[name]);
  const online = useOnline();
  const hostOnline = useApp(
    (state) => !state.unified || !targetHostId || state.unifiedHosts.find((h) => h.id === targetHostId)?.state === "online",
  );
  useEffect(() => {
    if (!active || !online) return;
    const state = useApp.getState();
    const hasValue = state[hostKeyOf(name)] === targetHostId && state[name] !== undefined;
    if (!hostOnline && hasValue) return;
    const key = name + ":" + (targetHostId ?? "") + ":" + JSON.stringify(revision) + ":" + (hostOnline ? "1" : "0");
    if (inFlight.has(key)) return;
    const seq = ++askedSeq[name];
    const prev = askedMeta[name];
    setAskedMeta(name, { hostId: targetHostId, error: prev.hostId === targetHostId ? prev.error : undefined, loading: true });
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
          setAskedMeta(name, { hostId: targetHostId, error: undefined, loading: false });
        })
        .catch((e) => {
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
          setAskedMeta(name, { hostId: targetHostId, error: askedError(name, e), loading: false });
        })
        .finally(() => setTimeout(() => inFlight.delete(key), 1500)),
    );
  }, [active, online, hostOnline, name, targetHostId, unified, revision, loadForHost]);
  const error = meta.hostId === targetHostId ? meta.error : undefined;
  const loading = meta.hostId === targetHostId ? meta.loading : false;
  const reload = useCallback(() => refreshOne(name, targetHostId, useApp.getState().unified, loadForHost), [name, targetHostId, loadForHost]);
  return useMemo(() => ({ value, error, loading, reload }), [value, error, loading, reload]);
}

const loadModels = (hostId: string | null, unified: boolean) =>
  unified && hostId ? callHost<ModelInfo[]>(hostId, "models") : api.models();
const loadProviders = (hostId: string | null, unified: boolean) =>
  unified && hostId ? callHost<ProviderStatus[]>(hostId, "providers") : api.providers();
const loadSkills = (hostId: string | null, unified: boolean) =>
  (unified && hostId ? callHost<{ skills: SkillInfo[] }>(hostId, "skills") : api.skills()).then((result) => result.skills);

export function useModels(): ModelInfo[] | undefined {
  const revision = useApp((state) => state.parts.revs?.providers);
  return useAskedState("models", revision, loadModels).value;
}
export function useProviders(active = true): ProviderStatus[] | undefined {
  const revision = useApp((state) => state.parts.revs?.providers);
  return useAskedState("providers", revision, loadProviders, active).value;
}

/**
 * Refreshes model lists on demand (`models({ refresh: true, provider? })`) on the Settings computer
 * or a specific `hostId`, commits the returned catalog into the shared store and per-host cache
 * immediately, and returns the fresh catalog.
 */
export async function refreshModels(options?: { provider?: string; hostId?: string | null }): Promise<ModelInfo[]> {
  const { unified } = useApp.getState();
  const targetHostId = options?.hostId !== undefined ? options.hostId : currentAskedHostId();
  const args: { refresh: true; provider?: string } = {
    refresh: true,
    ...(options?.provider ? { provider: options.provider } : {}),
  };
  const seq = ++askedSeq.models;
  const isCurrent = targetHostId === currentAskedHostId();
  if (isCurrent) {
    const prev = askedMeta.models;
    setAskedMeta("models", { hostId: targetHostId, error: prev.hostId === targetHostId ? prev.error : undefined, loading: true });
  }
  try {
    const result = unified && targetHostId ? await callHost<ModelInfo[]>(targetHostId, "models", args) : await api.models(args);
    if (
      shouldCommitHostList({
        requestHostId: targetHostId,
        currentHostId: currentAskedHostId(),
        requestSeq: seq,
        latestSeq: askedSeq.models,
      })
    ) {
      useApp.setState({ models: result, modelsHostId: targetHostId });
      setAskedMeta("models", { hostId: targetHostId, error: undefined, loading: false });
    }
    if (targetHostId && hostModels.get(targetHostId).value !== undefined) {
      hostModels.replace(targetHostId, result);
    }
    return result;
  } catch (e) {
    if (
      shouldCommitHostList({
        requestHostId: targetHostId,
        currentHostId: currentAskedHostId(),
        requestSeq: seq,
        latestSeq: askedSeq.models,
      })
    ) {
      const prev = askedMeta.models;
      setAskedMeta("models", { hostId: targetHostId, error: prev.hostId === targetHostId ? prev.error : undefined, loading: false });
    }
    throw e;
  }
}

/**
 * Starts a wait-for-idle CLI update for a CLI-backed model provider on the Settings computer
 * (or bound to `hostId`), then refreshes provider statuses so live progress appears immediately.
 */
export async function updateProviderCli(providerId: string, hostId?: string | null, options?: ProviderCliUpdateOptions): Promise<ProviderCliUpdateResult> {
  // Native alerts outlive the page that opened them. Never apply an old approval
  // to the new Settings computer, even if the pool is down to a single pairing.
  const targetHostId = currentAskedHostId();
  if (!targetHostId || (hostId !== undefined && hostId !== targetHostId)) {
    throw new Error("The Settings computer changed. Open the provider again.");
  }
  // Older computers take the provider alone, so options go only with a channel (shown only when the computer reports the runtime).
  const args = options?.channel ? [providerId, { channel: options.channel }] : [providerId];
  const result = await callHost<ProviderCliUpdateResult>(targetHostId, "updateProviderCli", ...args);
  if (targetHostId === currentAskedHostId()) void refresh("providers", targetHostId).catch(() => undefined);
  return result;
}
// The models and providers of one computer of the unified view, kept apart for each computer. A picker
// for a bot, chat, routine or task on another computer than the one Settings applies to lists that
// computer's models: its providers run the turn. Each computer's lists are asked again when its
// providers revision goes up or it comes back online, and forgotten when it leaves the view or another
// computer is paired. (Kept here, beside the Settings computer's lists, so it shares their link.)
const modelListError = (e: unknown) => askedError("models", e);
const providerListError = (e: unknown) => askedError("providers", e);
let watchingHosts = false;
const watchHostsOnFirstUse = () => watchHostLists();
const hostModels = createHostLists<ModelInfo[]>((hostId) => callHost<ModelInfo[]>(hostId ?? "", "models"), { onFirstUse: watchHostsOnFirstUse, plainError: modelListError });
// Kept separate from the chat list: a real-time endpoint is not a chat model.
const computerModels = createHostLists<ModelInfo[]>((hostId, refresh) => {
  const args = { computerUse: true, refresh };
  return useApp.getState().unified && hostId ? callHost<ModelInfo[]>(hostId, "models", args) : api.models(args);
}, { onFirstUse: watchHostsOnFirstUse, plainError: modelListError });
const hostProviders = createHostLists<ProviderStatus[]>((hostId) => callHost<ProviderStatus[]>(hostId ?? "", "providers"), { onFirstUse: watchHostsOnFirstUse, plainError: providerListError });
function watchHostLists() {
  if (watchingHosts) return;
  watchingHosts = true;
  const seen = hostListsWatch();
  const look = () => {
    const { unified, unifiedHosts, settingsHostId } = useApp.getState();
    for (const signal of seen({ remote: { unified, settingsHost: settingsHostId ?? undefined, unifiedHosts: unified ? unifiedHosts : [] } })) {
      if (signal.kind === "reset") {
        hostModels.reset(signal.key);
        computerModels.reset(signal.key);
        hostProviders.reset(signal.key);
      } else {
        hostModels.reloadIfUsed(signal.key);
        computerModels.reloadIfUsed(signal.key);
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
  computerModels.resetAll();
  hostProviders.resetAll();
  setAskedMeta("models", IDLE_ASKED);
  setAskedMeta("providers", IDLE_ASKED);
  setAskedMeta("skills", IDLE_ASKED);
});
const EMPTY_HOST_LIST: HostListEntry<never> = Object.freeze({ loading: false });
const noSubscribe = () => () => {};
const noEntry = () => EMPTY_HOST_LIST;
/**
 * One computer's list and its last load error, using `lists.getter(hostId)` so `useSyncExternalStore`
 * receives a referentially stable snapshot object. Never falls back to another computer's list.
 */
export function useHostList<T>(lists: ReturnType<typeof createHostLists<T>>, hostId: string | null): HostListState<T> {
  const entry = useSyncExternalStore(
    hostId ? lists.subscribe(hostId) : noSubscribe,
    hostId ? lists.getter(hostId) : (noEntry as () => HostListEntry<T>),
  );
  const reload = useCallback(() => (hostId ? lists.reload(hostId) : Promise.resolve()), [lists, hostId]);
  return useMemo(() => ({ value: entry.value, error: entry.error, loading: entry.loading, reload }), [entry, reload]);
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
/** Display name and disconnected status for the computer a list hook targets. */
export function useListHostMeta(hostId?: string | null, fallbackName?: string): { name?: string; disconnected: boolean } {
  const unified = useApp((state) => state.unified);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const pairings = useApp((state) => state.pairings);
  const pairing = useApp((state) => state.pairing);
  const settingsHostId = useApp((state) => state.settingsHostId);
  return useMemo(
    () => resolveListHostMeta({ unified, unifiedHosts, pairings, pairing, settingsHostId }, hostId, fallbackName),
    [unified, unifiedHosts, pairings, pairing, settingsHostId, hostId, fallbackName],
  );
}
/**
 * The models a picker for a bot, chat, routine or task shows: those of the computer it runs on (its
 * `hostId` in the unified view), never another computer's. Returns `{ value, error, loading, reload }`.
 */
export function useModelsFor(hostId: string | null | undefined, computerUse = false): HostListState<ModelInfo[]> {
  const listHost = useItemListHost(hostId);
  const revision = useApp((state) => state.parts.revs?.providers);
  const settingsId = useApp((state) => state.unified ? state.settingsHostId ?? state.pairing?.serverId : state.pairing?.serverId);
  const settingsModels = useAskedState("models", revision, loadModels, !listHost && !computerUse);
  const own = useHostList(hostModels, computerUse ? null : listHost);
  const computerId = computerUse ? listHost ?? settingsId ?? null : null;
  const computer = useHostList(computerModels, computerId);
  useEffect(() => {
    if (computerId && !useApp.getState().unified) computerModels.reloadIfUsed(computerId);
  }, [computerId, revision]);
  return computerUse ? computer : listHost ? own : settingsModels;
}
export function refreshComputerModels(id: string | null | undefined) {
  return id ? computerModels.reload(id, true) : Promise.resolve();
}
/** The providers of the computer an item runs on, as for useModelsFor. */
export function useProvidersFor(hostId: string | null | undefined): HostListState<ProviderStatus[]> {
  const listHost = useItemListHost(hostId);
  const revision = useApp((state) => state.parts.revs?.providers);
  const settingsProviders = useAskedState("providers", revision, loadProviders, !listHost);
  const own = useHostList(hostProviders, listHost);
  return listHost ? own : settingsProviders;
}
/** The host ID that supplied the currently cached `useProviders()` list (used to bind provider writes to their source host). */
export function useProvidersHostId(): string | null {
  return useApp((state) => state.providersHostId ?? null);
}
export function useSkills(active = true): SkillInfo[] | undefined {
  const revision = usePart("skills");
  return useAskedState("skills", revision, loadSkills, active).value;
}
/** Asks the computer again for a list after the phone changed something behind it. */
export async function refresh(name: AskedName, explicitHostId?: string | null) {
  const { unified } = useApp.getState();
  const targetHostId = explicitHostId !== undefined ? explicitHostId : currentAskedHostId();
  if (name === "models") {
    await refreshOne("models", targetHostId, unified, loadModels);
  } else if (name === "providers") {
    await Promise.all([
      refreshOne("providers", targetHostId, unified, loadProviders),
      refreshOne("models", targetHostId, unified, loadModels),
    ]);
  } else {
    await refreshOne("skills", targetHostId, unified, loadSkills);
  }
}

export type RoutineEntry = { id: string; chat: ChatSummary; entry: ChatSchedule; bot?: Bot };
/** The host records who may change, copy or run a routine from routine-owner-v1 onward. */
export function useOwnsRoutine(routine: RoutineEntry | undefined) {
  const meta = usePart("meta");
  if (meta?.you?.kind !== "member" || !meta.capabilities?.includes("routine-owner-v1")) return true;
  return (routine?.chat.createdBy ?? routine?.entry.createdBy) === meta.you.memberId;
}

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
