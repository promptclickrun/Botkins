// Notifications and Live Activities on this phone.
//
// The computer sends them (link-host/push.mjs) through the relay's push route. This file is the
// phone's half: it asks iOS for permission and for the address Apple delivers to, tells the
// computer, keeps the key the notification extension opens sealed alerts with, says when the app
// is in front (so the computer stays quiet about the chat on screen), opens the right chat when a
// notification is tapped, and runs the Live Activities while the app is open: one for all Botkins on
// a computer that names "activity-all-v1", one per Botkin on one that names only "activity-bots-v1"
// (src/state/cards.ts, docs/live-cards.md), else one per chat. When a push wakes the app in the background, it answers what bots asked the phone
// (src/state/device.ts) and sends answers given on a card or a notification (src/state/answers.ts).
import * as Application from "expo-application";
import { type Href, router } from "expo-router";
import { createResponseDeduper } from "@/features/chat/chatNavigation";
import { openChat } from "@/features/chat/navigate";
import { keep, readKept } from "@/state/keep";
import { AppState, Platform } from "react-native";
import { create } from "zustand";
import { Activities } from "../../modules/botkins-activity";
import { count } from "./ledger";
import { lookOf } from "@/data/botLook";
import { type Pairing, pushKeyOf } from "@/link/client";
import type { ActivityState, PushPrefs, RunSummary } from "@/link/types";
import { activityView, LINGER_MS } from "./activity";
import { ACTIVITY_MIN_INTERVAL_MS, ACTIVITY_QUIET_MS, activityMilestone, cardMarks, createCoalescedPacer } from "./activityPace";
import { sendAnswers, startAnswers } from "./answers";
import { ALL_CARD, cardOver } from "../../link-host/cards.mjs";
import { botsWithWork, hasWork, MAX_CARDS, phoneCard } from "./cards";
import { answerPendingAsks } from "./device";
import { api, attempt, callHost, chatOnScreen, holdBackgroundLink, isSavedStorageLocked, isUnifiedActive, onChatOnScreen, pooledEntries, restIfAway, switchComputer, syncForPush, tellOthers, wakeForNotification } from "./link";
import { buildPushKeyDiagnostics, buildPushKeyEntries, collectPushPairings, hasPushKeyMaterial, onProfilePairingsChanged, parseWantedFlag, planPushKeySync, type PushKeyDiagnosticExpected, readProfilePairings } from "./pushKeys";
import { hostPushRecords, mergePushPrefs, planBotMuteUpdate, planPushPrefsUpdate, PUSH_DEFAULTS } from "./pushPrefs";
import { routeForNotification } from "./pushRouting";
import { hostOfId, idForHost, unscopeId } from "./unified";
import { whenLaunchOpen } from "./launchGate";
import { useApp } from "./store";
import { useMemo } from "react";
import { createRegistrar, widgetOnlyWake } from "./pushRegistrar";

const KEY = "botkins.push.v1";
const TASK = "botkins-push";

type Notifications = typeof import("expo-notifications");
type TaskManager = typeof import("expo-task-manager");
/** The native halves, or null in a build made before they were added. */
function load(): { Notifications: Notifications; TaskManager: TaskManager } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return { Notifications: require("expo-notifications") as Notifications, TaskManager: require("expo-task-manager") as TaskManager };
  } catch {
    return null;
  }
}
const native = Platform.OS === "ios" ? load() : null;

export type PushStatus = "off" | "on" | "denied" | "unsupported";
type PushStore = {
  /** The person turned notifications on for this phone. Kept on the phone, so a new pairing sets them up again. */
  wanted: boolean;
  status: PushStatus;
  /** One plain sentence when setting up failed. */
  problem: string | null;
  /** Native error from the most recent push-key keychain write, if any. */
  lastKeySyncError: string | null;
  /** Timestamp (ms) of the most recent push-key keychain write attempt. */
  lastKeySyncAt: number | null;
};
export const usePush = create<PushStore>(() => ({ wanted: false, status: native ? "off" : "unsupported", problem: null, lastKeySyncError: null, lastKeySyncAt: null }));

export const pushDefaults: PushPrefs = PUSH_DEFAULTS;
/** This phone's choices as the computer(s) hold them, or null while notifications are off. */
export function usePushPrefs(): PushPrefs | null {
  const pairing = useApp((state) => state.pairing);
  const pairings = useApp((state) => state.pairings);
  const unified = useApp((state) => state.unified);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const phones = useApp((state) => state.parts.phones);
  return useMemo(() => {
    if (!pairing) return null;
    if (!unified) return phones?.[pairing.deviceId]?.push ?? null;
    const includedIds = new Set(unifiedHosts.filter((h) => h.included).map((h) => h.id));
    const includedPairings = pairings.filter((p) => includedIds.has(p.serverId));
    return mergePushPrefs(hostPushRecords(phones, includedPairings.length ? includedPairings : [pairing]));
  }, [pairing, pairings, unified, unifiedHosts, phones]);
}
/** Whether news from routines counts on this phone: its own Routines switch. On until it is turned off. */
export const useRoutineNews = (): boolean => usePushPrefs()?.routines !== false;

/**
 * Updates push prefs on the active host, or across every connected included host in unified mode
 * (splitting host-scoped `bots.ids` and `mutedBots` to each owning host with unscoped IDs).
 */
export async function updatePushPrefs(patch: Partial<PushPrefs>): Promise<void> {
  if (!isUnifiedActive()) {
    await api["link.push.prefs"](patch);
    return;
  }
  const primaryId = useApp.getState().pairing?.serverId ?? null;
  const targets = pooledEntries().filter(
    (e) => e.link === "online" && e.parts.meta?.capabilities.includes("push-v1") && e.parts.phones?.[e.pairing.deviceId]?.push != null,
  );
  if (!targets.length) {
    await api["link.push.prefs"](patch);
    return;
  }
  const plans = planPushPrefsUpdate(
    patch,
    targets.map((t) => ({ serverId: t.pairing.serverId })),
    primaryId,
  );
  await Promise.all(plans.map(({ serverId, prefs }) => callHost(serverId, "link.push.prefs", prefs)));
}

/**
 * Mutes or unmutes a single bot on this phone by writing `mutedBots` to the bot's owning host
 * with unscoped bot IDs (handles both single-host and unified mode).
 */
