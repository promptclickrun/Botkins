// Answering what bots ask of this phone (the "asks" part), and telling the computer this phone's
// device access switches. What a tool reads goes only into its answer: never into a log, a toast,
// the store or the activity list.
import { Alert, AppState, Platform } from "react-native";
import { clearAgendas } from "@/device/agenda";
import { runDeviceTool } from "@/device/run";
import { devicePolicyForHost } from "@/device/policy";
import { APPLE_ACCESS, HOME_V2, cleanSources, isAppleSource, sameSources, toolOf } from "@/device/tools";
import { alarmAccess } from "@/features/alarms/phoneAlarms";
import type { DeviceAnswer, DeviceAsk } from "@/link/types";
import { ALARM_CAPABILITY } from "../../link-host/phone-alarms.mjs";
import { loadDevicePrefs, recordActivity, useDevicePrefs } from "./devicePrefs";
import { api, callHost, pooledEntries, wake } from "./link";
import { type AppState as PhoneState, useApp } from "./store";
import { parseScopedId } from "./unified";

/** An ask older than this is left alone: the bot has given up on it, or is about to. */
// As long as the computer waits for a tool the person finishes by hand (HANDS_MS in link-host/device.mjs).
const MAX_AGE = 150_000;

/** "member-device-v1": the computer lets a member's own phone serve that member's bots. */
export const MEMBER_DEVICE = "member-device-v1";
type Host = { pairing?: { member?: boolean } | null; parts: { meta?: PhoneState["parts"]["meta"] } };
/** Who this pairing is on its computer: "owner" or a member's id. */
const personOf = (host: Host) => (host.parts.meta?.you?.kind === "member" ? host.parts.meta.you.memberId : "owner");
/** A member pairing to a computer too old to route bots to a member's own phone. */
const memberBlocked = (host: Host) => (!!host.pairing?.member || host.parts.meta?.you?.kind === "member") && !host.parts.meta?.capabilities?.includes(MEMBER_DEVICE);

const started = new Set<string>();
// One read-only resumption on the next normal Link sync. No extra wake,
// listener, timer or prompt. The setter also requires the original grant.
const inspectAfterReconnect = new Map<string, number>();
/** One name for an ask on its computer. Its id is scoped or not by which computer is the main one, and that can change while it waits. */
function startedKey(ask: DeviceAsk) {
  const scoped = parseScopedId(ask.id);
  return JSON.stringify([scoped?.hostId ?? useApp.getState().pairing?.serverId, scoped?.rawId ?? ask.id]);
}
let queue: Promise<unknown> = Promise.resolve();

const deviceIds = () => {
  const ids = new Set<string>();
  const me = useApp.getState().pairing?.deviceId;
  if (me) ids.add(me);
  for (const entry of pooledEntries()) ids.add(entry.pairing.deviceId);
  return ids;
};
// Pin the answer to the computer that sent the ask, even if a title looks like a scoped ID.
function selectedTarget(ask: DeviceAsk) {
  const state = useApp.getState();
  const scoped = parseScopedId(ask.id);
  const serverId = scoped?.hostId ?? state.pairing?.serverId;
  const host = state.unified ? pooledEntries().find((entry) => entry.pairing.serverId === serverId) : state;
  const spec = toolOf(ask.tool);
  const source = spec?.source;
  const age = Date.now() - ask.at;
  const cap = isAppleSource(source) ? APPLE_ACCESS[source] : ALARM_CAPABILITY;
  if (isAppleSource(source)) {
    if (source === "homekit") {
      if (AppState.currentState !== "active") return null;
      if (ask.tool !== "phone_home_control" && (!host?.parts.meta?.capabilities?.includes(HOME_V2) || useDevicePrefs.getState().homekitV2 !== true)) return null;
    }
    const agent = parseScopedId(ask.botId);
    const chat = host?.parts.chats?.find(row => (parseScopedId(row.id)?.rawId ?? row.id) === ask.chatId);
    if (!chat || !host || chat.invited?.length || (chat.createdBy ?? "owner") !== personOf(host) || chat.hostDispatch) return null;
    // Only secondary computers use scoped IDs in unified view.
    const primary = serverId === state.pairing?.serverId;
    if (Platform.OS !== "ios" || ask.attended !== true || !ask.chatId || !ask.botId || !Number.isFinite(age) || age < -5000 ||
        !host?.parts.meta?.capabilities?.includes("device-policy-v1") || !ask.args || ask.args.deviceId !== ask.deviceId ||
        (primary ? !!scoped || !!agent : !state.unified || !scoped || agent?.hostId !== serverId)) return null;
  }
  if (!serverId || serverId !== selectedHost(state) || state.hostedDemo || host?.link !== "online" || !host.synced || host.pairing?.serverId !== serverId ||
      host.pairing.deviceId !== ask.deviceId || memberBlocked(host) ||
      !host.parts.meta?.capabilities?.includes(cap) || age >= (spec?.hands ? MAX_AGE : 45_000)) return null;
  const id = scoped?.rawId ?? ask.id;
  return host.parts.asks?.some((item) => (item.id === ask.id || item.id === id) && item.deviceId === ask.deviceId && item.tool === ask.tool) ? { serverId, id } : null;
}