export async function setBotNotificationsMuted(botId: string, muted: boolean): Promise<void> {
  const state = useApp.getState();
  const primaryId = state.pairing?.serverId ?? null;
  if (!isUnifiedActive()) {
    const current = state.pairing ? (state.parts.phones?.[state.pairing.deviceId]?.push?.mutedBots ?? []) : [];
    const next = new Set(current);
    if (muted) next.add(botId);
    else next.delete(botId);
    await api["link.push.prefs"]({ mutedBots: [...next] });
    return;
  }
  const entries = pooledEntries();
  const currentScoped: string[] = [];
  for (const e of entries) {
    const push = state.parts.phones?.[e.pairing.deviceId]?.push;
    if (push?.mutedBots) currentScoped.push(...push.mutedBots);
  }
  const plan = planBotMuteUpdate(botId, muted, currentScoped, primaryId);
  if (!plan) return;
  await callHost(plan.serverId, "link.push.prefs", { mutedBots: plan.mutedBots });
}

const canPush = () => !useApp.getState().hostedDemo && !!useApp.getState().parts.meta?.capabilities.includes("push-v1");
/**
 * Which cards this phone asks for: one for all Botkins ("activity-all-v1"), one per Botkin
 * ("activity-bots-v1"), or null for one per chat. Each needs the computer to name it and this build to draw it.
 */
let customWidget: boolean | undefined;

/** Share the same iOS installation read as the widget writer. */
export function reportCustomWidget(installed: boolean) {
  if (customWidget === installed) return;
  customWidget = installed;
  if (usePush.getState().wanted) void register();
}

function widgetInterest(capabilities?: readonly string[]) {
  return capabilities?.includes("widget-wakes-v1") ? customWidget : undefined;
}

function cardMode(): "all" | "bots" | null {
  const capabilities = useApp.getState().parts.meta?.capabilities ?? [];
  if (capabilities.includes("activity-all-v1") && typeof Activities?.startAllCard === "function") return "all";
  if (capabilities.includes("activity-bots-v1") && typeof Activities?.startCard === "function") return "bots";
  return null;
}
/** How long a card whose chats have all ended stays on the Lock Screen, in seconds (the computer's end push says the same). */
const OVER_SECONDS = 240;
const base64 = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

/** `work`, or a failure with `message` when it has not settled in `ms`. Apple's registration can stay silent with no network. */
function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

let startToken: string | undefined;
let wantedLocked = false;

async function loadWanted(): Promise<boolean> {
  let saved: string | null;
  try {
    saved = await readKept(KEY);
    wantedLocked = false;
  } catch {
    wantedLocked = true;
    return false;
  }
  if (parseWantedFlag(saved)) {
    usePush.setState({ wanted: true });
    return true;
  }
  return usePush.getState().wanted;
}

/**
 * Tells the computer where Apple delivers for this phone. Quiet when nothing changed. A token that
 * arrives through the push token listener is passed in as `given`: asking iOS for it again would
 * fire that listener again (src/state/pushRegistrar.ts has why).
 */
const registrar = createRegistrar({
  async prepare() {
    if (wantedLocked) await loadWanted();
    // Never unregister a phone simply because protected storage was locked at background launch.
    if (wantedLocked) return false;
    const { pairing, link, parts } = useApp.getState();
    // A computer that still holds this phone's address after notifications were turned off (the phone
    // was using another computer then) is told now.
    if (native && pairing && link === "online" && canPush() && !usePush.getState().wanted && parts.phones?.[pairing.deviceId]?.push) {
      void api["link.push.unregister"]().catch(() => {});
      return false;
    }
    if (!native || !pairing || link !== "online" || !usePush.getState().wanted || !canPush()) return false;
    const permission = await native.Notifications.getPermissionsAsync();
    if (!permission.granted) {
      usePush.setState({ status: permission.canAskAgain ? "off" : "denied" });
      return false;
    }
    // The notification and widget extensions open sealed alerts and cards with these keys, one for
    // each paired computer (local and profile), so content from any paired host opens cleanly.
    // Each key is derived from its pairing and never leaves the phone.
    await saveKeys(currentPushPairings());
    if (unsealed.size > 0) {
      sealRetryAttempt = 0;
      clearSealRetry();
      void followActivities();
    }
    return true;
  },
  async osToken() {
    const token = await within(native!.Notifications.getDevicePushTokenAsync(), 15_000, "Apple didn't give this phone an address for notifications. Check the connection and try again.");
    return token.type === "ios" && typeof token.data === "string" ? token.data : null;
  },
  async said(token) {
    const { pairing, parts } = useApp.getState();
    const pooled = isUnifiedActive()
      ? pooledEntries()
          .filter((e) => e.link === "online" && e.parts.meta?.capabilities.includes("push-v1"))
          .map((e) => e.pairing.serverId + ":" + widgetInterest(e.parts.meta?.capabilities))
          .sort()
          .join(",")
      : "";
    return [pairing?.serverId, pairing?.deviceId, pooled, token, await pushEnv(), startToken ?? "", cardMode(), widgetInterest(parts.meta?.capabilities)].join();
  },
  async send(token) {
    const cards = cardMode();
    const payload = { token, env: await pushEnv(), ...(startToken && { start: startToken }), ...(cards && { cards }) };
    if (isUnifiedActive()) {
      const online = pooledEntries().filter((e) => e.link === "online" && e.parts.meta?.capabilities.includes("push-v1"));
      await Promise.all(online.map((e) => callHost(e.pairing.serverId, "link.push.register", { ...payload, customWidget: widgetInterest(e.parts.meta?.capabilities) })));
      return;
    }
    await api["link.push.register"]({ ...payload, customWidget: widgetInterest(useApp.getState().parts.meta?.capabilities) });
  },
  sent() {
    usePush.setState({ status: "on", problem: null });
    tellPresence();
  },
  failed(error) {
    usePush.setState({ problem: error instanceof Error ? error.message : "Notifications could not be set up." });
  },
});

// Only a development build can say it is on Apple's test service: its signing profile says
// "development". A build from TestFlight or the App Store carries no profile to read (the answer
// is null) and is always on production.
async function pushEnv(): Promise<"sandbox" | "production"> {
  return (await Application.getIosPushNotificationServiceEnvironmentAsync()) === "development" ? "sandbox" : "production";
}

function register(force = false, given?: string) {
  return registrar.register(force, given);
}

/** Turns notifications on: asks iOS when it has to, then tells the computer. Resolves to how it went. */
export async function enablePush(): Promise<PushStatus> {
  if (!native) return "unsupported";
  let permission = await native.Notifications.getPermissionsAsync();
  if (!permission.granted && permission.canAskAgain) permission = await native.Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowBadge: true, allowSound: true } });
  if (!permission.granted) {
    usePush.setState({ status: "denied" });
    return "denied";
  }
  await keep(KEY, JSON.stringify({ wanted: true }));
  wantedLocked = false;
  usePush.setState({ wanted: true, problem: null });
  await register(true);
  return usePush.getState().status;
}

export async function disablePush() {
  await keep(KEY, JSON.stringify({ wanted: false }));
  wantedLocked = false;
  usePush.setState({ wanted: false, status: native ? "off" : "unsupported", problem: null });
  registrar.reset();
  savedKeyMap.clear();
  unsealed.clear();
  clearSealRetry();
  await saveKeys([]).catch((error) => {
    const message = error instanceof Error ? error.message : "Could not remove the Live Activity keys.";
    usePush.setState({ lastKeySyncError: message, problem: message });
  });
  if (useApp.getState().link === "online") await api["link.push.unregister"]().catch(() => {});
  // Every other paired computer has this phone's address too.
  void tellOthers("link.push.unregister");
}

const savedKeyMap = new Map<string, string>();
let keySync: Promise<{ ok: boolean; error: string | null }> | null = null;
let keySyncQueued = false;
let keySyncQueuedManual = false;
let keySyncQueuedAllowEmpty = false;

function currentPushPairings(): Pairing[] {
  const state = useApp.getState();
  return collectPushPairings({
    active: state.hostedDemo ? null : state.pairing,
    pooled: pooledEntries().map((entry) => entry.pairing),
    local: state.pairings,
    profile: readProfilePairings(),
  });
}

/** Keeps one key for each paired computer (local and profile) where the extensions read them (none removes them all). */
async function saveKeys(pairings: Pairing[]): Promise<boolean> {
  if (!Activities || useApp.getState().hostedDemo) return false;
  const entries = buildPushKeyEntries(pairings);
  // Preserve existing keys when pairings have no crypto material (e.g. partial test stand-ins).
  if (pairings.length > 0 && entries.length === 0) return false;
  if (typeof Activities.setPushKeys === "function") await Activities.setPushKeys(entries);
  // A build from before several computers keeps one key: the one of the computer in use.
  else {
    const active = useApp.getState().pairing;
    const fallback = active && hasPushKeyMaterial(active) ? active : pairings.find(hasPushKeyMaterial);
    await Activities.setPushKey(fallback ? base64(pushKeyOf(fallback)) : null);
  }
  savedKeyMap.clear();
  for (const entry of entries) savedKeyMap.set(entry.host, entry.key);
  usePush.setState({ lastKeySyncError: null, lastKeySyncAt: Date.now() });
  return true;
}

/** Non-secret list of the push key accounts this phone expects in BotkinsKeychainGroup. */
export function expectedPushKeys(): PushKeyDiagnosticExpected[] {
  return buildPushKeyDiagnostics(currentPushPairings());
}

/** Serializes all push-key writes through `keySync` and never wipes keys when unbooted, locked, or empty on manual sync. */
async function runSerializedKeySync(options: { requireWanted: boolean; allowEmpty: boolean; notify: boolean }): Promise<{ ok: boolean; error: string | null }> {
  if (!Activities) return { ok: false, error: "Native Live Activity module is unavailable." };
  const initialState = useApp.getState();
  const initialPlan = planPushKeySync({
    booted: initialState.booted,
    storageLocked: isSavedStorageLocked(),
    wanted: usePush.getState().wanted,
    requireWanted: options.requireWanted,
    allowEmpty: options.allowEmpty,
    pairings: currentPushPairings(),
  });
  if (!initialPlan.run) return { ok: false, error: initialPlan.error };
  if (keySync) {
    keySyncQueued = true;
    if (!options.requireWanted) keySyncQueuedManual = true;
    if (options.allowEmpty) keySyncQueuedAllowEmpty = true;
    const result = await keySync;
    if (options.notify && result.ok && unsealed.size > 0) {
      sealRetryAttempt = 0;
      clearSealRetry();
      void followActivities();
    }
    return result;
  }
  let manualPass = !options.requireWanted;
  let allowEmptyPass = options.allowEmpty;
  let lastResult: { ok: boolean; error: string | null } = { ok: false, error: null };
  keySync = (async () => {
    do {
      keySyncQueued = false;
      const requireWanted = !manualPass;
      const allowEmpty = allowEmptyPass;
      manualPass = false;
      allowEmptyPass = false;
      const state = useApp.getState();
      const pairings = currentPushPairings();
      const plan = planPushKeySync({
        booted: state.booted,
        storageLocked: isSavedStorageLocked(),
        wanted: usePush.getState().wanted,
        requireWanted,
        allowEmpty,
        pairings,
      });
      if (!plan.run) {
        lastResult = { ok: false, error: plan.error };
      } else {
        try {
          const saved = await saveKeys(pairings);
          lastResult = { ok: saved, error: saved ? null : "No paired computer has key material yet." };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          usePush.setState({ lastKeySyncError: message, lastKeySyncAt: Date.now() });
          lastResult = { ok: false, error: message };
        }
      }
      if (keySyncQueuedManual) {
        manualPass = true;
        keySyncQueuedManual = false;
      }
      if (keySyncQueuedAllowEmpty) {
        allowEmptyPass = true;
        keySyncQueuedAllowEmpty = false;
      }
    } while (keySyncQueued && (manualPass || usePush.getState().wanted));
    return lastResult;
  })().finally(() => {
    keySync = null;
    keySyncQueuedManual = false;
    keySyncQueuedAllowEmpty = false;
  });
  const result = await keySync;
  if (options.notify && result.ok && unsealed.size > 0) {
    sealRetryAttempt = 0;
    clearSealRetry();
    void followActivities();
  }
  return result;
}

/** Forces an immediate serialized keychain sync of current push keys and reports any error. */
export async function syncPushKeysNow(): Promise<{ ok: boolean; error: string | null }> {
  return runSerializedKeySync({ requireWanted: false, allowEmpty: false, notify: true });
}

/** Serialized push-key sync across local, pooled, and profile pairings. */
async function syncKeys(notify = true): Promise<boolean> {
  const result = await runSerializedKeySync({ requireWanted: true, allowEmpty: true, notify });
  return result.ok;
}

/** Re-syncs push keys when the in-memory set or shared keychain disagrees with current pairings. */
async function syncKeysIfNeeded(): Promise<boolean> {
  if (!Activities || !usePush.getState().wanted) return false;
  const state = useApp.getState();
  if (!state.booted || isSavedStorageLocked()) return false;
  const expected = buildPushKeyEntries(currentPushPairings());
  const mismatch =
    expected.length !== savedKeyMap.size ||
    expected.some((entry) => savedKeyMap.get(entry.host) !== entry.key);
  const activeHost = state.pairing?.serverId ?? null;
  if (mismatch || (activeHost && (await hasNativePushKey(activeHost)) === false)) {
    return syncKeys();
  }
  return true;
}