/** The asks addressed to this phone that no one has started, oldest first. */
function waiting(now = Date.now()): DeviceAsk[] {
  if (useApp.getState().hostedDemo) return [];
  const mine = deviceIds();
  if (!mine.size) return [];
  const asks = useApp.getState().parts.asks ?? [];
  return asks
    .filter((ask) => ask && mine.has(ask.deviceId) && typeof ask.id === "string" && !started.has(startedKey(ask)) && now - ask.at < MAX_AGE)
    .filter((ask) => {
      const source = toolOf(ask.tool)?.source;
      return (source !== "alarms" && !isAppleSource(source)) || selectedTarget(ask);
    })
    // A tool the person finishes on the phone waits for the app to be in front.
    .filter((ask) => !toolOf(ask.tool)?.hands || AppState.currentState === "active")
    .sort((a, b) => a.at - b.at);
}

const stillOpen = (id: string) => (useApp.getState().parts.asks ?? []).some((ask) => ask.id === id);

/** Sends an answer, trying again for a short while when the link is down. */
async function send(id: string, answer: DeviceAnswer, target?: { serverId: string; id: string }, isCurrent?: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (isCurrent && !isCurrent()) return false;
      if (target) await callHost(target.serverId, "link.device.answer", target.id, answer);
      else await api["link.device.answer"](id, answer);
      return true;
    } catch {
      // Answered elsewhere, timed out on the computer, or the link is down.
      if (!stillOpen(id)) return false;
      if (useApp.getState().link !== "online") wake();
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  return false;
}