// ── Presence: the computer says nothing about a chat that is on screen ──────────────────────────

let presence = "";
function tellPresence() {
  if (useApp.getState().link !== "online" || !usePush.getState().wanted || !canPush()) return;
  const active = AppState.currentState === "active";
  const chatId = active ? chatOnScreen() : undefined;
  if (isUnifiedActive()) {
    const primaryId = useApp.getState().pairing?.serverId ?? null;
    const online = pooledEntries().filter((e) => e.link === "online" && e.parts.meta?.capabilities.includes("push-v1"));
    const now = active + ":" + (chatId ?? "") + ":" + online.map((e) => e.pairing.serverId).join(",");
    if (now === presence) return;
    presence = now;
    const chatHost = chatId ? hostOfId(chatId, primaryId) : null;
    for (const entry of online) {
      const rawChat = chatId && chatHost === entry.pairing.serverId ? unscopeId(chatId) : undefined;
      void callHost(entry.pairing.serverId, "link.push.presence", active, rawChat).catch(() => {
        presence = "";
      });
    }
    return;
  }
  const now = active + ":" + (chatId ?? "");
  if (now === presence) return;
  presence = now;
  void api["link.push.presence"](active, chatId).catch(() => {
    presence = "";
  });
}

// ── Opening the chat a notification is about ────────────────────────────────────────────────────

function chatOf(response: import("expo-notifications").NotificationResponse): string | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const id = payload?.chatId ?? (request.content.data as Record<string, unknown> | undefined)?.chatId;
  return typeof id === "string" && id ? id : undefined;
}
/** The computer an alert came from, as the notification extension found out by which key opened it. */
function hostOf(response: import("expo-notifications").NotificationResponse): string | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const host = payload?.host ?? (request.content.data as Record<string, unknown> | undefined)?.host;
  return typeof host === "string" && host ? host : undefined;
}
/** The space an alert is about ("space-alerts-v1"), and the panel when it is about one. */
function spaceOf(response: import("expo-notifications").NotificationResponse): { spaceId?: string; panelId?: string } {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const data = request.content.data as Record<string, unknown> | undefined;
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return { spaceId: text(payload?.spaceId ?? data?.spaceId), panelId: text(payload?.panelId ?? data?.panelId) };
}
/** The task a "task" alert is about ("task-factory-v1"). */
function taskOf(response: import("expo-notifications").NotificationResponse): string | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const id = payload?.taskId ?? (request.content.data as Record<string, unknown> | undefined)?.taskId;
  return typeof id === "string" && id ? id : undefined;
}
/** The goal a "goal-letter" alert is about ("goal-workspaces-v1"). */
function goalOf(response: import("expo-notifications").NotificationResponse): string | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const id = payload?.goalId ?? (request.content.data as Record<string, unknown> | undefined)?.goalId;
  return typeof id === "string" && id ? id : undefined;
}
function kindOf(response: import("expo-notifications").NotificationResponse): string | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const kind = payload?.kind ?? (request.content.data as Record<string, unknown> | undefined)?.kind;
  if (typeof kind === "string" && kind) return kind;
  return request.content.categoryIdentifier === "botkins_team" ? "team" : undefined;
}
/** A proactive alert that offers something ("proactive-team-v1"): the bot and the run its notification names, for "Take care of it". */
function alertOf(response: import("expo-notifications").NotificationResponse): { bot: string; run: string } | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const data = request.content.data as Record<string, unknown> | undefined;
  const bot = payload?.alertBot ?? data?.alertBot;
  const run = payload?.alertRun ?? data?.alertRun;
  return typeof bot === "string" && bot && typeof run === "string" && run ? { bot, run } : undefined;
}
/**
 * "Take care of it" on an alert's notification: the computer is asked once the link is up. The alert's chat opens
 * meanwhile; the work chat it starts never takes the screen.
 */
export function takeAlert(alert: { bot: string; run: string }, serverId?: string) {
  const send = () => void attempt(api.proactiveAct(alert.bot, alert.run, "take"));
  const ready = (state: ReturnType<typeof useApp.getState>) => !state.hostedDemo && state.link === "online" && state.pairing?.serverId === serverId;
  if (ready(useApp.getState())) return void send();
  const timer = setTimeout(() => stop(), 20_000);
  const stop = useApp.subscribe((state) => {
    if (!ready(state)) return;
    stop();
    clearTimeout(timer);
    void send();
  });
}
function requestIdOf(response: import("expo-notifications").NotificationResponse): string | undefined {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const id = payload?.requestId ?? (request.content.data as Record<string, unknown> | undefined)?.requestId;
  return typeof id === "string" && id ? id : undefined;
}
function nodeJobOf(response: import("expo-notifications").NotificationResponse): boolean {
  const request = response.notification.request;
  const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
  const data = request.content.data as Record<string, unknown> | undefined;
  return payload?.nodeJob === true || data?.nodeJob === true;
}
/** A notification's actions that answer a bot where they are (the native side queues them; src/state/answers.ts sends them). */
const ANSWERED_THERE = /^(approve|remember|deny|reply|choice\.\d)$/;
const handledResponses = createResponseDeduper();
function openFrom(response: import("expo-notifications").NotificationResponse | null) {
  if (!response || !native || !handledResponses.claim(response)) return;
  wakeForNotification();
  const chatId = chatOf(response);
  const requestId = requestIdOf(response);
  const host = hostOf(response);
  const kind = kindOf(response);
  const nodeJob = nodeJobOf(response);
  native.Notifications.clearLastNotificationResponse();
  if (ANSWERED_THERE.test(response.actionIdentifier)) return;
  const about = spaceOf(response);
  // The app may still be starting: the target opens once the pairing is read. An alert from another
  // paired computer makes the phone use that computer first.
  const go = () => {
    const state = useApp.getState();
    if (state.hostedDemo) return;
    const primaryId = state.pairing?.serverId ?? null;
    const inUnifiedPool = !!state.unified && !!host && state.unifiedHosts.some((h) => h.id === host && h.included);
    const scope = (raw: string | undefined) => (raw && inUnifiedPool && host ? idForHost(host, raw, primaryId) : raw);
    const decision = routeForNotification({
      chatId: scope(chatId),
      requestId: scope(requestId),
      host,
      kind,
      nodeJob,
      actionIdentifier: response.actionIdentifier,
      spaceId: scope(about.spaceId),
      panelId: scope(about.panelId),
      taskId: scope(taskOf(response)),
      goalId: scope(goalOf(response)),
      activeHostId: inUnifiedPool && host ? host : state.pairing?.serverId,
      pairedHostIds: state.pairings.map((pairing) => pairing.serverId),
      chatOnScreen: chatOnScreen(),
    });
    if (decision.switchHost) void switchComputer(decision.switchHost);
    if (response.actionIdentifier === "alert.take" && chatId) {
      const offered = alertOf(response);
      if (offered) {
        takeAlert(
          inUnifiedPool && host ? { bot: idForHost(host, offered.bot, primaryId), run: idForHost(host, offered.run, primaryId) } : offered,
          inUnifiedPool ? primaryId ?? undefined : decision.switchHost ?? state.pairing?.serverId,
        );
      }
    }
    const { route } = decision;
    if (!route) return;
    if (typeof route === "object" && route.pathname === "/chat/[id]") openChat(route.params.id);
    else router.push(route as unknown as Href);
  };
  const ready = () => void whenLaunchOpen().then(() => useApp.getState().pairing && go());
  if (useApp.getState().booted) ready();
  else {
    const stop = useApp.subscribe((state) => {
      if (!state.booted) return;
      stop();
      ready();
    });
  }
}

// ── Live Activities while the app is open ───────────────────────────────────────────────────────

/** What a chat's activity shows, from what the phone knows (src/state/activity.ts has the rules). */
export function activityStateOf(chatId: string, previews: boolean, previous?: ActivityState): ActivityState {
  const { parts, running } = useApp.getState();
  const summary = parts.runs?.filter((run) => run.chatId === chatId).reduce<RunSummary | undefined>((latest, run) => (!latest || run.time > latest.time ? run : latest), undefined);
  return activityView({
    run: running[chatId],
    summary,
    active: !!parts.live?.active.includes(chatId),
    asked: !!parts.live?.requests.some((request) => request.chatId === chatId),
    streaming: !!parts.live?.streams[chatId],
    previews,
    previous,
    now: Date.now(),
  });
}

const shown = new Map<string, ActivityState | null>(); // chat id → what its card last showed (null: a card this app didn't draw yet)
const over = new Map<string, number>(); // chat id → when its turn was seen to be over; the card stays a while
// Apple delivers a card's updates to an address of its own. The computer needs it to change the
// card while the app is closed, so it is passed on, and passed on again until the computer has it.
const addresses = new Map<string, string>(); // chat id → the card's address
const told = new Map<string, string>(); // chat id → the address the computer was last told

function tellAddresses() {
  if (useApp.getState().link !== "online") return;
  for (const [chatId, token] of addresses) {
    if (told.get(chatId) === token) continue;
    told.set(chatId, token);
    // A call that fails is tried again the next time the computer is reached.
    void api["link.push.activity"](chatId, token).catch(() => told.get(chatId) === token && told.delete(chatId));
  }
}

/**
 * Asks the phone which cards it has: a push may have started one while the app was closed, and an
 * address may have come when nothing was listening. Their addresses go to the computer.
 */
async function syncActivities() {
  if (!Activities || useApp.getState().hostedDemo) return;
  try {
    // A card that ended by itself (Apple ends one after hours) would otherwise stay on the Lock
    // Screen. Only with the app in front: a card that just ended keeps its final state a few minutes,
    // and this also runs when a push wakes the app in the background.
    if (AppState.currentState === "active") await Activities.dismissEnded?.();
    for (const { chatId, token } of await Activities.tokens()) addresses.set(chatId, token);
    for (const chatId of await Activities.running()) if (!shown.has(chatId)) shown.set(chatId, null);
  } catch {
    // An older build of the native part: the events still bring the addresses.
  }
  tellAddresses();
  void followActivities();
}

function forgetActivity(chatId: string) {
  shown.delete(chatId);
  drawn.delete(chatId);
  marked.delete(chatId);
  unsealed.delete(chatId);
  if (!unsealed.size) clearSealRetry();
  over.delete(chatId);
  addresses.delete(chatId);
  told.delete(chatId);
  if (useApp.getState().link === "online") void api["link.push.activity"](chatId, null).catch(() => {});
}

const same = (a: ActivityState | null | undefined, b: ActivityState) => !!a && a.phase === b.phase && a.label === b.label && a.steps === b.steps && a.startedAt === b.startedAt && a.finishedAt === b.finishedAt;

/**
 * Brings the cards up to date. While the app is in front iOS hides the Lock Screen card and the
 * Dynamic Island, so only milestones go then (a card starts, a phase changes: needs you, done,
 * failed). `leaving` is the one full update as the app leaves the foreground, so the card is right
 * the moment it shows again.
 */
async function followActivities(leaving = false) {
  if (!Activities || !usePush.getState().wanted || useApp.getState().hostedDemo) return;
  const { parts, running, pairing } = useApp.getState();
  const prefs = pairing ? parts.phones?.[pairing.deviceId]?.push : undefined;
  // Before the computer has said what is going on, nothing is known: a card is left as it is.
  if (!prefs?.activities || !parts.live || !useApp.getState().synced) return;
  const mode = cardMode();
  if (mode) return followCards(prefs.previews, mode, leaving);
  const active = new Set(parts.live.active ?? []);
  const front = AppState.currentState === "active";
  const quiet = front && !leaving;
  // A turn in the chat on screen gets a card; it goes on when the person leaves the app.
  const onScreen = chatOnScreen();
  if (front && onScreen && active.has(onScreen) && !shown.has(onScreen) && Activities.enabled()) {
    const chat = parts.chats?.find((item) => item.id === onScreen);
    const bot = parts.bots?.find((item) => item.id === chat?.botId);
    const run = running[onScreen];
    if (chat && bot && !chat.botIds && run?.status === "Working") {
      const look = lookOf(bot);
      const state = activityStateOf(onScreen, prefs.previews);
      shown.set(onScreen, state);
      try {
        await Activities.start({ chatId: onScreen, botId: bot.id, botName: bot.name, head: look.head, palette: look.palette, eyes: look.eyes ?? "oval", colors: look.colors ?? [] }, state);
      } catch {
        shown.delete(onScreen);
      }
    }
  }
  for (const chatId of [...shown.keys()]) {
    const state = activityStateOf(chatId, prefs.previews, shown.get(chatId) ?? undefined);
    if (!active.has(chatId)) {
      // The turn is over. The card says so (done, and how long it took) and stays: a new turn in
      // the chat takes it over, and after a while without one it goes.
      const since = over.get(chatId);
      if (since === undefined) over.set(chatId, Date.now());
      else if (Date.now() - since > LINGER_MS) {
        void Activities.end(chatId, null, 0).catch(() => {});
        forgetActivity(chatId);
        continue;
      }
    } else over.delete(chatId);
    if (same(shown.get(chatId), state)) continue;
    // Nobody sees the card now: it changes for a milestone only, and in full when the app leaves.
    if (quiet && !activityMilestone(shown.get(chatId), state)) continue;
    shown.set(chatId, state);
    count("liveActivityUpdates");
    void Activities.update(chatId, state).catch(() => {});
  }
}