/** Runs one ask and answers it. Resolves true when the computer took the answer. */
async function handle(ask: DeviceAsk): Promise<boolean> {
  if (useApp.getState().hostedDemo) return false;
  const spec = toolOf(ask.tool);
  const apple = isAppleSource(spec?.source);
  const target = apple || spec?.source === "alarms" ? selectedTarget(ask) : undefined;
  if (target === null) return false;
  const isCurrent = target ? () => stillOpen(ask.id) && selectedTarget(ask)?.serverId === target.serverId : undefined;
  const host = parseScopedId(ask.id)?.hostId ?? useApp.getState().pairing?.serverId;
  const agent = parseScopedId(ask.botId)?.rawId ?? ask.botId;
  const live = () => {
    const now=useApp.getState();
    const peer=now.unified ? pooledEntries().find(p=>p.pairing?.serverId===host) : now;
    return !!peer && !now.hostedDemo && !memberBlocked(peer) && peer.pairing?.serverId===host && peer.pairing?.deviceId===ask.deviceId && peer.link==='online' && (isCurrent?.() ?? true) &&
      (now.parts.asks??[]).some(x=>x.id===ask.id && x.tool===ask.tool && x.botId===ask.botId && x.chatId===ask.chatId && x.deviceId===ask.deviceId && x.at===ask.at && x.attended===ask.attended && x.homeCheck===ask.homeCheck && x.agenda?.scope===ask.agenda?.scope && x.agenda?.at===ask.agenda?.at && JSON.stringify(x.args)===JSON.stringify(ask.args));
  };
  const key = startedKey(ask);
  const inspectHome = ask.tool === "phone_home_set" && inspectAfterReconnect.delete(key);
  const context = { inspectHome, homeCheck: ask.homeCheck, agenda: ask.agenda, chat: ask.chatId, askId: ask.id, deviceId: ask.deviceId, isCurrent: live, host, agent, at:ask.at, attended:ask.attended };
  let answer: DeviceAnswer;
  let sent: boolean;
  const consent = await import("./aiChoice");
  if (!apple && await consent.appChoice() !== "allow") {
    answer = { ok: false, error: "AI sharing is off on this phone. Turn it on in Settings › Device access." };
    sent = await send(ask.id, answer, target, live);
  } else if (apple) {
    const controller = new AbortController();
    const signal = controller.signal;
    const stop = () => controller.abort();
    const valid = () => !signal.aborted && live();
    let disconnected = false;
    const changed = () => {
      if (signal.aborted || live()) return;
      if (ask.tool === "phone_home_set" && ask.homeCheck && !inspectHome) {
        const state = useApp.getState();
        const peer = state.unified ? pooledEntries().find(p => p.pairing?.serverId === host) : state;
        disconnected = !!peer && peer.pairing?.serverId === host && peer.pairing?.deviceId === ask.deviceId &&
          selectedHost(state) === host && peer.link !== "online" && AppState.currentState === "active";
      }
      stop();
    };
    const disconnect = useApp.subscribe(changed);
    const foreground = spec?.source === "homekit" ? AppState.addEventListener?.("change", state => {
      if (state !== "active") stop();
    }) : undefined;
    const unwatch = useDevicePrefs.subscribe((prefs, before) => {
      if (prefs.sources !== before.sources || prefs.limits !== before.limits || prefs.homekitV2 !== before.homekitV2) stop();
    });
    const withdraw = consent.onWithdrawal(stop);
    const timer = setTimeout(stop, Math.max(0, ask.at + (spec?.hands ? MAX_AGE : 45000) - Date.now()));
    try {
      if (!valid()) return false;
      const permitted = await consent.appChoice().catch(() => undefined) === "allow";
      answer = permitted && valid()
        ? await runDeviceTool(ask.tool, ask.args, { ...context, signal, isCurrent: valid, confirmDelete: summary => confirmDelete(summary, signal) })
        : { ok: false, error: "AI sharing is off on this phone. Turn it on in Settings › Device access." };
      sent = valid() && await send(ask.id, answer, target, valid);
    } finally {
      clearTimeout(timer);
      foreground?.remove();
      withdraw(); unwatch(); disconnect(); stop();
    }
    if (!sent && disconnected) {
      const now = Date.now();
      for (const [id, expiry] of inspectAfterReconnect) if (expiry <= now) inspectAfterReconnect.delete(id);
      if (inspectAfterReconnect.size < 256 && ask.at + 45_000 > now) {
        inspectAfterReconnect.set(key, ask.at + 45_000);
        started.delete(key);
        // A very quick reconnect can arrive while the native call unwinds.
        if (selectedTarget(ask)) void pump();
        return false;
      }
    }
  } else {
    answer = await runDeviceTool(ask.tool, ask.args, context);
    sent = stillOpen(ask.id) ? await send(ask.id, answer, target, isCurrent) : false;
  }
  // Continuations are parts of the original calendar read, not new activity.
  if (ask.tool === "phone_calendar_events" && ask.agenda && ask.args.cursor) return sent;
  const bot = ask.botId ? useApp.getState().parts.bots?.find((candidate) => candidate.id === ask.botId)?.name : undefined;
  recordActivity({
    id: ask.id,
    tool: ask.tool,
    botId: ask.botId,
    bot,
    at: Date.now(),
    ok: answer.ok && sent,
    error: !answer.ok ? answer.error : sent ? undefined : "The answer didn't reach your computer in time.",
  });
  return sent;
}

function confirmDelete(summary: string, signal: AbortSignal) {
  if (signal.aborted || AppState.currentState !== "active") return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const finish = (allow: boolean) => {
      signal.removeEventListener("abort", cancel);
      resolve(allow && !signal.aborted && AppState.currentState === "active");
    };
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    Alert.alert("Delete reminder?", summary, [
      { text: "Cancel", style: "cancel", onPress: cancel },
      { text: "Delete", style: "destructive", onPress: () => finish(true) },
    ], { cancelable: true, onDismiss: cancel });
  });
}

/** Starts every waiting ask, one at a time. Resolves with how many were answered. */
function pump(): Promise<number> {
  const asks = waiting();
  if (!asks.length) return queue.then(() => 0);
  for (const ask of asks) started.add(startedKey(ask));
  // Keep the set of handled ids small: anything past two minutes is ignored anyway.
  if (started.size > 500) for (const id of [...started].slice(0, started.size - 300)) started.delete(id);
  const run = queue.then(async () => {
    let answered = 0;
    for (const ask of asks) if (await handle(ask).catch(() => false)) answered++;
    return answered;
  });
  queue = run.catch(() => 0);
  return run;
}

// ---- Telling the computer the switches

const lastSent = new Map<string, { json: string; at: number; sources: ReturnType<typeof cleanSources> }>();
const sending = new Set<string>();