// ── One card for all Botkins ("activity-all-v1"), or one per Botkin ("activity-bots-v1") ──────────

const drawn = new Map<string, string>(); // card key → what it last showed, as JSON
const marked = new Map<string, string>(); // card key → its milestones when last drawn (cardMarks)
const unsealed = new Set<string>(); // card key → drawn while pushKey was absent; retry sealing once key is saved
const SEAL_RETRY_MS = [1000, 2000, 4000, 8000, 15_000] as const;
let sealRetryTimer: ReturnType<typeof setTimeout> | null = null;
let sealRetryAttempt = 0;
let cardsRunning: Promise<void> | null = null;
let cardsPending: { previews: boolean; mode: "all" | "bots"; leaving: boolean } | null = null;

function clearSealRetry() {
  if (!sealRetryTimer) return;
  clearTimeout(sealRetryTimer);
  sealRetryTimer = null;
}

function scheduleSealRetry() {
  if (sealRetryTimer || !unsealed.size || AppState.currentState !== "active") return;
  if (sealRetryAttempt >= SEAL_RETRY_MS.length) return;
  const wait = SEAL_RETRY_MS[sealRetryAttempt++]!;
  sealRetryTimer = setTimeout(() => {
    sealRetryTimer = null;
    if (!unsealed.size || AppState.currentState !== "active") return;
    void followActivities();
  }, wait);
}

async function hasNativePushKey(host: string | null): Promise<boolean | null> {
  if (typeof Activities?.hasPushKey !== "function") return null;
  try {
    return await Activities.hasPushKey(host);
  } catch {
    return false;
  }
}

/**
 * Ensures the push key for `host` is saved in BotkinsKeychainGroup before sealing a card detail.
 * Returns false when sealing cannot be confirmed, so the card is not cached as sealed and retries.
 */
async function ensureKeyForSeal(host: string | null): Promise<boolean> {
  if (!Activities) return false;
  const entries = buildPushKeyEntries(currentPushPairings());
  const expected = host ? entries.find((entry) => entry.host === host) : entries[0];
  const nativeBefore = await hasNativePushKey(host);
  if (!expected) return nativeBefore ?? true;
  if (savedKeyMap.get(expected.host) === expected.key && nativeBefore !== false) return true;
  const synced = await syncKeys(false);
  if (!synced || savedKeyMap.get(expected.host) !== expected.key) return false;
  const nativeAfter = await hasNativePushKey(host);
  return nativeAfter !== false;
}

/**
 * While the app is in front, the phone draws the cards itself (the computer holds back then, and
 * takes over the moment the app leaves: the phone knows a turn's steps only for the chat on screen).
 * With one card for all Botkins it starts that card while something is at work; with one per
 * Botkin, a card for each Botkin at work. It brings each up to date, and ends a card with nothing
 * left on it. A card whose chats have all ended is left to the computer, which shows it done for a
 * minute and then ends it; one found already over when the app opens (left from before) is ended at
 * once. Any other card (a chat's, or a Botkin's from before the card for all) is ended once its
 * turn is over, or at once when there is a card for all.
 */
function followCards(previews: boolean, mode: "all" | "bots", leaving = false): Promise<void> {
  if (cardsRunning) {
    cardsPending = { previews, mode, leaving: leaving || !!cardsPending?.leaving };
    return cardsRunning;
  }
  cardsRunning = (async () => {
    let next: { previews: boolean; mode: "all" | "bots"; leaving: boolean } | null = { previews, mode, leaving };
    while (next) {
      const current = next;
      cardsPending = null;
      await runFollowCards(current.previews, current.mode, current.leaving);
      next = cardsPending;
    }
  })().finally(() => {
    cardsRunning = null;
  });
  return cardsRunning;
}