function selectedHost(state: PhoneState) {
  return state.unified ? state.settingsHostId ?? state.pairing?.serverId : state.pairing?.serverId;
}

const pairingKey = (serverId: string, deviceId: string) => JSON.stringify([serverId, deviceId]);

function readyPairings(state: PhoneState) {
  const ready = new Set<string>();
  if (!state.unified) return ready;
  for (const host of pooledEntries()) {
    if (host.link === "online" && host.synced) ready.add(pairingKey(host.pairing.serverId, host.pairing.deviceId));
  }
  return ready;
}

/** Existing sources sync to the primary. Alarms, Home and Reminders use the selected owner pairing. */
function syncSources(force = false) {
  const state = useApp.getState();
  if (state.hostedDemo || !state.pairing) return;
  for (const host of state.unified ? pooledEntries() : [state]) void syncHostSources(state, host, force);
}

async function syncHostSources(state: PhoneState, host: PhoneState | ReturnType<typeof pooledEntries>[number], force: boolean) {
  if (!host.synced || host.link !== "online" || !host.pairing || memberBlocked(host) || !host.parts.meta?.capabilities?.includes("device-v1")) return;
  const { deviceId, serverId } = host.pairing;
  if (sending.has(serverId)) return;
  const primary = state.pairing?.serverId === serverId;
  const selected = selectedHost(state);
  const theirs = host.parts.phones?.[deviceId]?.sources;
  await loadDevicePrefs();
  const { sources: chosen, homekitV2: shareHome } = useDevicePrefs.getState();
  const hasApple = !!(chosen.reminders || chosen.homekit);
  if (!primary && !(selected === serverId && (chosen.alarms || hasApple)) && !theirs?.alarms && !theirs?.reminders && !theirs?.homekit) return;
  const key = pairingKey(serverId, deviceId);
  const sent = lastSent.get(key);
  const withdrawing = AppState.currentState === "background" && !!sent?.sources.homekit;
  // A background transition only withdraws Home. Do not query other device APIs to do it.
  const sources = cleanSources(withdrawing ? sent.sources : primary ? chosen : theirs);
  // Location's Always stays on this phone: the computer needs read to offer phone_location, and
  // computers from before it would drop interact.
  if (sources.location) sources.location = "read";
  if (!withdrawing) {
    if (serverId === selected && chosen.alarms && host.parts.meta.capabilities.includes(ALARM_CAPABILITY) && (await alarmAccess()).state === "granted") sources.alarms = chosen.alarms;
    else delete sources.alarms;
    delete sources.reminders;
  }
  delete sources.homekit;
  const caps = host.parts.meta.capabilities;
  let homekitV2 = false;
  if (!withdrawing && serverId === selected && hasApple && Platform.OS === "ios" && caps.includes("device-policy-v1") &&
      await (await import("./aiChoice")).appChoice().catch(() => undefined) === "allow") {
    if (chosen.reminders && caps.includes(APPLE_ACCESS.reminders) && (await (await import("@/device/reminders")).remindersAccess()).state === "granted") sources.reminders = chosen.reminders;
    if (chosen.homekit && caps.includes(APPLE_ACCESS.homekit) && AppState.currentState === "active") {
      const { homeAccess, homeV2Available } = await import("@/device/home");
      homekitV2 = shareHome === true && caps.includes(HOME_V2) && homeV2Available();
      // Before the native manager starts on a cold launch, status is undetermined.
      // The native controller checks the previous opt-in and current iOS grant on use.
      if (homekitV2 || chosen.homekit === "interact") {
        const access = await homeAccess();
        if (access.state === "granted" || access.state === "undetermined") sources.homekit = chosen.homekit;
      }
    }
  }
  if ((sources.reminders || sources.homekit) && await (await import("./aiChoice")).appChoice().catch(() => undefined) !== "allow") {
    delete sources.reminders;
    delete sources.homekit;
  }
  if (AppState.currentState !== "active") delete sources.homekit;
  const current = useApp.getState();
  if (sending.has(serverId) || state.pairing !== current.pairing || selected !== selectedHost(current) || chosen !== useDevicePrefs.getState().sources) return;
  const limits = useDevicePrefs.getState().limits ?? [];
  const supported = host.parts.meta.capabilities.includes("device-policy-v1");
  if (!supported || !host.parts.meta.capabilities.includes("device-messages-v1")) delete sources.messages;
  const policy = supported ? devicePolicyForHost(sources, limits, serverId, homekitV2) : undefined;
  if (!supported) for (const rule of limits) if (rule.host===serverId && rule.source!=="screen") delete sources[rule.source];
  const json = JSON.stringify([sources,policy]);
  // The computer reports what it keeps; once it matches there is nothing to do. A copy that still
  // differs right after sending is the computer catching up, so it is given a few seconds.
  if (!force && host.parts.phones && sameSources(theirs, sources) && (!policy || sent?.json===json)) return;
  if (!force && sent?.json === json && (!host.parts.phones || Date.now() - sent.at < 8_000)) return;
  sending.add(serverId);
  try {
    if (policy) await callHost(serverId, "link.device.sources", sources, policy);
    else await callHost(serverId, "link.device.sources", sources);
    lastSent.set(key, { json, at: Date.now(), sources });
  } catch {
    // Sent again at the next change or connection.
  } finally {
    sending.delete(serverId);
  }
  // A switch changed while this was on its way.
  if ((sources.homekit && AppState.currentState === "background") || (withdrawing && AppState.currentState === "active") ||
      chosen !== useDevicePrefs.getState().sources || (useDevicePrefs.getState().limits && limits !== useDevicePrefs.getState().limits) ||
      state.pairing !== useApp.getState().pairing || selected !== selectedHost(useApp.getState())) syncSources(true);
}

let begun = false;

/**
 * Starts answering asks addressed to this phone and keeping the computer's copy of its switches
 * current. Call once at app start; later calls do nothing.
 */
export function startDeviceAnswers() {
  if (begun) return;
  begun = true;
  if (Platform?.OS === "ios") void import("./aiChoice").then(({ onAIChoiceChange }) => onAIChoiceChange(() => syncSources(true)));
  void loadDevicePrefs().then(() => {
    void syncSources(true);
    void pump();
  });
  let ready = readyPairings(useApp.getState());
  useApp.subscribe((state, before) => {
    // A secondary can finish syncing without changing the overall link or the merged asks.
    // Unified status also refreshes on ordinary parts updates. Only resend on a new live pairing.
    let joined = false;
    if (state.unified !== before.unified || state.unifiedHosts !== before.unifiedHosts) {
      const next = readyPairings(state);
      for (const id of next) if (!ready.has(id)) {
        lastSent.delete(id);
        joined = true;
      }
      ready = next;
    }
    const routeChanged = joined || state.unified !== before.unified || selectedHost(state) !== selectedHost(before);
    if (routeChanged || state.pairing !== before.pairing) clearAgendas();
    if (routeChanged || state.parts.asks !== before.parts.asks || state.pairing !== before.pairing || state.synced !== before.synced || state.link !== before.link) void pump();
    // A new connection, a new computer, or the computer's copy changed.
    const connected = state.link === "online" && before.link !== "online";
    if (routeChanged || connected || state.synced !== before.synced || state.pairing?.serverId !== before.pairing?.serverId || state.parts.meta !== before.parts.meta) void syncSources(connected);
    else if (state.parts.phones !== before.parts.phones) void syncSources();
  });
  useDevicePrefs.subscribe((state, before) => {
    if (state.sources !== before.sources || state.limits !== before.limits) clearAgendas();
    if (state.sources !== before.sources || state.limits !== before.limits || state.homekitV2 !== before.homekitV2) void syncSources(true);
  });
  // A mail waits for the app to come to the front.
  AppState.addEventListener("change", (next) => {
    if (next === "background" && useDevicePrefs.getState().sources.homekit) {
      const state = useApp.getState();
      if (!state.hostedDemo && state.pairing) for (const host of state.unified ? pooledEntries() : [state]) {
        if (host.pairing && lastSent.get(pairingKey(host.pairing.serverId, host.pairing.deviceId))?.sources.homekit) void syncHostSources(state, host, true);
      }
    }
    if (next !== "active") return;
    const sources = useDevicePrefs.getState().sources;
    if (sources.alarms || sources.reminders || sources.homekit) void syncSources();
    void pump();
  });
}

/**
 * One pass over the asks waiting for this phone, for a background task woken by a push. Waits a
 * few seconds for the link when it is down. Resolves with how many it answered.
 */
export async function answerPendingAsks(): Promise<number> {
  await loadDevicePrefs();
  if (useApp.getState().link !== "online") {
    wake();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 10_000);
      const stop = useApp.subscribe((state) => state.link === "online" && done());
      function done() {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
  }
  // What is already running finishes first, then this pass.
  await queue;
  return pump();
}