async function runFollowCards(previews: boolean, mode: "all" | "bots", leaving = false) {
  // In the background the computer draws the cards; the one exception is the full update as the app leaves.
  if (!Activities?.updateCard || !Activities.endCard || (AppState.currentState !== "active" && !leaving)) return;
  const quiet = AppState.currentState === "active" && !leaving;
  const state = useApp.getState();
  const known = { parts: state.parts, running: state.running, texts: state.texts };
  const host = state.pairing?.serverId ?? null;
  const active = new Set(state.parts.live?.active ?? []);
  const look = (botId: string) => {
    const bot = state.parts.bots?.find((item) => item.id === botId);
    return bot ? lookOf(bot) : undefined;
  };
  const cardOf = (key: string) => phoneCard(known, key === ALL_CARD ? null : key.slice(4), previews, Date.now(), key === ALL_CARD ? look : undefined);
  const justStarted = new Set<string>();
  let keyReady: boolean | undefined;
  const sealReady = async (hasDetail: boolean) => {
    if (!hasDetail) return true;
    if (keyReady === undefined) keyReady = await ensureKeyForSeal(host);
    return keyReady;
  };
  if (AppState.currentState === "active" && Activities.enabled()) {
    if (mode === "all") {
      const card = !shown.has(ALL_CARD) && hasWork(known) ? cardOf(ALL_CARD) : null;
      if (card && Activities.startAllCard) {
        const ready = await sealReady(!!card.detail);
        shown.set(ALL_CARD, null);
        drawn.set(ALL_CARD, JSON.stringify([card.state, ready ? card.detail : null]));
        marked.set(ALL_CARD, cardMarks(card.state, card.detail));
        try {
          await Activities.startAllCard(JSON.stringify(card.state), card.detail && JSON.stringify(card.detail), host, card.relevance);
          justStarted.add(ALL_CARD);
          if (card.detail && !ready) {
            unsealed.add(ALL_CARD);
            scheduleSealRetry();
          } else {
            unsealed.delete(ALL_CARD);
          }
        } catch {
          shown.delete(ALL_CARD);
          drawn.delete(ALL_CARD);
          unsealed.delete(ALL_CARD);
        }
      }
    } else {
      for (const botId of botsWithWork(known)) {
        const key = "bot:" + botId;
        if (shown.has(key) || [...shown.keys()].filter((item) => item.startsWith("bot:")).length >= MAX_CARDS) continue;
        const bot = state.parts.bots?.find((item) => item.id === botId);
        const card = bot && phoneCard(known, botId, previews);
        if (!bot || !card || !Activities.startCard) continue;
        const ready = await sealReady(!!card.detail);
        const face = lookOf(bot);
        shown.set(key, null);
        drawn.set(key, JSON.stringify([card.state, ready ? card.detail : null]));
        marked.set(key, cardMarks(card.state, card.detail));
        try {
          await Activities.startCard({ botId, botName: bot.name, head: face.head, palette: face.palette, eyes: face.eyes ?? "oval", colors: face.colors ?? [] }, JSON.stringify(card.state), card.detail && JSON.stringify(card.detail), host, card.relevance);
          justStarted.add(key);
          if (card.detail && !ready) {
            unsealed.add(key);
            scheduleSealRetry();
          } else {
            unsealed.delete(key);
          }
        } catch {
          shown.delete(key);
          drawn.delete(key);
          unsealed.delete(key);
        }
      }
    }
  }
  for (const key of [...shown.keys()]) {
    if (justStarted.has(key)) continue;
    const ours = mode === "all" ? key === ALL_CARD : key.startsWith("bot:");
    if (!ours) {
      if (key.startsWith("bot:") || key === ALL_CARD) {
        void Activities.endCard(key, 0).catch(() => {});
        forgetActivity(key);
      } else if (!active.has(key) || mode === "all") {
        void Activities.end(key, null, 0).catch(() => {});
        forgetActivity(key);
      }
      continue;
    }
    const card = cardOf(key);
    if (!card) {
      void Activities.endCard(key, 0).catch(() => {});
      forgetActivity(key);
      continue;
    }
    const text = JSON.stringify([card.state, card.detail]);
    // A card this app never drew (it was there when the app opened) whose chats have all ended.
    if (!drawn.has(key) && cardOver(card.state)) {
      void Activities.endCard(key, OVER_SECONDS).catch(() => {});
      forgetActivity(key);
      continue;
    }
    const retrySeal = unsealed.has(key) && !!card.detail;
    const ready = retrySeal ? await sealReady(true) : undefined;
    if (retrySeal && !ready) {
      const plainText = JSON.stringify([card.state, null]);
      const marks = cardMarks(card.state, card.detail);
      if (drawn.get(key) === plainText || (quiet && drawn.has(key) && marked.get(key) === marks)) {
        scheduleSealRetry();
        continue;
      }
      drawn.set(key, plainText);
      marked.set(key, marks);
      count("liveActivityUpdates");
      await Activities.updateCard(key, JSON.stringify(card.state), card.detail && JSON.stringify(card.detail), host, card.relevance).catch(() => {});
      scheduleSealRetry();
      continue;
    }
    if (!retrySeal && drawn.get(key) === text) continue;
    // Nobody sees the card now: it changes for a milestone only, and in full when the app leaves.
    const marks = cardMarks(card.state, card.detail);
    if (!retrySeal && quiet && drawn.has(key) && marked.get(key) === marks) continue;
    const sealedNow = ready ?? (await sealReady(!!card.detail));
    drawn.set(key, JSON.stringify([card.state, sealedNow ? card.detail : null]));
    marked.set(key, marks);
    count("liveActivityUpdates");
    await Activities.updateCard(key, JSON.stringify(card.state), card.detail && JSON.stringify(card.detail), host, card.relevance).catch(() => {});
    if (card.detail && !sealedNow) {
      unsealed.add(key);
      scheduleSealRetry();
    } else {
      unsealed.delete(key);
      if (!unsealed.size) {
        sealRetryAttempt = 0;
        clearSealRetry();
      }
    }
  }
}

// ── Answering on a notification ─────────────────────────────────────────────────────────────────

/**
 * The buttons a request's notification can have (docs/live-cards.md, section 6). The notification
 * extension picks the category from what it opened; the content extension (targets/notify-ui) adds
 * a question's choices. Each answer needs the phone unlocked; a risky approval opens the app.
 */
async function setCategories() {
  if (!native) return;
  const { Notifications } = native;
  const answer = { opensAppToForeground: false, isAuthenticationRequired: true };
  const open = { opensAppToForeground: true };
  const reply = { identifier: "reply", buttonTitle: "Reply…", textInput: { submitButtonTitle: "Send", placeholder: "Your answer" }, options: answer };
  try {
    await Promise.all([
      Notifications.setNotificationCategoryAsync("botkins_approve", [
        { identifier: "approve", buttonTitle: "Allow once", options: answer },
        { identifier: "remember", buttonTitle: "Allow for this chat", options: answer },
        { identifier: "deny", buttonTitle: "Deny", options: { ...answer, isDestructive: true } },
      ]),
      Notifications.setNotificationCategoryAsync("botkins_approve_once", [
        { identifier: "approve", buttonTitle: "Allow once", options: answer },
        { identifier: "deny", buttonTitle: "Deny", options: { ...answer, isDestructive: true } },
      ]),
      Notifications.setNotificationCategoryAsync("botkins_approve_risky", [
        { identifier: "approve.risky", buttonTitle: "Allow once", options: { ...open, isAuthenticationRequired: true } },
        { identifier: "deny", buttonTitle: "Deny", options: { ...answer, isDestructive: true } },
      ]),
      Notifications.setNotificationCategoryAsync("botkins_question", [reply, { identifier: "open", buttonTitle: "Open chat", options: open }]),
      Notifications.setNotificationCategoryAsync("botkins_open", [{ identifier: "open", buttonTitle: "Open to answer", options: open }]),
      // A proactive alert that offers to take care of something ("proactive-team-v1"). The button opens the app, which asks the
      // computer; "Not now" is on the alert itself. A tap on the notification opens the alert.
      Notifications.setNotificationCategoryAsync("botkins_alert", [{ identifier: "alert.take", buttonTitle: "Take care of it", options: { ...open, isAuthenticationRequired: true } }]),
    ]);
  } catch {
    // Notifications still arrive; they only open the app.
  }
}

// ── Starting up ─────────────────────────────────────────────────────────────────────────────────

if (native) {
  // A push that wakes the app in the background: a bot asked this phone something, or a chat alert
  // arrived with content-available so we can pull compact deltas before the person opens the thread.
  try {
    native.TaskManager.defineTask<import("expo-notifications").NotificationTaskPayload>(TASK, async task => {
      // Never interrupt an active foreground follow (or transition) with a background wake sync.
      if (AppState.currentState !== "background") {
        return native.Notifications.BackgroundNotificationTaskResult.NoData;
      }
      // Woken in the background, the link is at rest (or the app was just started): follow until one
      // sync has come back, so what follows reads the computer's state now, not what was held before.
      const releaseHold = holdBackgroundLink("push");
      try {
        const beforeChats = useApp.getState().chats;
        const { flushWidgets, widgetWriteCount } = await import("./widgets");
        const beforeWidgets = widgetWriteCount();
        await syncForPush(20_000, { prefetchChats: !widgetOnlyWake(task?.data) });
        const widgetsChanged = await flushWidgets(beforeWidgets).catch(() => {
          console.warn("Could not save the refreshed widget snapshot.");
          return false;
        });
        // The same wake brings a chat's card up to date (a turn ended while the app was closed) and
        // tells the computer the card's address, so it can change the card itself from then on.
        await syncActivities().catch(() => {});
        await sendAnswers();
        const answered = await answerPendingAsks().catch(() => 0);
        const refreshed = useApp.getState().chats !== beforeChats;
        return answered > 0 || refreshed || widgetsChanged
          ? native.Notifications.BackgroundNotificationTaskResult.NewData
          : native.Notifications.BackgroundNotificationTaskResult.NoData;
      } finally {
        releaseHold();
        // Back to rest: a phone in the background does no work for the link.
        restIfAway();
      }
    });
  } catch {
    // A task can be defined once; a reload defines it again.
  }
}

let started = false;
/** Called once when the app starts, after the saved pairing is read. */
export async function startPush() {
  if (started || !native) return;
  started = true;
  const { Notifications } = native;
  await loadWanted();

  // In front, the banner shows for other chats; the chat on screen already shows what arrived.
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const request = notification.request;
      const payload = request.trigger && "payload" in request.trigger ? (request.trigger.payload as Record<string, unknown> | undefined) : undefined;
      const state = useApp.getState();
      const primaryId = state.pairing?.serverId ?? null;
      const host = typeof payload?.host === "string" ? payload.host : undefined;
      const rawChat = typeof payload?.chatId === "string" ? payload.chatId : undefined;
      const screen = chatOnScreen();
      // In unified mode a remote computer's chat may be the one currently open on screen.
      const here =
        !!rawChat &&
        !!screen &&
        (state.unified && host
          ? idForHost(host, rawChat, primaryId) === screen
          : (!host || host === primaryId) && rawChat === screen);
      return { shouldShowBanner: !here, shouldShowList: !here, shouldPlaySound: !here, shouldSetBadge: false };
    },
  });
  Notifications.addNotificationResponseReceivedListener(openFrom);
  openFrom(Notifications.getLastNotificationResponse());
  void setCategories();
  startAnswers();
  // iOS hands over the token here, also as the answer to our own request for it. It is used as
  // given; asking for it again from here would fire this listener again, in a loop.
  Notifications.addPushTokenListener((token) => {
    if (token.type === "ios" && typeof token.data === "string") void register(false, token.data);
  });
  void Notifications.registerTaskAsync(TASK).catch(() => {});

  Activities?.addListener("token", ({ chatId, token }) => {
    addresses.set(chatId, token);
    if (!shown.has(chatId)) shown.set(chatId, null);
    tellAddresses();
  });
  Activities?.addListener("startToken", ({ token }) => {
    startToken = token;
    void register(true);
  });
  Activities?.addListener("ended", ({ chatId }) => forgetActivity(chatId));
  void syncActivities();

  const activityPacer = createCoalescedPacer({
    quietMs: ACTIVITY_QUIET_MS,
    minIntervalMs: ACTIVITY_MIN_INTERVAL_MS,
    // The first change after a quiet spell (a turn starting) goes at once, so the card starts
    // before the person can lock the phone; the updates that follow are paced.
    leading: true,
    run: () => void followActivities(),
  });

  let booted = useApp.getState().booted;
  let link = useApp.getState().link;
  let meta = useApp.getState().parts.meta;
  let pairing = useApp.getState().pairing;
  let pairings = useApp.getState().pairings;
  let unifiedSig = "";
  onProfilePairingsChanged(() => {
    if (usePush.getState().wanted) void syncKeys();
  });
  // Ensure profile.ts registers its pairings source even if push boots before any profile screen mounts.
  void import("./profile").catch(() => {});
  if (usePush.getState().wanted && booted) void syncKeys();
  useApp.subscribe((state, before) => {
    // Check pairing and boot changes before any streaming early-return so key sync is never skipped.
    if (state.booted !== booted || state.pairings !== pairings || state.pairing !== pairing) {
      booted = state.booted;
      pairings = state.pairings;
      pairing = state.pairing;
      if (usePush.getState().wanted) void syncKeys();
    }
    if (state.parts === before.parts && state.texts !== before.texts && state.running === before.running && state.chats === before.chats && state.unifiedHosts === before.unifiedHosts) return;
    const nextUnifiedSig = state.unified
      ? state.unifiedHosts
          .filter((h) => h.included)
          .map((h) => h.id + ":" + h.state)
          .join(",")
      : "";
    // The computer says what it can do in its first answer, a moment after the link is up.
    if (state.link !== link || state.parts.meta !== meta || nextUnifiedSig !== unifiedSig) {
      const came = state.link === "online" && link !== "online";
      const poolChanged = nextUnifiedSig !== unifiedSig;
      link = state.link;
      meta = state.parts.meta;
      unifiedSig = nextUnifiedSig;
      if (link === "online") {
        if (came || poolChanged) {
          presence = "";
          if (usePush.getState().wanted) void syncKeys();
          if (came) {
            // The computer may have restarted, or never got an address: every card's is passed on again.
            told.clear();
            void syncActivities();
            void sendAnswers();
          }
          if (poolChanged && usePush.getState().wanted) void register(false);
        }
        void register();
        tellPresence();
      }
    }
    // In the background (a push woke the app to sync) no foreground comes to run it: follow now.
    if (AppState.currentState === "active") activityPacer.schedule();
    else activityPacer.flushNow();
  });
  AppState.addEventListener("change", (next) => {
    tellPresence();
    if (next === "active") {
      if (wantedLocked) {
        void loadWanted().then((wanted) => {
          if (!wanted) return;
          void syncKeys();
          void register();
        });
      } else if (usePush.getState().wanted) {
        if (unsealed.size > 0) {
          sealRetryAttempt = 0;
          clearSealRetry();
          void syncKeys();
        } else {
          void syncKeysIfNeeded();
        }
      }
      void syncActivities();
      void sendAnswers();
    } else {
      // The card shows again now: one full update, not just the milestones sent while in front.
      clearSealRetry();
      activityPacer.cancel();
      void followActivities(true);
    }
  });
  onChatOnScreen(() => {
    tellPresence();
    activityPacer.flushNow();
  });
  void register();
}
