// The active link, or one link per included computer in Unified view.
import * as Crypto from "expo-crypto";
import { recipeWorkflowPrompt } from "../../../desktop/src/shared/recipeDrafts";
import { reactionWrite } from "../../../desktop/src/shared/reactionWrites";
import { PROVIDER_CLI_CAPABILITY } from "../../../desktop/src/shared/providerCli";
import * as Device from "expo-device";
import { fetch as expoFetch } from "expo/fetch";
import { forget, keep, readKept } from "@/state/keep";
import * as Network from "expo-network";
import { AppState, Platform } from "react-native";
import { checkJoin, findHost, findInvite, type FetchLike, type JoinAttempt, type JoinTarget, LinkClient, LinkError, pair, type PairDevice, type Pairing, startJoin } from "@/link/client";
import { setCipher, setRandomSource } from "@/link/crypto";
import { nativeCipher } from "../../modules/botkins-cipher";
import type { PairTarget } from "@/link/pairing";
import type { ProfileHost } from "@/link/profile";
import { relayFetch } from "@/link/relay";
import { streamFetch } from "@/link/stream";
import type { A2uiActionPayload, A2uiFunctionRpcPayload, A2uiPatchDataPayload, A2uiSurface, Calls, ChatDetail, Parts, ScreenFrame, ScreenInput } from "@/link/types";
import { permitAI } from "./aiPermit";
import { loadChatPrefs, textMode, useChatPrefs } from "./chatPrefs";
import { liveProjectParts, projectForBot } from "./threadProjects";
import { loadPrefs, setPrefs, usePrefs } from "./prefs";
import { bootGeofences } from "@/device/geofences";
import { newPresenceKey, removePresenceKey } from "./presence";
import { allocateDemo, DEMO_IDLE_MS, DEMO_KEY, type DemoLease, demoTransport, type HostedDemo, readDemo, releaseDemo } from "./hostedDemo";
import { currentOf, hasRoom, indexOf, type Kept, NO_COMPUTERS, pairingKey, readKeptComputers, savedIds, startupComputers, tidy, TOO_MANY, using, withDetails, withPairing, without } from "./computers";
import { AVATAR_MODEL_CAP, COMPUTER_USE_MODEL_CAP, requiresAvatarCapability, requiresComputerUseModelCapability } from "../../link-host/settings-sync.mjs";
import { applyParts, forgetComputer, mergeChat, onComputerChange, showToast, useApp } from "./store";
import {
  buildUnifiedHostsStatus,
  combineMergedSpaceContent,
  hostOfId,
  idForHost,
  mergeUnifiedParts,
  parseMergedBuiltinSpaceId,
  parseScopedId,
  rescopeMobileResult,
  resolveMergedSpaceTarget,
  resolvePrimaryHostChange,
  HOOK_MARKET_METHODS,
  HOOK_METHODS,
  INSTALL_METHODS,
  PERSONALITY_CALLS,
  routeMobileCall,
  scopeId,
  scopePartsForHost,
  unscopeId,
  usageFilterForHost,
  WALLET_PROFILE_METHODS,
} from "./unified";
import { createFollowing, RETURN_GRACE_MS } from "./following";
import { createPartsBatcher } from "./partsBatch";
import { canBrowse, NearbyPace } from "./reconnect";
import { findNearby } from "./nearby";
import { type BackgroundReason, createBackgroundController } from "./backgroundRelay";
import { refreshInboxDay } from "./useInboxDay";
import { forgetBootCache, readBootCache, writeBootCache } from "./bootCache";
import { BOOT_RECENT_CHATS, type BootCache, buildBootCache, CACHED_KEYS, type CachedChat, type ChatSummaryMark, homeChatIdOf, hostMatchesPairing, type HostResumeInput, hydrationOf, RESUME_KEYS, resumeStateOf, staleBackgroundChats, topologyKey } from "./bootCacheLogic";
import { createChatCache } from "./chatCache";
import { cacheScopeOf, KEEP_RECENT } from "./chatCacheLogic";
import { nativeChatSql } from "./chatCacheNative";
import { nativePeerOptions } from "./peerNative";
import { clearListScrolling, isListScrolling, whenScrollIdle } from "./scrollGate";

// One pairing, as versions before several computers saved it. It is read once and moved to the list.
const LEGACY_KEY = "botkins.pairing.v1";
// The list: the computers' ids and the one in use. Each pairing has an entry of its own (pairingKey).
const INDEX_KEY = "botkins.computers.v1";
let kept: Kept = NO_COMPUTERS;
const saveIndex = () => keep(INDEX_KEY, indexOf(kept));
const savePairing = (pairing: Pairing) => keep(pairingKey(pairing.serverId), JSON.stringify(pairing));
// Requests for the computer's relay entry go over a relay socket; everything else is a plain fetch.
// Relay entries go over the relay's socket; a direct follow is read as a stream of frames ("sync-stream-v1").
const fetcher = Object.assign(relayFetch(streamFetch(expoFetch as unknown as FetchLike)), { supportsStream: true as const });

setRandomSource((length) => Crypto.getRandomBytes(length));
// Link messages are sealed and opened in native code when this build has it (chosen once, here).
setCipher(nativeCipher);

let client: LinkClient | null = null;
type HostCheckpoint = { epoch: string; versions: Record<string, number>; chatSummaryDeltas: boolean };
/** Latest live host epoch and version map per serverId, updated in lockstep with `onParts`. */
const checkpoints = new Map<string, HostCheckpoint>();
const HOST_TAGGED_RESUME_KEYS = ["bots", "chats", "spaces", "projects"] as const;
function retagUnifiedHostName(parts: Partial<Parts>, keep: ReadonlySet<string>, scoped: Record<string, unknown>, hostName: string) {
  for (const key of HOST_TAGGED_RESUME_KEYS) {
    if (!keep.has(key) || key in scoped) continue;
    const rows = parts[key];
    if (!Array.isArray(rows)) continue;
    (parts as Record<string, unknown>)[key] = rows.map((row) => ({ ...row, hostName }));
  }
}
type PooledHost = {
  pairing: Pairing;
  client: LinkClient;
  link: import("@/link/client").LinkState;
  synced: boolean;
  /** `parts` are this computer's boot cache: it hasn't synced live since launch (unified.ts isUsableHost). */
  cached: boolean;
  /** The `hostName` baked into `parts` when the boot cache was written, so a rename refreshes kept rows. */
  cachedHostName?: string;
  parts: Partial<Parts>;
};
const pool = new Map<string, PooledHost>();
const allClients = (): LinkClient[] => (pool.size > 0 ? [...pool.values()].map((entry) => entry.client) : client ? [client] : []);
const stopFollowing = () => {
  const retiring = allClients();
  if (useApp.getState().pendingBaselines?.length) useApp.setState({ pendingBaselines: undefined });
  pool.clear();
  checkpoints.clear();
  client = null;
  for (const c of retiring) c.stop();
};
function includedPairings(): Pairing[] {
  const excluded = new Set(usePrefs.getState().excludedUnifiedHosts);
  return kept.list.filter((pairing) => pairing.serverId === kept.current || !excluded.has(pairing.serverId));
}
function shouldUseUnified(): boolean {
  return !activeProfilePairing && usePrefs.getState().unifiedHosts && includedPairings().length > 1;
}
function overallPoolLink(): import("@/link/client").LinkState {
  let anyConnecting = false;
  let anyRevoked = false;
  for (const entry of pool.values()) {
    if (entry.link === "online") return "online";
    if (entry.link === "connecting") anyConnecting = true;
    if (entry.link === "revoked") anyRevoked = true;
  }
  if (anyConnecting) return "connecting";
  return anyRevoked ? "revoked" : "offline";
}
function refreshUnifiedStatus() {
  if (!pool.size) return;
  const primaryId = currentOf(kept)?.serverId ?? null;
  useApp.setState({
    link: overallPoolLink(),
    unified: true,
    unifiedHosts: buildUnifiedHostsStatus(kept.list, primaryId, usePrefs.getState().excludedUnifiedHosts, pool),
  });
}
/** A key that belongs to one chat, run, context or reply and goes to the store as is, outside the merged lists. */
function isScopedOnlyKey(key: string): boolean {
  return key.startsWith("chat:") || key.startsWith("run:") || key.startsWith("reasoning:") || key.startsWith("text:") || key.startsWith("context:");
}
function pushMergedUnifiedParts(extra?: Record<string, unknown>) {
  if (!pool.size) return;
  const primaryId = currentOf(kept)?.serverId ?? null;
  const snapshots = [...pool.values()].map((entry) => ({
    pairing: entry.pairing,
    link: entry.link,
    synced: entry.synced,
    cached: entry.cached,
    parts: entry.parts,
    chats: {},
    running: {},
    texts: {},
  }));
  const merged = mergeUnifiedParts(snapshots, primaryId, usePrefs.getState().settingsHost) as Record<string, unknown>;
  const next = extra ? { ...merged, ...extra } : merged;
  // Until one computer has synced live, the merge is the boot cache (or nothing): drawn, not `synced`.
  if (![...pool.values()].some((entry) => entry.synced)) {
    partsBatcher.flush();
    applyParts(next, { live: false });
    return;
  }
  partsBatcher.push(next);
}
/** Read-only snapshot of pooled hosts for widgets, push registration, and device tools. */
export function pooledEntries(): { pairing: Pairing; link: import("@/link/client").LinkState; synced: boolean; parts: Partial<Parts> }[] {
  // `synced` is live only: a computer that shows its boot cache is not synced, so widgets and push skip it.
  return [...pool.values()].map(({ pairing, link, synced, parts }) => ({ pairing, link, synced, parts }));
}
export function isUnifiedActive(): boolean {
  return pool.size > 1;
}
/**
 * One computer as its own link sees it: its pairing, link, route and its own `parts` (its settings,
 * host, phones and meta, never the merged ones Settings shows for `settingsHost`). Pooled computers
 * read their pool entry; with unified view off, only the computer in use has a link. A paired
 * computer with no link has its pairing and nothing else. Not reactive: read it in a render that
 * follows `parts` and `unifiedHosts` (settings/useFleet.ts `useHostView`).
 */
export function hostView(serverId: string): { pairing?: Pairing; link: import("@/link/client").LinkState | null; route: import("@/link/client").LinkRoute | null; parts: Partial<Parts> } {
  const pooled = pool.get(serverId);
  if (pooled) return { pairing: pooled.pairing, link: pooled.link, route: pooled.client.route, parts: pooled.parts };
  const state = useApp.getState();
  if (client && state.pairing?.serverId === serverId) return { pairing: state.pairing, link: state.link, route: state.route, parts: state.parts as Partial<Parts> };
  return { pairing: state.pairings.find((pairing) => pairing.serverId === serverId), link: null, route: null, parts: {} };
}
const GUEST_CALLS = new Set(["guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests"]);
function guardHostCall(method: string, args: unknown[], caps: string[] | undefined): { args: unknown[]; reject?: LinkError } {
  if ((method === "createTopicChannel" || method === "updateTopicChannel") && !caps?.includes("topic-channel-v1")) {
    return { args, reject: new LinkError("remote", "Update Botkins on that computer to use channels.") };
  }
  if (GUEST_CALLS.has(method) && !caps?.includes("channel-guests-v1")) {
    return { args, reject: new LinkError("remote", "Update Botkins on that computer to invite guests.") };
  }
  if (PERSONALITY_CALLS.has(method) && !caps?.includes("personalities-v1")) {
    return { args, reject: new LinkError("remote", "Update the app on that computer to use personalities.") };
  }
  if (method === "composio.cardDismiss" && !caps?.includes("connect-dismiss-v1")) {
    return { args, reject: new LinkError("remote", "Update the app on that computer to dismiss this card.") };
  }
  if (HOOK_METHODS.has(method) && !caps?.includes("hooks-v1")) return { args, reject: new LinkError("remote", "Update the app on that computer to set up hooks from here.") };
  if (method !== "market.catalog" && HOOK_MARKET_METHODS.has(method) && !caps?.includes("hooks-market-v1"))
    return { args, reject: new LinkError("remote", "Update the app on that computer to install hooks from the Marketplace.") };
  if (INSTALL_METHODS.has(method) && args.some(arg => arg && typeof arg === "object" && "bots" in arg) && !caps?.includes("install-bots-v1"))
    return { args, reject: new LinkError("remote", "Update the app on your computer to choose bots.") };
  if (requiresAvatarCapability(method, args) && !caps?.includes(AVATAR_MODEL_CAP)) {
    return { args, reject: new LinkError("remote", "Update the app on that computer to use this avatar option.") };
  }
  if (requiresComputerUseModelCapability(method, args) && !caps?.includes(COMPUTER_USE_MODEL_CAP)) {
    return { args, reject: new LinkError("remote", "Update the app on that computer to change computer-use settings.") };
  }
  if (WALLET_PROFILE_METHODS.has(method) && (!Array.isArray(caps) || !caps.includes("wallet-profile-v1"))) {
    return { args, reject: new LinkError("remote", "Update the app on that computer to manage Wallet details.") };
  }
  if (activeDemo && (method.startsWith("link.device.") || method.startsWith("link.push."))) {
    return { args, reject: new LinkError("closed", "Phone access isn't available in the demo.") };
  }
  if (method === "models" && args.length > 0 && Array.isArray(caps) && !caps.includes("models-refresh-v1")) {
    const first = args[0];
    if (first && typeof first === "object" && (first as { refresh?: unknown }).refresh === true) {
      return { args, reject: new LinkError("remote", "Update the app on your computer to refresh models from here.") };
    }
    return { args: requiresComputerUseModelCapability(method, args) ? [{ computerUse: true }] : [] };
  }
  if (method === "providerCliSetup" && !caps?.includes(PROVIDER_CLI_CAPABILITY)) {
    return { args, reject: new LinkError("remote", "Update the app on your computer to choose its provider commands from here.") };
  }
  if (method === "updateProviderCli" && Array.isArray(caps) && !caps.includes("provider-cli-update-v1")) {
    return { args, reject: new LinkError("remote", "Update the app on your computer to update provider tools from here.") };
  }
  return { args };
}
/** Sends one RPC call directly to a specific connected host in the pool (or active single host). */
export function callHost<T = unknown>(serverId: string, method: string, ...args: unknown[]): Promise<T> {
  const pooled = pool.get(serverId);
  if (method === "inboxTodos") {
    // Never substitute the primary's merged parts for a missing or offline
    // selected computer, even during a pool rebuild or a reconnect.
    const state = useApp.getState();
    const active = pooled ?? (!state.unified && state.pairing?.serverId === serverId ? state : null);
    if (active?.link !== "online" || (active.parts.meta?.serverId && active.parts.meta.serverId !== serverId)) {
      return Promise.reject(new LinkError("offline", "Reconnect to that computer to open My to-dos."));
    }
    if (!active.parts.meta?.capabilities?.includes("inbox-todos-v1")) {
      return Promise.reject(new LinkError("remote", "Update the app on that computer to use My to-dos."));
    }
  }
  const caps = pooled ? pooled.parts.meta?.capabilities : (useApp.getState().pairing?.serverId === serverId ? useApp.getState().parts.meta?.capabilities : undefined);
  const checked = guardHostCall(method, args, caps);
  if (checked.reject) return Promise.reject(checked.reject);
  if (pooled) return pooled.client.call<T>(method, ...checked.args);
  if (client && useApp.getState().pairing?.serverId === serverId) return client.call<T>(method, ...checked.args);
  return Promise.reject(new LinkError("offline", "That computer is not connected."));
}
type FrameHandle = { raf: number } | { timeout: ReturnType<typeof setTimeout> };
// Text-only ticks wait for the next frame. The display link stops in the background (a push can
// wake the app to sync), so there they wait on a short timer instead.
const partsBatcher = createPartsBatcher(applyParts, {
  schedule: (fn): FrameHandle =>
    AppState.currentState === "active" && typeof requestAnimationFrame === "function" ? { raf: requestAnimationFrame(() => fn()) } : { timeout: setTimeout(fn, 16) },
  cancel: (handle) => {
    const held = handle as FrameHandle;
    if ("raf" in held) cancelAnimationFrame(held.raf);
    else clearTimeout(held.timeout);
  },
});
onComputerChange(() => partsBatcher.clear());
let savedStorageLocked = false;
/** True when SecureStore could not be read on boot because the device was locked. */
export function isSavedStorageLocked(): boolean {
  return savedStorageLocked;
}
// A profile pairing is a separate trust path from the phone's manual pairings. While one is in
// use it may temporarily be the active link, but it never replaces the local pairing in `kept`.
let activeProfilePairing: Pairing | null = null;
useChatPrefs.subscribe((prefs, before) => {
  if (prefs.textStreaming !== before.textStreaming) {
    for (const c of allClients()) c.textStreamingChanged();
  }
});
/** Who waits for the next sync to come back (`freshSync`). */
const syncWaiters = new Set<(serverId: string) => void>();

function awaitBaseline(id: string) {
  const pending = useApp.getState().pendingBaselines ?? [];
  if (!pending.includes(id)) useApp.setState({ pendingBaselines: [...pending, id] });
}

function finishSync(id: string) {
  const pending = useApp.getState().pendingBaselines;
  const baseline = pending && pending.includes(id) && AppState.currentState === "active";
  // Expose buffered requests before the returning chat starts listening for new arrivals.
  if (baseline || syncWaiters.size) partsBatcher.flush();
  if (baseline) useApp.setState({ pendingBaselines: pending.filter(key => key !== id) });
  for (const done of [...syncWaiters]) done(id);
}

// Background relay socket lifecycle: wait a short grace window after entering background before
// resting the link and closing the relay WebSocket cleanly, unless active background work (uploads,
// voice/call, Watch voice, or a push wake) holds the socket open.
const background = createBackgroundController({
  initialState: AppState.currentState ?? "unknown",
  onBackground: () => {
    partsBatcher.flush();
    // Nothing scrolls in the background, and the app may not come back: write now.
    clearListScrolling();
    saveBootCacheNow();
    void chatCache.flush({ force: true });
  },
  onSleep: () => {
    for (const c of allClients()) c.rest();
    fetcher.rest({ force: true });
  },
  onWake: () => {
    if (AppState.currentState === "active") {
      const primary = useApp.getState().pairing?.serverId;
      if (pool.size) for (const id of pool.keys()) awaitBaseline(id);
      else if (primary && client) awaitBaseline(primary);
    }
    void retrySavedStorage();
    // Give the returning screen time to reclaim its cached page, and prime the last foreground chat
    // immediately so the single wake sync pulls its delta instead of waiting for React to remount.
    watched.returned();
    // Only in front: a wake in the background (a push holds the link) follows nothing that isn't
    // shown. syncForPush picks what it brings up to date itself, within its own limits.
    if (AppState.currentState === "active" && watched.shown().length === 0 && !primed && lastForegroundChat) {
      primeChat(lastForegroundChat.id, { ttlMs: RETURN_GRACE_MS, withReply: false });
    }
    for (const c of allClients()) {
      nearbyPace.get(c)?.reset();
      c.wake();
    }
  },
});

/**
 * Keeps the link and relay WebSocket open while genuine background work is in flight
 * (e.g. an active attachment upload, live voice/talk call, Watch voice session, or push wake).
 * Call the returned release function when the work completes or fails.
 */
export function holdBackgroundLink(reason: BackgroundReason): () => void {
  return background.hold(reason);
}

/** Wakes the link immediately (e.g. when a notification or push is tapped before AppState flips). */
export function wakeForNotification() {
  background.wake();
}

function startResting() {
  return background.sleeping || (background.appState === "background" && !background.held);
}

function follow(pairing: Pairing) {
  stopFollowing();
  partsBatcher.clear();
  // A chat kept from the computer followed until now is not one of this computer's.
  watched.release();
  const demo = activeDemo;
  const cachedSlice = !demo && !activeProfilePairing
    ? seed?.hosts.find((host) => host.serverId === pairing.serverId)
    : undefined;
  seed = null;
  const resume = cachedSlice
    ? resumeStateOf(cachedSlice, pairing, { unified: false, primaryId: null, chatSummaryDeltas: true })
    : null;
  const active = new LinkClient(pairing, {
    // The demo has its own agreement (src/features/pair/Demo.tsx).
    ...(!demo && { permit: permitAI }),
    fetch: demo ? demoTransport(fetcher, pairing.hosts) : fetcher,
    get peer() { return !demo && AppState.currentState === "active" && nativePeerOptions(); },
    streamAppends: true,
    separateThinking: true,
    lightSteps: true,
    runStepDeltas: true,
    runSummaryDeltas: true,
    chatSummaryDeltas: true,
    chatPageDeltas: true,
    hasChatPage: holdsComputersPage,
    resume,
    textStreaming: (route) => textMode(useChatPrefs.getState().textStreaming && AppState.currentState === "active" && followedReplies().length > 0,
      route, useApp.getState().parts.meta?.capabilities),
    onParts: (incoming, info) => {
      if (client !== active) return;
      if (!demo && incoming.meta) adoptName(pairing.serverId, incoming);
      const prevCheckpoint = checkpoints.get(pairing.serverId);
      const epochChanged = !!info && !!prevCheckpoint && prevCheckpoint.epoch !== info.epoch;
      if (info) checkpoints.set(pairing.serverId, { epoch: info.epoch, versions: info.versions, chatSummaryDeltas: info.chatSummaryDeltas });
      const keep =
        info?.resumed && !useApp.getState().synced
          ? new Set(info.resumedKeys.filter((key) => Object.hasOwn(info.versions, key)))
          : undefined;
      try {
        if (keep) {
          partsBatcher.flush();
          applyParts(incoming, { live: true, keep });
        } else {
          partsBatcher.push(incoming);
        }
      } catch (error) {
        if (prevCheckpoint) checkpoints.set(pairing.serverId, prevCheckpoint);
        else checkpoints.delete(pairing.serverId);
        throw error;
      }
      if (epochChanged) saveTimer ??= setTimeout(saveBootCacheWhenIdle, SAVE_DELAY_MS);
    },
    onState: (link) => {
      if (client !== active) return;
      if (link === "online") awaitBaseline(pairing.serverId);
      if (demo && link === "revoked") return expireDemo(demo);
      if (link === "revoked") {
        // This phone was removed: nothing the computer showed it stays readable on it.
        checkpoints.delete(pairing.serverId);
        forgetCached(pairing.serverId);
        useApp.setState({ link, unified: false, unifiedHosts: [], ...EMPTY });
        return;
      }
      useApp.setState({ link, unified: false, unifiedHosts: [] });
      if (link === "online") nearbyPace.get(active)?.reset();
    },
    onUnreachable: demo ? undefined : () => void lookNearby(pairing.serverId, active),
    onRoute: (route) => { if (client === active) useApp.setState({ route }); },
    onSync: () => {
      if (client !== active) return;
      finishSync(pairing.serverId);
    },
    check: (entry) => { if (!demo || pairing.hosts.includes(entry)) fetcher.check(undefined, entry); },
    onHosts: (hosts) => {
      if (client !== active || demo) return;
      const next = { ...pairing, hosts };
      if (activeProfilePairing?.serverId === next.serverId) {
        activeProfilePairing = next;
        useApp.setState({ pairing: next });
        void import("@/state/profile").then((profile) => profile.onProfilePairingHosts(next)).catch(() => {});
        return;
      }
      // A computer that was unpaired in the meantime is not brought back.
      if (!kept.list.some((item) => item.serverId === next.serverId)) return;
      kept = withDetails(kept, next);
      useApp.setState(kept.current === next.serverId ? { pairing: next, pairings: kept.list } : { pairings: kept.list });
      void savePairing(next).catch(() => {});
    },
  });
  client = active;
  publishWatch();
  publishReasoningWatch();
  client.start({ resting: startResting() });
}

function followUnified() {
  stopFollowing();
  partsBatcher.clear();
  watched.release();
  const primary = currentOf(kept);
  if (!primary) return;
  const primaryId = primary.serverId;
  const targets = includedPairings();
  if (targets.length <= 1) {
    follow(primary);
    return;
  }
  const resting = startResting();
  let secondary = 0;
  for (const pairing of targets) {
    // A computer's boot cache stands in for it until it syncs live (unified.ts isUsableHost).
    const cachedSlice = seed?.hosts.find((host) => host.serverId === pairing.serverId);
    const resume = cachedSlice
      ? resumeStateOf(cachedSlice, pairing, { unified: true, primaryId, chatSummaryDeltas: true })
      : null;
    const cachedHostName =
      (cachedSlice?.parts.bots?.[0] as { hostName?: string } | undefined)?.hostName ??
      (cachedSlice?.parts.chats?.[0] as { hostName?: string } | undefined)?.hostName ??
      cachedSlice?.parts.meta?.name ??
      pairing.name;
    const entry: PooledHost = {
      pairing,
      client: null as unknown as LinkClient,
      link: "connecting",
      synced: false,
      cached: !!cachedSlice,
      cachedHostName: cachedSlice ? cachedHostName : undefined,
      parts: cachedSlice ? { ...cachedSlice.parts } : {},
    };
    entry.client = new LinkClient(pairing, {
      permit: permitAI,
      fetch: fetcher,
      hedgeOffsetMs: pairing.serverId === primaryId ? 0 : Math.min(250, ++secondary * 40),
      get peer() { return AppState.currentState === "active" && nativePeerOptions(); },
      streamAppends: true,
      separateThinking: true,
      lightSteps: true,
      runStepDeltas: true,
      runSummaryDeltas: true,
      chatSummaryDeltas: true,
      chatPageDeltas: true,
      hasChatPage: (chatId) => holdsComputersPage(idForHost(pairing.serverId, chatId, primaryId)),
      resume,
      textStreaming: (route) =>
        textMode(
          useChatPrefs.getState().textStreaming &&
            AppState.currentState === "active" &&
            followedReplies().some((id) => hostOfId(id, primaryId) === pairing.serverId),
          route,
          entry.parts.meta?.capabilities,
        ),
      onParts: (incoming, info) => {
        if (pool.get(pairing.serverId) !== entry || entry.link === "revoked") return;
        if (incoming.meta) adoptName(pairing.serverId, incoming);
        const name = (incoming.meta as { name?: string } | undefined)?.name || entry.parts.meta?.name || entry.pairing.name || "Computer";
        const scoped = scopePartsForHost(incoming, pairing.serverId, name, primaryId);
        const extra: Record<string, unknown> = {};
        let listed = false;
        for (const [k, v] of Object.entries(scoped)) {
          if (isScopedOnlyKey(k)) {
            extra[k] = v;
          } else {
            (entry.parts as Record<string, unknown>)[k] = v;
            listed = true;
          }
        }
        const prevCheckpoint = checkpoints.get(pairing.serverId);
        const epochChanged = !!info && !!prevCheckpoint && prevCheckpoint.epoch !== info.epoch;
        if (info) checkpoints.set(pairing.serverId, { epoch: info.epoch, versions: info.versions, chatSummaryDeltas: info.chatSummaryDeltas });
        try {
          // Words, a watched chat or a watched run of one computer: push just those, as one computer
          // would, so the text pacing holds. The merged lists change only with this host's lists.
          if (!listed && entry.synced && Object.keys(extra).length) {
            partsBatcher.push(extra);
            if (epochChanged) saveTimer ??= setTimeout(saveBootCacheWhenIdle, SAVE_DELAY_MS);
            return;
          }
          // Only chat pages or cleared reasoning: not this computer's first sync, so its cache still stands in.
          if (!listed && entry.cached) {
            pushMergedUnifiedParts(extra);
            return;
          }
          if (entry.cached) {
            // The first live sync replaces the boot cache: keep only parts the host sent or verified
            // unchanged via a matching cold-resume checkpoint; anything else goes.
            entry.cached = false;
            const keep = info?.resumed
              ? new Set(info.resumedKeys.filter((key) => Object.hasOwn(info.versions, key)))
              : null;
            for (const key of Object.keys(entry.parts)) {
              if (key in scoped || keep?.has(key)) continue;
              delete (entry.parts as Record<string, unknown>)[key];
            }
            if (keep?.size && entry.cachedHostName && entry.cachedHostName !== name) {
              retagUnifiedHostName(entry.parts, keep, scoped, name);
            }
          }
          entry.synced = true;
          refreshUnifiedStatus();
          pushMergedUnifiedParts(extra);
          if (epochChanged) saveTimer ??= setTimeout(saveBootCacheWhenIdle, SAVE_DELAY_MS);
        } catch (error) {
          if (prevCheckpoint) checkpoints.set(pairing.serverId, prevCheckpoint);
          else checkpoints.delete(pairing.serverId);
          throw error;
        }
      },
      onState: (link) => {
        if (pool.get(pairing.serverId) !== entry || entry.link === link) return;
        if (link === "online") awaitBaseline(pairing.serverId);
        entry.link = link;
        if (link === "online") nearbyPace.get(entry.client)?.reset();
        if (link === "revoked") {
          entry.synced = false;
          entry.cached = false;
          entry.parts = {};
          checkpoints.delete(pairing.serverId);
          forgetCached(pairing.serverId);
        }
        refreshUnifiedStatus();
        pushMergedUnifiedParts();
      },
      onUnreachable: () => void lookNearby(pairing.serverId, entry.client),
      onRoute: (route) => {
        if (pool.get(pairing.serverId) !== entry) return;
        if (pairing.serverId === primaryId) useApp.setState({ route });
        // Another computer's page reads its route (`hostView`): redraw it when the route changes.
        else refreshUnifiedStatus();
      },
      onSync: () => {
        if (pool.get(pairing.serverId) !== entry) return;
        finishSync(pairing.serverId);
      },
      check: (host) => fetcher.check(undefined, host),
      onHosts: (hosts) => {
        if (pool.get(pairing.serverId) !== entry) return;
        const next = { ...entry.pairing, hosts };
        entry.pairing = next;
        if (!kept.list.some((item) => item.serverId === next.serverId)) return;
        kept = withDetails(kept, next);
        useApp.setState(kept.current === next.serverId ? { pairing: next, pairings: kept.list } : { pairings: kept.list });
        void savePairing(next).catch(() => {});
      },
    });
    pool.set(pairing.serverId, entry);
    if (pairing.serverId === primaryId) client = entry.client;
  }
  seed = null;
  refreshUnifiedStatus();
  publishWatch();
  publishReasoningWatch();
  for (const entry of pool.values()) entry.client.start({ resting });
}

function followActive() {
  if (activeDemo) return follow(activeDemo.pairing);
  const pairing = currentOf(kept);
  if (!pairing) return;
  if (shouldUseUnified()) followUnified();
  else follow(pairing);
}

// A computer whose address changed (a new one from the router, another network at home) is found
// again by its announcement, so a new address never needs a new pairing.
const looking = new WeakSet<LinkClient>();
const nearbyPace = new WeakMap<LinkClient, NearbyPace>();
async function lookNearby(serverId: string, current: LinkClient) {
  // Retry can be connecting to the old address when the nearby search returns the new one.
  const needed = () => AppState.currentState === "active" && (current.state === "offline" || current.state === "connecting") &&
    current === (pool.size ? pool.get(serverId)?.client : client);
  if (!needed() || looking.has(current)) return;
  const pace = nearbyPace.get(current) ?? new NearbyPace();
  if (!pace.allowed(Date.now())) return;
  nearbyPace.set(current, pace);
  looking.add(current);
  try {
    const network = await Network.getNetworkStateAsync().catch(() => undefined);
    if (!canBrowse(network) || !needed()) return;
    pace.started(Date.now());
    const host = await findNearby(serverId).catch(() => null);
    if (!host) pace.missed(Date.now());
    else if (needed()) {
      pace.reset();
      current.learn(host);
    }
  } finally {
    looking.delete(current);
  }
}

const EMPTY = { route: null, synced: false, hydrated: false, parts: {}, texts: {}, chats: {}, fromDevice: {}, running: {}, contexts: {}, models: undefined, providers: undefined, skills: undefined } as const;

// ---- The boot cache (bootCache.ts): the last session's bots, chats and Home chat, drawn on the
// first frame while the link connects, then replaced in place by the computer's live state.

/** The cache read at hydration, for followUnified to seed each computer's entry with its slice. */
let seed: BootCache | null = null;
/** The last cache read or written for the topology in use: a computer that hasn't synced keeps its slice. */
let lastCache: BootCache | null = null;

/** Which cache the computers in use read and write, or null (none in use, demo, or a profile pairing). */
function currentTopology(): { key: string; primaryId: string | null } | null {
  const primary = currentOf(kept);
  if (!primary || activeProfilePairing || activeDemo) return null;
  if (shouldUseUnified()) return { key: topologyKey({ unified: true, serverIds: includedPairings().map((p) => p.serverId) }), primaryId: primary.serverId };
  return { key: topologyKey({ unified: false, serverId: primary.serverId }), primaryId: null };
}

/**
 * The store patch that draws the cache for the computers in use, or an empty patch. Also primes
 * the watch on its Home chat, so the link's first sync already brings that chat's newest page.
 */
function hydrateFromCache(): Partial<ReturnType<typeof useApp.getState>> {
  unprime();
  seed = lastCache = null;
  const topology = currentTopology();
  if (!topology) return {};
  const cache = readBootCache(topology.key);
  if (!cache || (topology.primaryId && cache.primaryId !== topology.primaryId)) return {};
  const patch = hydrationOf(cache, {
    pairings: kept.list,
    primaryId: topology.primaryId,
    settingsHost: usePrefs.getState().settingsHost,
    excluded: usePrefs.getState().excludedUnifiedHosts,
  });
  if (!patch) return {};
  const matchedHosts = cache.hosts.filter((host) => {
    const pairing = kept.list.find((item) => item.serverId === host.serverId);
    return !!pairing && hostMatchesPairing(host, pairing);
  });
  const usable = matchedHosts.length === cache.hosts.length ? cache : { ...cache, hosts: matchedHosts };
  seed = lastCache = usable;
  if (cache.activeChat && patch.chats[cache.activeChat.chatId]) prime(cache.activeChat.chatId, patch.chats[cache.activeChat.chatId]);
  return { ...patch, fromDevice: Object.fromEntries(Object.keys(patch.chats).map((id) => [id, cache.savedAt])) };
}

// The primed chat is followed beside the watched ones (publishWatch) but is not "on screen": a
// notification for it still shows, and no refcount is held for ChatPane to balance.
// - "boot": Home chat from boot cache, dropped once its live page replaces the cached one or on TTL.
// - "open": tap-to-open or foreground-resume prime, dropped only when watchChat takes over or on TTL.
type Primed =
  | { kind: "boot"; chatId: string; cached: unknown }
  | { kind: "open"; chatId: string; withReply: boolean };
let primed: Primed | null = null;
let primeTimer: ReturnType<typeof setTimeout> | undefined;
/** Dedicated background prefetch chat list (separate from `watched` refcount and `lastForegroundChat`). */
let bgWatch: string[] = [];
/** The chat visibly open when the app left foreground; survives background push releases. */
let lastForegroundChat: { id: string; hadReply: boolean } | null = null;
/** Recently opened/updated chat IDs, newest first, for selecting which chats to persist in the boot cache. */
const RECENT_CHAT_LIMIT = BOOT_RECENT_CHATS + 4;
let recentChatIds: string[] = [];
/** Summary watermarks captured when each chat page last arrived live, for background delta prefetch. */
const chatMarks = new Map<string, ChatSummaryMark>();
function noteRecentChat(id: string) {
  if (!id) return;
  recentChatIds = [id, ...recentChatIds.filter((item) => item !== id)].slice(0, RECENT_CHAT_LIMIT);
}
function prime(chatId: string, cached: unknown) {
  // A wake in the background (a push) follows nothing that isn't shown.
  if (AppState.currentState !== "active") return;
  clearTimeout(primeTimer);
  primed = { kind: "boot", chatId, cached };
  primeTimer = setTimeout(unprime, 30_000);
}
/**
 * Starts following `chatId` immediately on tap or foreground wake so the network fetch overlaps
 * navigation/mount. Handed off cleanly when `watchChat(chatId)` mounts without aborting the request.
 */
export function primeChat(chatId: string, { ttlMs = 5_000, withReply = true }: { ttlMs?: number; withReply?: boolean } = {}) {
  if (!chatId) return;
  noteRecentChat(chatId);
  // Read the chat back from the device first: it is drawn before the computer answers, and while the
  // read is under way the link asks the computer only for what changed since (`hasChatPage`).
  openFromDevice(chatId);
  if (watched.shown().includes(chatId)) return;
  clearTimeout(primeTimer);
  primed = { kind: "open", chatId, withReply };
  primeTimer = setTimeout(unprime, ttlMs);
  if (typeof primeTimer === "object" && primeTimer && "unref" in primeTimer) (primeTimer as { unref?: () => void }).unref?.();
  publishWatch();
}
function unprime() {
  clearTimeout(primeTimer);
  primeTimer = undefined;
  if (!primed) return;
  primed = null;
  publishWatch();
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> = Promise.resolve();
// A burst of changes is one write. The file is for the next cold start, and leaving the app writes
// it at once (onBackground), so a save while the app is in use can wait this long.
const SAVE_DELAY_MS = 10_000;
// With no file yet, the first one is written soon: an app closed seconds after it was paired still has a Home.
const FIRST_SAVE_MS = 1_000;
/** What the last cache written was made from, each thing by reference: the same again is not written again. */
let savedFrom: unknown[] | null = null;
const DAY_MS = 24 * 60 * 60 * 1000;
function sameRefs(a: unknown[] | null, b: unknown[]): boolean {
  return !!a && a.length === b.length && a.every((item, at) => item === b[at]);
}
function hostResumeInput(pairing: Pairing, cp: HostCheckpoint | undefined): HostResumeInput | null {
  if (!cp || !pairing.deviceId) return null;
  return {
    epoch: cp.epoch,
    deviceId: pairing.deviceId,
    member: pairing.member === true,
    chatSummaryDeltas: cp.chatSummaryDeltas,
    versions: cp.versions,
  };
}
/** Writes the cache now, when the store holds live state worth keeping. */
function saveBootCacheNow() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  // Do not checkpoint a newer acknowledged version against an older, still batched part.
  partsBatcher.flush();
  const state = useApp.getState();
  const topology = currentTopology();
  if (!state.synced || !topology) return;
  const live =
    pool.size > 0
      ? [...pool.values()].filter((entry) => entry.synced).map((entry) => ({
          serverId: entry.pairing.serverId,
          parts: entry.parts,
          resume: hostResumeInput(entry.pairing, checkpoints.get(entry.pairing.serverId)),
        }))
      : state.pairing && client
        ? [{
            serverId: state.pairing.serverId,
            parts: state.parts,
            resume: hostResumeInput(state.pairing, checkpoints.get(state.pairing.serverId)),
          }]
        : [];
  if (!live.length) return;
  const chatId = startupChatId(state);
  const view = chatId ? state.chats[chatId] : undefined;
  const previous = lastCache?.topology === topology.key ? lastCache : null;
  const activeChat = chatId && view ? { chatId, view } : previous?.activeChat?.chatId === chatId ? previous?.activeChat : null;
  const recentChats: CachedChat[] = [];
  const added = new Set<string>(chatId ? [chatId] : []);
  for (const id of recentChatIds) {
    if (added.has(id)) continue;
    const held = state.chats[id];
    if (!held) continue;
    added.add(id);
    recentChats.push({ chatId: id, view: held });
  }
  const byTime = [...(state.parts.chats ?? [])].sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  for (const summary of byTime) {
    if (recentChats.length >= BOOT_RECENT_CHATS) break;
    if (added.has(summary.id)) continue;
    const held = state.chats[summary.id];
    if (!held) continue;
    added.add(summary.id);
    recentChats.push({ chatId: summary.id, view: held });
  }
  // Most changes to the store are not the cache's: a reply's text, a run's steps, who is typing. A
  // cache made from the same lists and the same chat pages as the last one is the last one: it is
  // not made, measured and written again. Once a day it is, so what it holds never ages out unseen.
  const now = Date.now();
  const from: unknown[] = [topology.key, topology.primaryId, Math.floor(now / DAY_MS), activeChat?.chatId, activeChat?.view];
  for (const host of live) {
    from.push(host.serverId, host.resume?.epoch, host.resume?.deviceId, host.resume?.chatSummaryDeltas);
    for (const key of CACHED_KEYS) from.push((host.parts as Record<string, unknown>)[key]);
    for (const key of RESUME_KEYS) from.push(host.resume?.versions[key]);
  }
  for (const chat of recentChats) from.push(chat.chatId, chat.view);
  if (sameRefs(savedFrom, from)) return;
  const cache = buildBootCache({ topology: topology.key, primaryId: topology.primaryId, now, live, previous, activeChat, recentChats });
  if (!cache) return;
  savedFrom = from;
  lastCache = cache;
  saving = saving.then(async () => {
    // A write that failed is tried again by the next save, though nothing changed since.
    if ((await writeBootCache(cache)) === false && savedFrom === from) savedFrom = null;
  });
}
/** Saves the boot cache, but not while a list is being scrolled: then once the last one stops. */
let waitingForIdle = false;
function saveBootCacheWhenIdle() {
  if (!isListScrolling()) return saveBootCacheNow();
  clearTimeout(saveTimer);
  saveTimer = undefined;
  if (waitingForIdle) return;
  waitingForIdle = true;
  void whenScrollIdle().then(() => {
    waitingForIdle = false;
    saveBootCacheNow();
  });
}
/** Persists the current live state immediately and resolves once the write has finished. */
export function flushBootCache(): Promise<void> {
  saveBootCacheNow();
  return saving;
}
let savingStarted = false;
function startBootCacheSaves() {
  if (savingStarted) return;
  savingStarted = true;
  chatCache.start();
  useApp.subscribe((state, prev) => {
    if (primed?.kind === "boot" && state.chats !== prev.chats && state.chats[primed.chatId] !== primed.cached) unprime();
    // The chat cache let go of chats it holds on the device: not a deletion, and not a new page.
    if (releasingChats) return;
    if (!state.synced || (prev.synced && state.parts === prev.parts && state.chats === prev.chats)) return;
    if (state.parts.chats !== prev.parts.chats || (!prev.synced && state.synced)) pruneDeviceSoon();
    let evicted = false;
    if (state.chats !== prev.chats) {
      // Made only when a page changed, and then once: with a thousand chats this list is long.
      let summaries: Map<string, NonNullable<typeof state.parts.chats>[number]> | undefined;
      for (const [id, view] of Object.entries(state.chats)) {
        if (!view || view === prev.chats[id]) continue;
        noteRecentChat(id);
        summaries ??= new Map((state.parts.chats ?? []).map((row) => [row.id, row]));
        const summary = summaries.get(id);
        chatMarks.set(id, summary
          ? { count: summary.count, time: summary.time, activeFork: summary.activeFork }
          : { count: view.total, time: view.messages.at(-1)?.time ?? 0, activeFork: view.activeFork });
      }
      for (const id of Object.keys(prev.chats)) {
        if (prev.chats[id] !== undefined && state.chats[id] === undefined) {
          evicted = true;
          recentChatIds = recentChatIds.filter((item) => item !== id);
          chatMarks.delete(id);
        }
      }
    }
    // Persist soon when a deleted/revoked chat was evicted; otherwise debounce bursts. Never mid-scroll.
    if (evicted) saveBootCacheWhenIdle();
    else saveTimer ??= setTimeout(saveBootCacheWhenIdle, lastCache ? SAVE_DELAY_MS : FIRST_SAVE_MS);
  });
}
/** Deletes a computer's caches once any write in flight has finished. */
function forgetCached(serverId: string) {
  savedFrom = null;
  checkpoints.delete(serverId);
  // The next save carries forward unsynced computers. Removal must also retire that in-memory slice.
  if (lastCache) {
    const { primaryId, hosts, activeChat, recentChats } = lastCache;
    const retained = (chat: CachedChat) => hostOfId(chat.chatId, primaryId) !== serverId;
    lastCache = {
      ...lastCache,
      hosts: hosts.filter((host) => host.serverId !== serverId),
      activeChat: activeChat && retained(activeChat) ? activeChat : undefined,
      recentChats: recentChats?.filter(retained),
    };
  }
  saving = saving.then(() => forgetBootCache(serverId));
  void chatCache.forgetServer(serverId);
}

// ---- The chat cache (chatCache.ts): every chat the person opened, kept on the device as rows, so it
// is shown at once when opened again and is let go from memory once left for a while.

function startupChatId(state: ReturnType<typeof useApp.getState>) {
  return homeChatIdOf(state.parts, usePrefs.getState().homeBot);
}

/** True while the chat cache lets go of chats it holds on the device (not a deletion). */
let releasingChats = false;
/** The chats that stay in memory: on screen, about to be, the Home chat and the few opened last. */
function keptChats(): string[] {
  const state = useApp.getState();
  const home = startupChatId(state);
  return [
    ...watched.shown(),
    ...replies.shown(),
    ...reasoningWatchers.shown(),
    ...(watched.keptPage() ? [watched.keptPage()!] : []),
    ...(primed ? [primed.chatId] : []),
    ...bgWatch,
    ...(lastForegroundChat ? [lastForegroundChat.id] : []),
    ...(home ? [home] : []),
    ...recentChatIds.slice(0, KEEP_RECENT),
  ];
}
const chatCache = createChatCache({
  native: nativeChatSql,
  keep: keptChats,
  hostOf: (chatId) => (pool.size > 0 ? hostOfId(chatId, currentOf(kept)?.serverId ?? null) ?? "" : useApp.getState().pairing?.serverId ?? ""),
  // The computer's own id for a chat (unified view scopes the ids of every computer but the first).
  rawOf: (chatId) => parseScopedId(chatId)?.rawId ?? chatId,
  // Every computer the phone is paired with. Unknown (nothing is purged) while the keychain can't be
  // read or before the kept computers are loaded: an empty list would otherwise look like "none paired".
  paired: () => (savedStorageLocked || !kept.list.length ? null : kept.list.map((pairing) => pairing.serverId)),
  liveHost: (host) => (pool.size > 0 ? !!pool.get(host)?.synced : useApp.getState().synced),
  release: (apply) => {
    releasingChats = true;
    try {
      apply();
    } finally {
      releasingChats = false;
    }
  },
});
/** The scope of the chat cache for the computers in use: none for a profile pairing, as for the boot cache. */
const chatCacheScope = () => {
  const topology = currentTopology();
  return topology ? cacheScopeOf(topology) : null;
};
/** A chat is being opened: it is the last to be let go, and is read back from the device when the store doesn't hold it. */
function openFromDevice(chatId: string) {
  chatCache.opened(chatId);
  if (useApp.getState().chats[chatId] || !chatCache.available()) return;
  void chatCache.restore(chatId);
}
/**
 * Whether the store holds the computer's own page of a chat, which is what lets the computer send
 * only what changed. The device's copy doesn't count: it has no side pane and may be cut to the
 * device's cap, and a computer told the phone holds the page sends nothing when nothing changed. So
 * for a chat shown from the device the computer sends its whole newest page, as for one not held.
 */
function holdsComputersPage(chatId: string) {
  const state = useApp.getState();
  return !!state.chats[chatId] && state.fromDevice[chatId] === undefined;
}
let pruneTimer: ReturnType<typeof setTimeout> | undefined;
/** A live list of chats changed: chats the device holds that it no longer has are removed (soon, once). */
function pruneDeviceSoon() {
  if (!chatCache.available()) return;
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(() => {
    pruneTimer = undefined;
    const state = useApp.getState();
    if (!state.synced || !Array.isArray(state.parts.chats)) return;
    // Only a computer whose own list is live says what is gone; one still showing its boot cache doesn't.
    const liveHosts = pool.size > 0
      ? new Set([...pool.values()].filter((entry) => entry.synced).map((entry) => entry.pairing.serverId))
      : new Set(client && state.pairing ? [state.pairing.serverId] : []);
    chatCache.prune(new Set(state.parts.chats.map((chat) => chat.id)), liveHosts);
  }, 1_000);
  if (typeof pruneTimer === "object" && pruneTimer && "unref" in pruneTimer) (pruneTimer as { unref?: () => void }).unref?.();
}
/** Writes every chat page that changed, now, whatever scrolls (the app is going away). */
export function flushChatCache(): Promise<void> {
  return chatCache.flush({ force: true });
}
/** Resolves once every write and removal of the chat cache asked so far has finished. */
export function chatCacheIdle(): Promise<void> {
  return chatCache.idle();
}

/**
 * Starts over on the computer in use, or on none: the link to the last one is closed, and nothing
 * of it stays in the store or in a cache.
 */
function startOver() {
  activeProfilePairing = null;
  savedFrom = null;
  lastForegroundChat = null;
  bgWatch = [];
  recentChatIds = [];
  chatMarks.clear();
  const pairing = activeDemo?.pairing ?? currentOf(kept);
  stopFollowing();
  forgetComputer();
  chatCache.setScope(chatCacheScope());
  clearTimeout(saveTimer);
  saveTimer = undefined;
  useApp.setState({ pairing, hostedDemo: !!activeDemo, pairings: kept.list, unified: false, unifiedHosts: [], link: "connecting", ...EMPTY, ...(pairing && hydrateFromCache()) });
  if (pairing) followActive();
  else unprime();
}

/** Everything saved about the paired computers, read from the keychain. It throws when the keychain can't be read yet. */
async function readSaved(): Promise<{ kept: Kept; fromOldVersion: boolean }> {
  const index = await readKept(INDEX_KEY);
  // One keychain read per computer, all at once: a phone paired with several waits for the slowest, not the sum.
  const ids = savedIds(index);
  const values = await Promise.all(ids.map((id) => readKept(pairingKey(id))));
  const texts = new Map<string, string | null>(ids.map((id, at) => [id, values[at]]));
  const single = index ? null : await readKept(LEGACY_KEY);
  const read = readKeptComputers(index, (id) => texts.get(id) ?? null, single);
  return { kept: read, fromOldVersion: !index && read.list.length > 0 };
}

let restoring: Promise<void> | undefined;
function retrySavedStorage() {
  if (!savedStorageLocked) return Promise.resolve();
  return restoring ??= restoreSavedStorage().finally(() => { restoring = undefined; });
}

/** A foreground Shortcut can arrive while the first unlock is still restoring
 * the phone's pairings. Join that read instead of treating them as removed. */
export async function prepareShortcutPairings() {
  if (savedStorageLocked) await retrySavedStorage();
  if (savedStorageLocked) throw new Error("Unlock your phone and try again.");
  await loadChatPrefs();
}

/** A user action can skip the target's offline backoff, never its peers'. */
export function wakeShortcutHost(serverId: string) {
  const target = pool.get(serverId)?.client ?? (useApp.getState().pairing?.serverId === serverId ? client : null);
  if (target?.state === "offline") target.wake("retry");
}

async function restoreSavedStorage() {
  try {
    // The choices are read alongside; loadPrefs never throws.
    const [saved] = await Promise.all([readSaved(), loadPrefs()]);
    savedStorageLocked = false;
    // Do not overwrite a pairing made while protected storage was locked. It will be persisted by
    // that flow once storage is available; the next launch can read the complete index.
    if (kept.list.length || useApp.getState().pairings.length) return;
    kept = startupComputers(saved.kept, usePrefs.getState().primaryHost);
    chatCache.setScope(chatCacheScope());
    useApp.setState({ pairing: currentOf(kept), pairings: kept.list, link: "connecting", ...(currentOf(kept) && !useApp.getState().synced && hydrateFromCache()) });
    if (currentOf(kept)) followActive();
  } catch {
    // The phone remains usable with whatever was already in memory until the next foreground.
  }
}

/** Reads what the phone saved and starts following the computer in use, when there is one. */
let booting: Promise<void> | undefined;
export function boot() {
  return booting ??= startApp().catch((error) => {
    booting = undefined;
    throw error;
  });
}

async function startApp() {
  // The keychain can't be read before the phone was unlocked for the first time since it was turned
  // on. Keep any existing pairing and defer locked background reads until the next foreground.
  let lockedWhileAway = false;
  let saved: { kept: Kept; fromOldVersion: boolean } | undefined;
  // The choices are read alongside the pairings (loadPrefs never throws). A retry below reads only
  // the pairings again; restoreSavedStorage reads the choices once more if the keychain was locked.
  let prefsRead = loadPrefs();
  for (let failed = 0; ; ) {
    try {
      saved = await readSaved();
      kept = saved.kept;
      // The keychain opened on a retry: the first read of the choices may have met it locked.
      if (failed) prefsRead = prefsRead.then(loadPrefs);
      // The one pairing an older version saved becomes the list. The old entry goes only once the new ones are written.
      if (saved.fromOldVersion && kept.list[0]) {
        const moved = kept.list[0];
        void savePairing(moved)
          .then(saveIndex)
          .then(() => forget(LEGACY_KEY))
          .catch(() => {});
      }
      break;
    } catch {
      if (AppState.currentState !== "active" || ++failed >= 3) {
        savedStorageLocked = true;
        lockedWhileAway = AppState.currentState !== "active";
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  await prefsRead;
  void bootGeofences();
  kept = startupComputers(kept, usePrefs.getState().primaryHost);
  const held = useApp.getState();
  const pairing = savedStorageLocked ? held.pairing : currentOf(kept);
  // Keep store.settingsHostId in sync so hooks.ts never has to import expo-backed prefs.ts.
  useApp.setState({ settingsHostId: usePrefs.getState().settingsHost ?? null });
  if (typeof usePrefs.subscribe === "function") {
    usePrefs.subscribe((state, prev) => {
      if (state.settingsHost !== prev.settingsHost) {
        useApp.setState({ settingsHostId: state.settingsHost });
      }
    });
  }
  if (!savedStorageLocked) chatCache.setScope(chatCacheScope());
  // The boot cache is drawn in the same update as `booted`, so the first frame after the splash
  // already shows the bots, the tab bar and the Home chat.
  const cached = !savedStorageLocked && pairing && !held.synced ? hydrateFromCache() : {};
  useApp.setState(savedStorageLocked ? { booted: true, pairing, pairings: held.pairings, link: held.link } : { booted: true, pairing, pairings: kept.list, link: "connecting", ...cached });
  startBootCacheSaves();
  // Native state may have changed while the keychain and preferences were loading.
  let soon: ReturnType<typeof setTimeout> | undefined;
  AppState.addEventListener("change", (state) => {
    if (activeDemo && state === "active") checkDemoExpiry(activeDemo);
    if (state === "active") refreshInboxDay();
    else clearTimeout(soon);
    background.setAppState(state);
  });
  background.setAppState(AppState.currentState ?? "unknown");
  if (pairing) followActive();
  // Notifications, and the tools bots can run on this phone. Loaded here, not at the top, because
  // both use this file.
  void import("./push").then((push) => push.startPush()).catch(() => {});
  // The Home Screen and Lock Screen widgets read what the app last saw (src/state/widgets.ts).
  void import("./widgets").then((widgets) => widgets.startWidgets()).catch(() => {});
  // The iOS Share Extension reads pairing credentials from its isolated keychain group (src/state/shareSync.ts).
  void import("./shareSync").then((shareSync) => shareSync.startShareSync()).catch(() => {});
  void import("./device").then((device) => device.startDeviceAnswers()).catch(() => {});
  void import("./watch").then((watch) => watch.startWatchCompanion()).catch(() => {});
  // The foreground transition may have happened while prefs were loading.
  if (lockedWhileAway && AppState.currentState === "active") void retrySavedStorage();
  // Leaving Wi-Fi, or coming back to it, changes how the computer is reached: look again at once.
  try {
    // Internet reachability can fluctuate while the local route is unchanged.
    let last = "";
    Network.addNetworkStateListener((state) => {
      const now = [state.type, state.isConnected].join();
      if (now === last) return;
      last = now;
      clearTimeout(soon);
      if (AppState.currentState !== "active") return;
      soon = setTimeout(() => {
        if (AppState.currentState !== "active") return;
        for (const c of allClients()) {
          nearbyPace.get(c)?.reset();
          c.wake("network");
        }
      }, 150);
    });
  } catch {
    // A build without the network module still follows the app coming to the front.
  }
}

/**
 * What the computer calls this phone: its model ("iPhone 17 Pro"). Since iOS 16 the phone's own name
 * is the bare word "iPhone" without an entitlement, so the person's name goes apart, in `person`.
 */
export const deviceName = () => Device.modelName || Device.deviceName || (Platform.OS === "ios" ? "iPhone" : "Android phone");

let activeDemo: HostedDemo | null = null;
let startingDemo = false;
let endingDemo = false;
let savingLocal = false;
let demoTimer: ReturnType<typeof setTimeout> | undefined;
let demoWrite = Promise.resolve();

function demoAvailable() {
  const state = useApp.getState();
  return state.booted && !savedStorageLocked && !savingLocal && !activeDemo && !activeProfilePairing &&
    !state.pairing && !state.pairings.length && !kept.list.length;
}

function activateDemo(demo: HostedDemo) {
  activeDemo = demo;
  try {
    startOver();
    checkDemoExpiry(demo);
  } catch (error) {
    activeDemo = null;
    startOver();
    throw error;
  }
}

/** Called only after the keychain answered for both manual and profile accounts. */
export async function resumeHostedDemo(text: string) {
  if (!demoAvailable() || startingDemo) return;
  const demo = readDemo(text);
  if (demo && Date.now() - demo.lastUsedAt < DEMO_IDLE_MS) {
    try {
      activateDemo(demo);
      return;
    } catch {
      showToast("Couldn't reconnect to the demo.", "error");
    }
  } else {
    showToast("The demo has ended.");
  }
  await forget(DEMO_KEY).catch(() => showToast("Couldn't clear the saved demo.", "error"));
}

function checkDemoExpiry(demo: HostedDemo) {
  if (demo !== activeDemo) return;
  clearTimeout(demoTimer);
  const remaining = demo.lastUsedAt + DEMO_IDLE_MS - Date.now();
  if (remaining <= 0) return expireDemo(demo);
  demoTimer = setTimeout(() => checkDemoExpiry(demo), remaining);
}

/** Count interaction, not background sync or reconnects. Limit keychain writes during gestures. */
export function noteDemoActivity() {
  const demo = activeDemo;
  if (!demo || endingDemo || useApp.getState().link !== "online") return;
  const now = Date.now();
  if (now - demo.lastUsedAt >= DEMO_IDLE_MS) return expireDemo(demo);
  if (now - demo.lastUsedAt < 60_000) return;
  demo.lastUsedAt = now;
  demoWrite = demoWrite.then(() => keep(DEMO_KEY, JSON.stringify(demo))).catch(() => showToast("Couldn't save demo activity.", "error"));
}

async function clearDemo(demo: HostedDemo) {
  await demoWrite;
  if (demo !== activeDemo) return;
  await forget(DEMO_KEY);
  if (demo !== activeDemo) return;
  clearTimeout(demoTimer);
  activeDemo = null;
  startOver();
}

function expireDemo(demo: HostedDemo) {
  if (demo !== activeDemo || endingDemo) return;
  endingDemo = true;
  void clearDemo(demo).then(() => showToast("The demo has ended."), () => showToast("Couldn't clear the demo. Try End demo again.", "error"))
    .finally(() => { endingDemo = false; });
}

/** Bind the confirmation to the exact pairing shown, not whichever computer is current later. */
export async function endHostedDemo(expected: Pairing) {
  const demo = activeDemo;
  if (!demo || demo.pairing !== expected || endingDemo) return;
  endingDemo = true;
  try {
    await releaseDemo(expoFetch, demo);
    await clearDemo(demo);
  } finally {
    endingDemo = false;
  }
}

export async function startHostedDemo(code: string, current: () => boolean) {
  const allowed = () => current() && demoAvailable();
  if (startingDemo || !allowed()) throw new LinkError("closed", "Start the demo from Welcome.");
  startingDemo = true;
  try {
    await allocateDemo(expoFetch, code, async (target, lease) => {
      if (!allowed()) throw new LinkError("closed", "Demo cancelled.");
      await pairWith(target, "Demo guest", { lease, allowed });
    });
  } finally {
    startingDemo = false;
  }
}

/**
 * Pairs with the computer a code was scanned or typed for, and starts using it. The computers the
 * phone already has stay paired; pairing again with one of them replaces only that pairing.
 * `person` is the name the person gave ("Your name"), sent beside the phone's model.
 */
export async function pairWith(target: PairTarget, person?: string, demo?: { lease: DemoLease; allowed: () => boolean }) {
  if (activeDemo || (startingDemo && !demo)) throw new LinkError("closed", "End the demo before pairing a computer.");
  if (!hasRoom(kept, target.serverId)) throw new LinkError("closed", TOO_MANY);
  // A key that proves a person is holding this phone, made for this pairing. A computer with no
  // window of its own asks for its signature before a phone may turn its screen on, and keeps the
  // public half only from a pairing that reaches it directly. A phone that can't keep one pairs without.
  const presence = demo ? null : await newPresenceKey();
  let pairing: Pairing;
  try {
    const device = demo ? { name: "Demo phone", person: "Demo guest" } : { name: deviceName(), ...(person && { person }), ...(presence && { presenceKey: presence.publicKey }) };
    pairing = await pair(demo ? demoTransport(fetcher, target.hosts) : fetcher, target, { ...device, platform: Platform.OS });
    // A typed address names its computer only now.
    if (!hasRoom(kept, pairing.serverId)) throw new LinkError("closed", TOO_MANY);
  } catch (error) {
    removePresenceKey(presence?.tag);
    throw error;
  }
  if (presence) pairing = { ...pairing, presenceTag: presence.tag };
  if (!demo) return joinWithPairing(pairing);
  if (!demo.allowed() || pairing.serverId !== target.serverId || pairing.serverKey !== target.serverKey || !pairing.deviceId) {
    throw new LinkError("closed", "Demo pairing unavailable.");
  }
  pairing = { ...pairing, name: "Botkins demo", hosts: target.hosts };
  const session = { ...demo.lease, pairing, lastUsedAt: Date.now() };
  try {
    await keep(DEMO_KEY, JSON.stringify(session));
    if (!demo.allowed()) throw new LinkError("closed", "Demo cancelled.");
    activateDemo(session);
  } catch (error) {
    await forget(DEMO_KEY);
    throw error;
  }
  return pairing;
}

/** Finds a team invite from its relay card and checks that the host still supports joins. */
export async function findTeamInvite(code: string, expectedServerKey?: string) {
  let target: Awaited<ReturnType<typeof findInvite>>;
  try {
    target = await findInvite(fetcher, code, { serverKey: expectedServerKey });
  } catch (error) {
    if (!__DEV__) throw error;
    const demo = await findHost(fetcher, ["127.0.0.1:47620"], expectedServerKey ? { serverKey: expectedServerKey } : undefined).catch(() => {
      throw error;
    });
    target = {
      code,
      serverId: demo.hello.serverId,
      serverKey: demo.hello.publicKey,
      name: demo.hello.name || "Demo team",
      hosts: [demo.host],
      room: "",
      relayBase: "",
    };
  }
  const { hello } = await findHost(fetcher, target.hosts, { serverId: target.serverId, serverKey: target.serverKey }).catch((error: unknown) => {
    if (error instanceof LinkError && error.code === "not-found") throw new LinkError("offline", "Can't reach " + target.name + " right now. Try again when the owner's computer is on.");
    throw error;
  });
  if (hello.join !== true) throw new LinkError("protocol", "Update Botkins on the owner's computer");
  return { target, computerName: hello.name };
}

/** Starts a join request for this phone, keeping the same encrypted client key for later checks. `person` names the member. */
export function startTeamJoin(target: JoinTarget, person?: string) {
  if (!hasRoom(kept, target.serverId)) return Promise.reject(new LinkError("closed", TOO_MANY));
  return startJoin(fetcher, target, { name: deviceName(), platform: Platform.OS, kind: "phone", ...(person && { person }) });
}

export function checkTeamJoin(attempt: JoinAttempt) {
  return checkJoin(fetcher, attempt);
}

/** Saves a personal pairing or approved team membership and makes it the one in use. */
export async function joinWithPairing(pairing: Pairing) {
  if (activeDemo || startingDemo) throw new LinkError("closed", "End the demo before pairing a computer.");
  if (!hasRoom(kept, pairing.serverId)) throw new LinkError("closed", TOO_MANY);
  const previous = kept.list.find((item) => item.serverId === pairing.serverId);
  removePresenceKey(previous?.presenceTag);
  const next = withPairing(kept, pairing);
  savingLocal = true;
  try {
    await savePairing(pairing);
    kept = next;
    await saveIndex();
  } finally {
    savingLocal = false;
  }
  if (previous && (previous.deviceId !== pairing.deviceId || Boolean(previous.member) !== Boolean(pairing.member))) {
    forgetCached(pairing.serverId);
  }
  startOver();
  void import("@/state/profile").then((profile) => profile.onLocalPairing(pairing)).catch(() => {});
  return pairing;
}

/** Connects to a host from the profile directory without changing the phone's local pairing list. */
export async function connectProfileHost(
  target: ProfileHost,
  issueTicket: (publicKey: string) => Promise<string>,
  person?: string,
): Promise<Pairing> {
  const link = await import("@/link/client") as unknown as {
    profileConnect?: (fetcher: FetchLike, target: ProfileHost, device: PairDevice, issueTicket: (publicKey: string) => Promise<string>) => Promise<Pairing>;
  };
  if (!link.profileConnect) throw new LinkError("protocol", "This version of Botkins cannot connect to a profile host.");
  return link.profileConnect(fetcher, target, { name: deviceName(), platform: Platform.OS, kind: "phone", ...(person && { person }) }, issueTicket);
}

/** Binds an already-authorized local pairing to a profile without changing the active computer. */
export async function bindProfileHost(pairing: Pairing, issueTicket: () => Promise<string>): Promise<ProfileHost> {
  const ticket = await issueTicket();
  const temporary = new LinkClient(pairing, { fetch: fetcher, onParts() {}, onState() {} });
  try {
    return await temporary.call<ProfileHost>("link.profile.bind", ticket);
  } finally {
    temporary.stop();
  }
}

/** Removes this profile's trust from a locally reachable host before its directory entry is deleted. */
export async function unbindProfileHost(pairing: Pairing, profileId: string): Promise<void> {
  const temporary = new LinkClient(pairing, { fetch: fetcher, onParts() {}, onState() {} });
  try {
    await temporary.call("link.profile.unbind", profileId);
  } finally {
    temporary.stop();
  }
}

/** Removes local keys that were upgraded to profile trust; unbound manual pairings remain. */
export async function dropProfileBoundPairings(serverIds: ReadonlyArray<string>) {
  if (!serverIds.length) return;
  const remove = new Set(serverIds);
  if (activeProfilePairing && remove.has(activeProfilePairing.serverId)) activeProfilePairing = null;
  const removed = kept.list.filter((pairing) => remove.has(pairing.serverId));
  if (!removed.length) return;
  for (const pairing of removed) {
    removePresenceKey(pairing.presenceTag);
    forgetCached(pairing.serverId);
    await forget(pairingKey(pairing.serverId)).catch(() => {});
  }
  kept = tidy(kept.list.filter((pairing) => !remove.has(pairing.serverId)), kept.current);
  await saveIndex().catch(() => {});
  startOver();
}

/** Uses an enrolled profile pairing while leaving any manual pairing for the same computer intact. */
export function activateProfilePairing(pairing: Pairing) {
  if (activeDemo) throw new LinkError("closed", "End the demo before using a profile.");
  // The phone's own pairing, which the profile only vouches for, is used as any other: it keeps what the
  // device holds of that computer. Signing out forgets it all (dropProfileBoundPairings).
  if (kept.list.some((own) => own.serverId === pairing.serverId && own.secretKey === pairing.secretKey)) {
    if (!activeProfilePairing && kept.current === pairing.serverId) return;
    activeProfilePairing = null;
    kept = using(kept, pairing.serverId);
    startOver();
    void saveIndex().catch(() => {});
    return;
  }
  if (activeProfilePairing?.serverId === pairing.serverId && activeProfilePairing.secretKey === pairing.secretKey) return;
  stopFollowing();
  activeProfilePairing = pairing;
  seed = null;
  unprime();
  // A profile pairing keeps nothing on the device, as the boot cache keeps nothing of it.
  chatCache.setScope(null);
  useApp.setState({ pairing, link: "connecting", route: null, synced: false, hydrated: false, parts: {}, texts: {}, chats: {}, fromDevice: {}, running: {}, contexts: {}, models: undefined, providers: undefined, skills: undefined });
  follow(pairing);
}

/** Returns to the currently selected manual pairing after profile sign-out or host removal. */
export function deactivateProfilePairing() {
  if (!activeProfilePairing) return;
  activeProfilePairing = null;
  startOver();
}

/** Starts using another computer this phone is paired with. The one in use until now stays paired. */
export async function switchComputer(serverId: string) {
  if (usePrefs.getState().unifiedHosts) {
    setPrefs({ unifiedHosts: false });
  }
  if (activeProfilePairing) {
    activeProfilePairing = null;
    startOver();
  }
  const next = using(kept, serverId);
  if (next === kept) return;
  const changed = next.current !== kept.current || pool.size > 0;
  kept = next;
  if (changed) startOver();
  await saveIndex().catch(() => {});
}

/** Switches unified multi-host mode on or off across connected computers. */
export function setUnifiedHosts(enabled: boolean) {
  if (usePrefs.getState().unifiedHosts === enabled && (enabled ? pool.size > 1 : pool.size === 0)) return;
  setPrefs({ unifiedHosts: enabled });
  startOver();
}

/** Includes or excludes one paired computer from the unified view. */
export function setUnifiedHostIncluded(serverId: string, included: boolean) {
  const prev = usePrefs.getState().excludedUnifiedHosts;
  if (included === !prev.includes(serverId)) return;
  const next = included ? prev.filter((id) => id !== serverId) : [...prev, serverId];
  setPrefs({ excludedUnifiedHosts: next });
  if (usePrefs.getState().unifiedHosts) startOver();
}

/** Picks which computer host-scoped Settings apply to while unified mode is active. */
export function setSettingsHost(serverId: string) {
  setPrefs({ settingsHost: serverId });
  useApp.setState({ settingsHostId: serverId });
  if (pool.size > 0) {
    useApp.setState({ models: undefined, modelsHostId: null, providers: undefined, providersHostId: null, skills: undefined, skillsHostId: null });
    pushMergedUnifiedParts();
  }
}

/**
 * Sets (or clears) the preferred primary computer and applies it immediately to the active session
 * instead of waiting for the next app launch.
 */
export async function setPrimaryHost(serverId: string | null) {
  const prefs = usePrefs.getState();
  const prevPrimary = kept.current;
  const plan = resolvePrimaryHostChange({
    nextPrimary: serverId,
    knownIds: kept.list.map((item) => item.serverId),
    prevPrimary,
    unifiedHosts: prefs.unifiedHosts,
    excludedUnifiedHosts: prefs.excludedUnifiedHosts,
    settingsHost: prefs.settingsHost,
  });
  if (!plan.accept) return;
  setPrefs({ primaryHost: plan.primaryHost });
  if (!plan.primaryHost) return;
  if (prevPrimary !== plan.primaryHost) {
    kept = using(kept, plan.primaryHost);
    await saveIndex().catch(() => {});
    if (plan.nextSettingsHost !== undefined) setPrefs({ settingsHost: plan.nextSettingsHost });
    startOver();
  } else if (plan.nextSettingsHost && prefs.settingsHost !== plan.nextSettingsHost) {
    setSettingsHost(plan.nextSettingsHost);
  }
}

const ownsUsage = ({ pairing, parts }: Pick<PooledHost, "pairing" | "parts">) => !pairing.member && parts.meta?.you?.kind !== "member";

/**
 * Fetches a Usage report for either one specific computer (`hostId` set) or every owned computer in Unified mode
 * (`hostId === "all"` or omitted when Unified mode has 2+ computers), merging them cleanly via `mergeUsageReports`.
 */
export async function loadUnifiedUsage(
  days: number,
  filter?: import("@/link/types").UsageFilter,
  hostId?: string | "all",
): Promise<{ report: import("@/link/types").UsageReport; failedHosts: string[]; hostCount: number }> {
  const primaryId = currentOf(kept)?.serverId ?? [...pool.keys()][0] ?? useApp.getState().pairing?.serverId;
  const singleHostId = currentOf(kept)?.serverId ?? [...pool.keys()][0] ?? useApp.getState().pairing?.serverId;
  const singleSupportsCostV2 =
    pool.size === 1
      ? !![...pool.values()][0].parts.meta?.capabilities?.includes("usage-cost-v2")
      : !!useApp.getState().parts.meta?.capabilities?.includes("usage-cost-v2");
  const callArgsFor = (targetHostId: string | undefined, supportsCostV2: boolean) => {
    const f = usageFilterForHost(filter, { targetHostId, primaryId, supportsCostV2 });
    return f ? ([days, f] as const) : ([days] as const);
  };
  // Always resolve an explicit named host first so an offline/missing computer never silently returns another computer's report.
  if (hostId && hostId !== "all") {
    if (pool.size > 0) {
      const entry = pool.get(hostId);
      if (!entry) throw new LinkError("offline", "That computer is offline.");
      if (!ownsUsage(entry)) throw new LinkError("remote", "Only the owner can see usage.");
      const supportsCostV2 = !!entry.parts.meta?.capabilities?.includes("usage-cost-v2");
      const raw = await entry.client.call<import("@/link/types").UsageReport>("usage", ...callArgsFor(hostId, supportsCostV2));
      const report =
        hostId === primaryId
          ? raw
          : (await import("@/features/usage/view")).mergeUsageReports([
              {
                hostId,
                hostName: entry.pairing.name,
                isPrimary: false,
                report: raw,
                scopeId: (id) => scopeId(hostId, id),
              },
            ])!;
      return { report, failedHosts: [], hostCount: 1 };
    }
    const activeId = useApp.getState().pairing?.serverId;
    if (!client || activeId !== hostId) throw new LinkError("offline", "That computer is offline.");
    const f = usageFilterForHost(filter, { targetHostId: singleHostId, primaryId: singleHostId, supportsCostV2: singleSupportsCostV2 });
    const report = f ? await api.usage(days, f) : await api.usage(days);
    return { report, failedHosts: [], hostCount: 1 };
  }
  // Non-unified or single-host ("all" / default): use the normal api.usage path with host-safe filter shaping.
  if (pool.size <= 1) {
    const f = usageFilterForHost(filter, { targetHostId: singleHostId, primaryId: singleHostId, supportsCostV2: singleSupportsCostV2 });
    const report = f ? await api.usage(days, f) : await api.usage(days);
    return { report, failedHosts: [], hostCount: 1 };
  }
  const allEntries = [...pool.values()].filter(ownsUsage);
  if (!allEntries.length) throw new LinkError("remote", "Only the owner can see usage.");
  const parsedFilterBot = filter?.botId ? parseScopedId(filter.botId) : null;
  const botOwnerHostId = filter?.botId ? (parsedFilterBot ? parsedFilterBot.hostId : primaryId) : undefined;
  // When filtering by a bot, skip online pre-usage-cost-v2 hosts that do not own the bot so they
  // neither fail with "Choose a harness." nor pollute the selected bot's metrics with unfiltered turns.
  const entries = filter?.botId
    ? (() => {
        const eligible = allEntries.filter(
          (entry) => entry.parts.meta?.capabilities?.includes("usage-cost-v2") || entry.pairing.serverId === botOwnerHostId,
        );
        return eligible.length ? eligible : allEntries;
      })()
    : allEntries;
  const settled = await Promise.allSettled(
    entries.map(async (entry) => {
      const supportsCostV2 = !!entry.parts.meta?.capabilities?.includes("usage-cost-v2");
      return {
        hostId: entry.pairing.serverId,
        hostName: entry.pairing.name,
        isPrimary: entry.pairing.serverId === primaryId,
        report: await entry.client.call<import("@/link/types").UsageReport>("usage", ...callArgsFor(entry.pairing.serverId, supportsCostV2)),
        scopeId: (id: string) => scopeId(entry.pairing.serverId, id),
      };
    }),
  );
  const ok: import("@/features/usage/view").HostTaggedReport<import("@/link/types").UsageReport>[] = [];
  const failedHosts: string[] = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    if (res.status === "fulfilled") ok.push(res.value);
    else failedHosts.push(entries[i].pairing.name);
  }
  if (!ok.length) {
    const firstErr = settled[0]?.status === "rejected" ? settled[0].reason : new LinkError("offline", "Couldn't reach any computer.");
    throw firstErr;
  }
  const { mergeUsageReports } = await import("@/features/usage/view");
  const report = mergeUsageReports(ok)!;
  return { report, failedHosts, hostCount: ok.length };
}

/** The Shortcuts computer picker can open before the foreground app has booted. */
export async function shortcutHosts() {
  const { kept } = await readSaved();
  return kept.list.slice().sort((a, b) => Number(b.serverId === kept.current) - Number(a.serverId === kept.current))
    .map(({ serverId, name }) => ({ id: serverId, name }));
}

/** An App Intent may run before a scene exists. Read its pairing without starting the UI or changing its computer. */
export async function shortcutLink(host?: string) {
  const { kept: saved } = await readSaved();
  const pairing = host ? saved.list.find(item => item.serverId === host) : currentOf(saved);
  if (!pairing) throw new Error(host ? "This computer is no longer paired." : "Open Botkins and pair with your computer first.");
  return { host: pairing.serverId, name: pairing.name, link: new LinkClient(pairing, { permit: permitAI, fetch: fetcher, onState() {}, onParts() {} }) };
}

/**
 * Makes one call to every paired computer that is not the one in use, each over a link of its own
 * that is closed again. For what all of them have to hear (notifications were turned off). A
 * computer that can't be reached now is skipped; it hears it the next time the phone uses it.
 */
export async function tellOthers(method: string, ...args: unknown[]) {
  const others = kept.list.filter((pairing) => pairing.serverId !== kept.current);
  await Promise.all(
    others.map(async (pairing) => {
      const other = new LinkClient(pairing, { fetch: fetcher, onParts() {}, onState() {} });
      try {
        await Promise.race([other.call(method, ...args), new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late")), 12_000))]);
      } catch {
        // Not reachable, or it refused: nothing more to do from here.
      } finally {
        other.stop();
      }
    }),
  );
}

/** Keeps a paired computer's new name, saved for the next start, and tells the profile directory. */
function keepName(serverId: string, name: string) {
  const pairing = kept.list.find((item) => item.serverId === serverId);
  if (!pairing || !name || pairing.name === name) return;
  const next = { ...pairing, name };
  kept = withDetails(kept, next);
  const entry = pool.get(serverId);
  if (entry) entry.pairing = next;
  useApp.setState(kept.current === serverId ? { pairing: next, pairings: kept.list } : { pairings: kept.list });
  void savePairing(next).catch(() => {});
  void import("@/state/profile").then((profile) => profile.syncLocalPairings()).catch(() => {});
}

/** An owner's computer that can be renamed for every device announced its name: the phone keeps it. */
function adoptName(serverId: string, incoming: Partial<Parts>) {
  const meta = incoming.meta as { name?: string; capabilities?: string[]; you?: { kind?: string } } | undefined;
  const pairing = kept.list.find((item) => item.serverId === serverId);
  if (!meta?.name || !pairing || pairing.member || !meta.capabilities?.includes("host-rename-v1")) return;
  keepName(serverId, meta.name);
}

/**
 * Renames a paired computer. An owner's computer with "host-rename-v1" takes the name itself, so
 * every device and the profile directory show it (`synced`); a team or an older computer is renamed
 * on this phone only.
 */
export async function renameComputer(serverId: string, name: string): Promise<{ name: string; synced: boolean }> {
  const clean = name.trim();
  if (!clean || clean.length > 60) throw new Error("Give the computer a name of up to 60 characters.");
  const pairing = kept.list.find((item) => item.serverId === serverId);
  if (!pairing) throw new Error("That computer is no longer paired.");
  const live = pool.get(serverId) ?? (client && kept.current === serverId ? { client, parts: useApp.getState().parts } : null);
  const capabilities = live?.parts.meta?.capabilities;
  let synced = false;
  let named = clean;
  if (!pairing.member && (!capabilities || capabilities.includes("host-rename-v1"))) {
    const caller = live?.client ?? new LinkClient(pairing, { fetch: fetcher, onParts() {}, onState() {} });
    try {
      named = (await caller.call<{ name: string }>("link.host.rename", clean))?.name || clean;
      synced = true;
    } catch (error) {
      if (error instanceof LinkError && error.code === "offline") throw new Error(pairing.name + " can't be reached right now. Try again when it is online.");
      if (!/support that yet|can't be done from a phone/i.test(error instanceof Error ? error.message : String(error))) throw error;
    } finally {
      if (!live) caller.stop();
    }
  }
  keepName(serverId, named);
  return { name: named, synced };
}

/** Forgets the computer in use. It is told first, when it can be reached. The phone goes on with another computer when it has one. */
export async function unpair() {
  if (activeDemo) throw new LinkError("closed", "Use End demo to disconnect.");
  const pairing = currentOf(kept);
  const old = client;
  if (old && useApp.getState().link === "online") await old.call("link.unpair").catch(() => {});
  if (pairing) {
    removePresenceKey(pairing.presenceTag);
    forgetCached(pairing.serverId);
    kept = without(kept, pairing.serverId);
    await forget(pairingKey(pairing.serverId)).catch(() => {});
    await saveIndex().catch(() => {});
    await forget(LEGACY_KEY).catch(() => {});
  }
  startOver();
}

type Api = { [K in keyof Calls]: (...args: Parameters<Calls[K]>) => Promise<ReturnType<Calls[K]>> };

/** Handles calls targeting a merged virtual built-in space (`unified~builtin~<kind>`) across pooled hosts. */
async function handleMergedSpaceCall(method: string, args: unknown[], primaryId: string): Promise<unknown> {
  const spaces = useApp.getState().parts.spaces ?? [];
  const findMerged = (id: unknown) =>
    typeof id === "string" && parseMergedBuiltinSpaceId(id) ? spaces.find((s) => s.id === id) : undefined;

  // spaces.read(mergedId): fan out to every included online host and combine panels/cards.
  if (method === "spaces.read") {
    const space = findMerged(args[0]);
    if (!space?.merged) return Promise.reject(new LinkError("not-found", "This space no longer exists."));
    const { sources, offlineCount } = space.merged;
    const responses = await Promise.all(
      sources.map(async (src) => {
        const entry = pool.get(src.hostId);
        if (!entry || entry.link !== "online") {
          return { hostId: src.hostId, hostName: src.hostName, failed: true };
        }
        try {
          const raw = await entry.client.call<import("@/link/types").SpaceContent>("spaces.read", src.rawSpaceId);
          const content = rescopeMobileResult("spaces.read", raw, src.hostId, primaryId);
          return { hostId: src.hostId, hostName: src.hostName, content };
        } catch {
          return { hostId: src.hostId, hostName: src.hostName, failed: true };
        }
      }),
    );
    const anySucceeded = responses.some((r) => !r.failed && r.content);
    if (!anySucceeded && sources.length > 0) {
      throw new LinkError("offline", "Couldn't reach any computer for this space.");
    }
    return combineMergedSpaceContent(space.id, space.rev, responses, offlineCount);
  }

  // link.spaces.seen(mergedId, itemId?): route to itemId's host when itemId is given, else fan out to all sources.
  if (method === "link.spaces.seen") {
    const space = findMerged(args[0]);
    if (!space?.merged) return null;
    const itemId = typeof args[1] === "string" ? args[1] : undefined;
    if (itemId) {
      const targetHost = hostOfId(itemId, primaryId);
      const src = space.merged.sources.find((s) => s.hostId === targetHost);
      const entry = src ? pool.get(src.hostId) : undefined;
      if (!src || !entry || entry.link !== "online") return null;
      return entry.client.call("link.spaces.seen", src.rawSpaceId, unscopeId(itemId)).catch(() => null);
    }
    await Promise.all(
      space.merged.sources.map((src) => {
        const entry = pool.get(src.hostId);
        if (!entry || entry.link !== "online") return Promise.resolve();
        return entry.client.call("link.spaces.seen", src.rawSpaceId).catch(() => {});
      }),
    );
    return null;
  }

  // link.spaces.here(mergedId | null, panelId?): fan out presence to sources (or clear on all pooled hosts).
  if (method === "link.spaces.here") {
    const id = args[0];
    const panelId = typeof args[1] === "string" ? args[1] : undefined;
    if (id === null) {
      await Promise.all(
        [...pool.values()].map((entry) =>
          entry.link === "online" ? entry.client.call("link.spaces.here", null).catch(() => {}) : Promise.resolve(),
        ),
      );
      return null;
    }
    const space = findMerged(id);
    if (!space?.merged) return null;
    const panelHost = panelId ? hostOfId(panelId, primaryId) : null;
    await Promise.all(
      space.merged.sources.map((src) => {
        const entry = pool.get(src.hostId);
        if (!entry || entry.link !== "online") return Promise.resolve();
        const rawPanel = panelId && panelHost === src.hostId ? unscopeId(panelId) : undefined;
        return entry.client.call("link.spaces.here", src.rawSpaceId, rawPanel).catch(() => {});
      }),
    );
    return null;
  }

  // link.spaces.notify(mergedId, mode): apply notification mode across all online sources.
  if (method === "link.spaces.notify") {
    const space = findMerged(args[0]);
    if (!space?.merged) return null;
    await Promise.all(
      space.merged.sources.map((src) => {
        const entry = pool.get(src.hostId);
        if (!entry || entry.link !== "online") return Promise.resolve();
        return entry.client.call("link.spaces.notify", src.rawSpaceId, args[1]).catch(() => {});
      }),
    );
    return null;
  }

  // link.spaces.arrange({ order, pinned }): partition per host, expanding any merged virtual id back to each host's own builtin space id.
  if (method === "link.spaces.arrange" && args[0] && typeof args[0] === "object") {
    const input = args[0] as { order?: string[]; pinned?: string[] };
    const mergedById = new Map(spaces.filter((s) => s.merged).map((s) => [s.id, s]));
    const perHost = new Map<string, { order: string[]; pinned: string[] }>();
    const ensure = (hid: string) => {
      let bucket = perHost.get(hid);
      if (!bucket) {
        bucket = { order: [], pinned: [] };
        perHost.set(hid, bucket);
      }
      return bucket;
    };
    const pushList = (ids: string[] | undefined, field: "order" | "pinned") => {
      for (const id of ids ?? []) {
        const m = mergedById.get(id);
        if (m?.merged) {
          for (const src of m.merged.sources) {
            const b = ensure(src.hostId);
            if (!b[field].includes(src.rawSpaceId)) b[field].push(src.rawSpaceId);
          }
        } else {
          const hid = hostOfId(id, primaryId);
          if (!hid) continue;
          const raw = unscopeId(id);
          const b = ensure(hid);
          if (!b[field].includes(raw)) b[field].push(raw);
        }
      }
    };
    pushList(input.order, "order");
    pushList(input.pinned, "pinned");
    // Build canonical cross-host pinOrder so desktop and phone sync the exact pinned order across all hosts.
    const pinOrder: string[] = [];
    for (const id of input.pinned ?? []) {
      const m = mergedById.get(id);
      const key = m?.builtin
        ? "builtin:" + m.builtin
        : (() => {
            const hid = hostOfId(id, primaryId);
            if (!hid) return null;
            return "host:" + hid + ":" + unscopeId(id);
          })();
      if (key && !pinOrder.includes(key)) pinOrder.push(key);
    }
    await Promise.all(
      [...perHost.entries()].map(([hid, plan]) => {
        const entry = pool.get(hid);
        if (!entry || entry.link !== "online") return Promise.resolve();
        return entry.client.call("link.spaces.arrange", { ...plan, pinOrder }).catch(() => {});
      }),
    );
    return null;
  }

  // spaces.newPanel / spaces.ask with a merged spaceId: route to explicit hostId, botId's host, or settingsHost/primary.
  if ((method === "spaces.newPanel" || method === "spaces.ask") && args[0] && typeof args[0] === "object") {
    const input = args[0] as Record<string, unknown>;
    const space = findMerged(input.spaceId);
    if (space?.merged) {
      const explicitHost = typeof input.hostId === "string" && input.hostId ? input.hostId : null;
      const botHost = typeof input.botId === "string" && input.botId ? hostOfId(input.botId, primaryId) : null;
      const panelHost = typeof input.panelId === "string" && input.panelId ? hostOfId(input.panelId, primaryId) : null;
      const desiredHost = explicitHost ?? panelHost ?? botHost ?? usePrefs.getState().settingsHost ?? primaryId;
      const resolved = resolveMergedSpaceTarget(space, desiredHost);
      if (!resolved) throw new LinkError("offline", "No online computer available for this space.");
      const entry = pool.get(resolved.hostId);
      if (!entry || entry.link !== "online") throw new LinkError("offline", "That computer is not connected.");
      const { hostId: _strip, ...rest } = input;
      const nextPayload = {
        ...rest,
        spaceId: resolved.rawSpaceId,
        ...(typeof rest.botId === "string" && { botId: unscopeId(rest.botId) }),
        ...(typeof rest.panelId === "string" && { panelId: unscopeId(rest.panelId) }),
        ...(typeof rest.projectId === "string" && { projectId: unscopeId(rest.projectId) }),
      };
      const result = await entry.client.call(method, nextPayload);
      return rescopeMobileResult(method, result, resolved.hostId, primaryId);
    }
  }

  // spaces.movePanel(panelId, { spaceId, before }): resolve merged destination spaceId to panel's own host.
  if (method === "spaces.movePanel" && typeof args[0] === "string" && args[1] && typeof args[1] === "object") {
    const to = args[1] as { spaceId?: string; before?: string | null; standalone?: boolean };
    const space = findMerged(to.spaceId);
    if (space?.merged) {
      const panelHost = hostOfId(args[0], primaryId);
      const src = space.merged.sources.find((s) => s.hostId === panelHost);
      if (!src) throw new LinkError("remote", "A panel can only move to a space on the same computer.");
      const entry = pool.get(src.hostId);
      if (!entry || entry.link !== "online") throw new LinkError("offline", "That computer is not connected.");
      const nextTo = {
        spaceId: src.rawSpaceId,
        ...(to.standalone && { standalone: true }),
        before: to.before && hostOfId(to.before, primaryId) === src.hostId ? unscopeId(to.before) : null,
      };
      const result = await entry.client.call("spaces.movePanel", unscopeId(args[0]), nextTo);
      return rescopeMobileResult(method, result, src.hostId, primaryId);
    }
  }

  return undefined;
}

function followingHostMatches(hostId: unknown) {
  const { pairing, parts, synced, link } = useApp.getState();
  return !pool.size && synced && link === "online" && !!pairing && !pairing.member && parts.meta?.you?.kind === "owner" &&
    parts.meta.serverId === pairing.serverId && parts.meta.capabilities.includes("continuous-improvement-v1") &&
    !!parts.improvement?.hostId && hostId === parts.improvement.hostId;
}

/** A promotion can resume after the keychain unlocks. Recheck before sending even the goal title. */
export function createFollowingGoal(hostId: string, title: string) {
  if (!followingHostMatches(hostId)) throw new LinkError("offline", "The computer changed. Reopen Following up.");
  return api.goalCreate({ title, category: "other" });
}

/** The computer's calls, by name: `await api.addBot({...})`. Each rejects with a LinkError. */
export const api = new Proxy({} as Api, {
  get: (_target, method: string) => (...args: unknown[]) => {
    if (method === "inboxTodos") return Promise.reject(new LinkError("offline", "Open My to-dos on one computer."));
    if (pool.size > 0) {
      const primaryId = currentOf(kept)?.serverId;
      if (!primaryId) return Promise.reject(new LinkError("offline", "Pair with your computer first."));
      // Merged built-in spaces (`unified~builtin~*`) and multi-host space calls (`link.spaces.arrange`, `link.spaces.here(null)`).
      if (
        method === "link.spaces.arrange" ||
        (method === "link.spaces.here" && (args[0] === null || parseMergedBuiltinSpaceId(args[0]) !== null)) ||
        ((method === "spaces.read" || method === "link.spaces.seen" || method === "link.spaces.notify") && parseMergedBuiltinSpaceId(args[0]) !== null) ||
        ((method === "spaces.newPanel" || method === "spaces.ask") && args[0] && typeof args[0] === "object" && parseMergedBuiltinSpaceId((args[0] as { spaceId?: unknown }).spaceId) !== null) ||
        (method === "spaces.movePanel" && args[1] && typeof args[1] === "object" && parseMergedBuiltinSpaceId((args[1] as { spaceId?: unknown }).spaceId) !== null)
      ) {
        return handleMergedSpaceCall(method, args, primaryId);
      }
      const route = routeMobileCall(method, args, {
        primaryId,
        settingsHostId: usePrefs.getState().settingsHost,
        poolIds: [...pool.keys()],
      });
      if (route.kind === "unavailable") {
        return Promise.reject(new LinkError("offline", route.error));
      }
      if (route.kind === "fanout") {
        return Promise.all(
          route.calls.map((c) => {
            const entry = pool.get(c.hostId);
            if (!entry) return Promise.reject(new LinkError("offline", "Computer is not connected."));
            return entry.client.call(method, ...c.args);
          }),
        );
      }
      const entry = pool.get(route.hostId);
      if (!entry) return Promise.reject(new LinkError("offline", "Computer is not connected."));
      const checked = guardHostCall(method, route.args, entry.parts.meta?.capabilities);
      if (checked.reject) return Promise.reject(checked.reject);
      return entry.client.call(method, ...checked.args).then((result) => rescopeMobileResult(method, result, route.hostId, primaryId));
    }
    if (!client) return Promise.reject(new LinkError("offline", "Pair with your computer first."));
    if (method === "improvementRead" || method === "improvementMutate") {
      const request = args[0];
      if (!request || typeof request !== "object" || !("hostId" in request) || !followingHostMatches(request.hostId)) {
        return Promise.reject(new LinkError("offline", "Reconnect to the original computer to use Following up."));
      }
    }
    const checked = guardHostCall(method, args, useApp.getState().parts.meta?.capabilities);
    if (checked.reject) return Promise.reject(checked.reject);
    return client.call(method, ...checked.args);
  },
});

export function defaultThreadProject(botId: string) {
  const state = useApp.getState();
  const host = hostOfId(botId, state.pairing?.serverId ?? null);
  const source = state.unified ? host && pool.get(host) : state;
  return source ? projectForBot(liveProjectParts(source), botId, useChatPrefs.getState().defaultProject) : undefined;
}

/** Direct starts only. The New chat sheet submits its own choice, including No project. */
export function startBotThread(botId: string) {
  const project = defaultThreadProject(botId);
  return project ? api.startProjectChat([botId], project) : api.createChat(botId);
}

/** Upload calls have no chat ID on the wire. Pin the destination before opening the file. */
export function attachmentLink(target?: string) {
  const primary = currentOf(kept)?.serverId ?? null;
  const id = target ? hostOfId(target, primary) : primary;
  const host = pool.size ? id && pool.get(id)?.client : client;
  if (!host) throw new LinkError("offline", "Reconnect to that computer first.");
  return host;
}

/** Binds calls to the computer active right now; if the person switches computers mid-flow, `isCurrent()` turns false and further calls are ignored. */
export function boundApi(): { api: Api; isCurrent: () => boolean } {
  const host = client;
  const wasUnified = pool.size > 0;
  const isCurrent = () => (wasUnified ? pool.size > 0 && client === host : client === host);
  const bound = new Proxy({} as Api, {
    get: (_target, method: string) => (...args: unknown[]) => {
      if (!host) return Promise.reject(new LinkError("offline", "Pair with your computer first."));
      if (!isCurrent()) return Promise.resolve(undefined);
      return (api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args);
    },
  });
  return { api: bound, isCurrent };
}

type MemoryImportMethod =
  | "botMemoryImportConnectors"
  | "botMemoryImportUploadChunk"
  | "botMemoryImportParse"
  | "botMemoryImportStatus"
  | "botMemoryImportConfirm"
  | "botMemoryImportCancel";

export type BoundBotHost = {
  hostId: string | null;
  rawBotId: string;
  isAlive: () => boolean;
  createChat(signal: AbortSignal): Promise<string>;
  call<K extends MemoryImportMethod>(
    method: K,
    ...rest: Calls[K] extends (botId: string, ...args: infer R) => unknown ? R : never
  ): Promise<ReturnType<Calls[K]>>;
};

/**
 * Pin a bot-scoped operation to the exact host LinkClient and unscoped botId resolved
 * before the picker or parse begins. Never scans payload arguments for host prefixes, and fails
 * closed if the pinned host changes, disconnects, or is unpaired mid-flow.
 */
export function bindBotHost(botId: string): BoundBotHost {
  const unified = pool.size > 0;
  const parsed = unified ? parseScopedId(botId) : null;
  const primaryHostId = currentOf(kept)?.serverId ?? null;
  const targetHostId = unified
    ? (parsed?.hostId ?? primaryHostId)
    : (useApp.getState().pairing?.serverId ?? null);
  const rawBotId = parsed ? parsed.rawId : botId;
  const pinnedClient = unified ? (targetHostId ? pool.get(targetHostId)?.client ?? null : null) : client;

  const isAlive = () => {
    if (!pinnedClient) return false;
    if (unified) {
      return !!targetHostId && pool.get(targetHostId)?.client === pinnedClient;
    }
    return client === pinnedClient && (targetHostId === null || useApp.getState().pairing?.serverId === targetHostId);
  };

  return {
    hostId: targetHostId,
    rawBotId,
    isAlive,
    async createChat(signal) {
      if (!pinnedClient || !targetHostId || !isAlive()) throw new LinkError("offline", "Reconnect to that computer first.");
      const project = defaultThreadProject(botId);
      const chat = project
        ? await pinnedClient.callWithSignal<string>("startProjectChat", signal, [rawBotId], unscopeId(project))
        : await pinnedClient.callWithSignal<string>("createChat", signal, rawBotId);
      if (signal.aborted || !isAlive() || (unified && currentOf(kept)?.serverId !== primaryHostId)) {
        throw new LinkError("offline", "The computer changed. Try again.");
      }
      return unified ? idForHost(targetHostId, chat, primaryHostId) : chat;
    },
    call<K extends MemoryImportMethod>(
      method: K,
      ...rest: Calls[K] extends (botId: string, ...args: infer R) => unknown ? R : never
    ): Promise<ReturnType<Calls[K]>> {
      if (!pinnedClient || !isAlive()) {
        return Promise.reject(new LinkError("offline", "Computer changed or disconnected. Try again."));
      }
      return pinnedClient.call(method, rawBotId, ...rest);
    },
  };
}

/** Pin every tab request to the original client, even when the selected host changes. */
export function browserTabLink(computer: string): import("../../../desktop/src/shared/tabViewer").TabCall {
  const host = pool.get(computer)?.client ?? (useApp.getState().pairing?.serverId === computer ? client : null);
  return async (action, options) => {
    const state = useApp.getState();
    const entry = pool.get(computer);
    const selected = entry ?? (!state.unified && state.pairing?.serverId === computer ? state : null);
    const parts = selected?.parts;
    const recovery = parts?.host?.screen === "off" && parts.meta?.capabilities?.includes("screen-tab-recovery-v1") &&
      (action === "show" || (action === "back" && options.recovery === true));
    if (!host || host.state !== "online" || (action !== "stop" && (host !== (entry?.client ?? client) || !selected?.synced ||
      parts?.meta?.you?.kind === "member" || !parts?.meta?.capabilities?.includes("screen-tab-v1") || !parts.host || (parts.host.screen === "off" && !recovery)))) {
      throw new LinkError("offline", "Reconnect to this computer first.");
    }
    return host.call<ReturnType<Calls["link.screen.tab"]>>("link.screen.tab", action, recovery ? { ...options, recovery: true } : options);
  };
}

/** The frame request belongs to the viewer and the computer on which it opened. */
export async function readScreenFrame(computer: string, options: Parameters<Calls["link.screen.frame"]>[0], signal: AbortSignal) {
  const host = pool.get(computer)?.client ?? (useApp.getState().pairing?.serverId === computer ? client : null);
  if (!host) throw new LinkError("offline", "The computer changed.");
  return host.callWithSignal<ScreenFrame>("link.screen.frame", signal, options);
}

/** A decoder session and its cleanup belong to the computer that opened it. */
export function desktopVideoLink(computer: string, id: string, signal: AbortSignal) {
  const host = pool.get(computer)?.client ?? (useApp.getState().pairing?.serverId === computer ? client : null);
  if (!host) throw new LinkError("offline", "The computer changed.");
  const stillHere = () => (pool.size > 0 ? pool.get(computer)?.client === host : client === host);
  return {
    open: (options: Parameters<Calls["link.screen.video.open"]>[1]) =>
      host.callWithSignal<{ mimeType: string }>("link.screen.video.open", signal, id, options),
    read: (seq: number) => host.callWithSignal<string>("link.screen.video.read", signal, id, seq),
    close: () => {
      if (stillHere() && host.state === "online") void host.call("link.screen.video.close", id).catch(() => {});
    },
  };
}

/** A final button-up may follow an in-flight call. Bind it to this computer at viewer creation. */
export function screenInputSender(computer?: string) {
  const host = (computer ? pool.get(computer)?.client : undefined) ?? client;
  return (display: string, events: ScreenInput[]) =>
    host && (pool.size > 0 ? [...pool.values()].some((e) => e.client === host) : host === client) && host.state === "online"
      ? host.call("link.screen.input", display, events)
      : Promise.resolve();
}

/** Also update an older loaded page, outside the live chat subscription. */
export async function reactToMessage(chatId: string, index: number, time: number | null, emoji: string) {
  const host = client;
  const write = reactionWrite(chatId, index, time, Crypto.randomUUID);
  const reactions = await api.reactToMessage(chatId, index, time, emoji, write.id).catch(error => {
    write.finish();
    throw error;
  });
  if (!write.finish()) return;
  useApp.setState(state => {
    const view = state.chats[chatId];
    if (client !== host || !view) return {};
    const offset = index - view.from;
    const message = view.messages[offset];
    if (!message || (message.time ?? null) !== time) return {};
    const messages = view.messages.slice();
    messages[offset] = { ...message, reactions };
    return { chats: { ...state.chats, [chatId]: { ...view, messages } } };
  });
}

/** Dispatches or dismisses a workflow action card and updates loaded chat pages immediately. */
export async function chatCardAction(chatId: string, target: number | string, action: "dispatch" | "dismiss") {
  const host = client;
  const result = await api["chat.cardAction"](chatId, target, action);
  useApp.setState(state => {
    const view = state.chats[chatId];
    if (client !== host || !view) return {};
    const offset =
      typeof target === "number"
        ? target - view.from
        : view.messages.findIndex(m => m.actionCard?.id === target);
    if (offset < 0 || offset >= view.messages.length) return {};
    const messages = view.messages.slice();
    messages[offset] = { ...messages[offset], actionCard: result.card };
    return { chats: { ...state.chats, [chatId]: { ...view, messages } } };
  });
  return result;
}

// ChatScreen reads the working run until its card is promoted into the transcript.
// Both can be present when a receipt arrives. Never revive a retired or newer card.
function applyCardResult(chatId: string, surface: A2uiSurface) {
  const matches = (s: A2uiSurface) => s.surfaceId === surface.surfaceId && !s.deleted &&
    s.createdAt === surface.createdAt && (surface.updatedAt ?? 0) >= (s.updatedAt ?? 0);
  const replace = (items: A2uiSurface[]) => items.map(s => matches(s) ? surface : s);
  useApp.setState(state => {
    const run = state.running[chatId];
    const view = state.chats[chatId];
    const index = view?.messages.findLastIndex(message => message.a2uiSurfaces?.some(matches)) ?? -1;
    let running = state.running;
    let chats = state.chats;
    if (run?.a2uiSurfaces?.some(matches)) {
      running = { ...running, [chatId]: { ...run, a2uiSurfaces: replace(run.a2uiSurfaces) } };
    }
    if (view && index >= 0) {
      const messages = view.messages.slice();
      messages[index] = { ...messages[index], a2uiSurfaces: replace(messages[index].a2uiSurfaces!) };
      chats = { ...chats, [chatId]: { ...view, messages } };
    }
    return running === state.running && chats === state.chats ? state : { running, chats };
  });
}

/** A scoped chat may live on a different connection from the primary computer. */
export async function chatPlanAction(serverId: string, chatId: string, payload: A2uiActionPayload) {
  const target = () => {
    const state = useApp.getState();
    if (!state.synced || state.pendingBaselines?.includes(serverId)) return null;
    if (pool.size) {
      const entry = pool.get(serverId);
      if (entry?.link !== "online" || hostOfId(chatId, currentOf(kept)?.serverId ?? null) !== serverId) return null;
      return entry.client;
    }
    return state.pairing?.serverId === serverId && !parseScopedId(chatId) && state.link === "online" ? client : null;
  };
  const pinned = target();
  if (!pinned) throw new LinkError("offline", "Reconnect to that computer and reopen the plan.");
  const result = await api["chat.a2uiAction"](chatId, payload);
  if (target() !== pinned) throw new LinkError("offline", "The connected computer changed. Reopen the plan.");
  if (result.route !== "plan") throw new Error("The computer did not confirm the plan action.");
  if (payload.name !== "plan_read") applyCardResult(chatId, result.surface);
  return result;
}

/** Sends an A2UI v1.0 surface user action to the host and updates the visible card. */
export async function chatA2uiAction(chatId: string, payload: A2uiActionPayload,
  confirm?: (prompt: string) => Promise<boolean>) {
  if (/^plan_(?:read|save|accept|change)$/.test(payload.name)) throw new Error("Reopen the plan in its chat.");
  const host = client;
  const result = await api["chat.a2uiAction"](chatId, payload);
  if (result?.route === "recipeWorkflow") {
    if (client !== host || !result.request || !confirm) throw new Error("Reopen this workflow request.");
    const approved = await confirm(recipeWorkflowPrompt(result.request));
    if (client !== host || !useApp.getState().synced) throw new Error("Reconnect and tap the workflow button again.");
    const { started } = await api["chat.confirmRecipeWorkflow"](chatId, result.request.token, approved);
    return started ? result : null;
  }
  if (client !== host && result?.route === "payment") throw new Error("The connected computer changed. Reopen the Link review.");
  if (client === host && result?.surface) applyCardResult(chatId, result.surface);
  return result;
}

export function walletActions(chatId: string, payload: A2uiActionPayload) {
  const host = client;
  return async (context: Record<string, unknown>) => {
    if (!host || host !== client || !useApp.getState().synced) throw new Error("Reconnect and review this order again.");
    return chatA2uiAction(chatId, { ...payload, context });
  };
}

/** Sends a bidirectional A2UI v1.0 function call or rendererFunctionResponse over Link. */
export async function chatA2uiFunction(chatId: string, payload: A2uiFunctionRpcPayload) {
  return api["chat.a2uiFunction"](chatId, payload);
}

/** Zero-LLM patch of an A2UI surface dataModel over Link, updating the loaded chat surface in place. */
export async function chatA2uiPatchData(chatId: string, payload: A2uiPatchDataPayload) {
  const host = client;
  const result = await api["chat.a2uiPatchData"](chatId, payload);
  if (client === host && result?.surface) applyCardResult(chatId, result.surface);
  return result;
}

/** Runs a call and shows its failure as a toast. Resolves to undefined when it failed. */
export async function attempt<T>(work: Promise<T>, done?: string): Promise<T | undefined> {
  try {
    const result = await work;
    if (done) showToast(done, "success");
    return result;
  } catch (error) {
    showToast(error instanceof Error ? error.message : "That didn't work.", "error");
    return undefined;
  }
}

// Sheets can need chat details without displaying a reply. Only a focused message view asks for words.
const inBackground = () => AppState.currentState === "background";
let watchBatchDepth = 0;
let watchBatchDirty = false;
function batchWatch<T>(fn: () => T): T {
  watchBatchDepth++;
  try {
    return fn();
  } finally {
    watchBatchDepth--;
    if (watchBatchDepth === 0 && watchBatchDirty) {
      watchBatchDirty = false;
      publishWatch();
    }
  }
}
/** The chats to follow: the ones on screen, background prefetch targets, or a primed chat until its screen takes over. */
function followedChats() {
  const shown = watched.shown();
  if (bgWatch.length) return [...new Set([...shown, ...bgWatch])].slice(0, 4);
  return primed && !shown.includes(primed.chatId) ? [...shown, primed.chatId] : shown;
}
function followedReplies() {
  const shown = replies.shown();
  if (primed?.kind === "open" && primed.withReply && !shown.includes(primed.chatId)) return [...shown, primed.chatId];
  return shown;
}
function publishWatch() {
  if (watchBatchDepth > 0) {
    watchBatchDirty = true;
    return;
  }
  const shown = followedChats();
  const rawKept = watched.keptPage();
  const keptPage = rawKept && !shown.includes(rawKept) ? rawKept : undefined;
  const replyShown = followedReplies();
  if (pool.size > 0) {
    const primaryId = currentOf(kept)?.serverId ?? null;
    for (const [hostId, entry] of pool) {
      const forHost = (ids: string[]) => ids.filter((id) => hostOfId(id, primaryId) === hostId).map((id) => unscopeId(id));
      const hostKept = keptPage && hostOfId(keptPage, primaryId) === hostId ? unscopeId(keptPage) : undefined;
      entry.client.watch(forHost(shown), hostKept, forHost(replyShown));
    }
    return;
  }
  client?.watch(shown, keptPage, replyShown);
}
function publishReasoningWatch() {
  const ids = reasoningWatchers.shown();
  if (pool.size > 0) {
    const primaryId = currentOf(kept)?.serverId ?? null;
    for (const [hostId, entry] of pool) {
      entry.client.watchReasoning(ids.filter((id) => hostOfId(id, primaryId) === hostId).map((id) => unscopeId(id)));
    }
    return;
  }
  client?.watchReasoning(ids);
}
const watched = createFollowing({ send: publishWatch, away: inBackground });
const replies = createFollowing({ send: publishWatch, away: inBackground, lingerMs: 0 });
const reasoningWatchers = createFollowing({ send: publishReasoningWatch, away: inBackground, lingerMs: 0 });
const watchers = new Set<() => void>();
/** The chat on screen now (the last one opened), if any. A chat that is only kept a little longer is not on screen. */
export const chatOnScreen = () => watched.shown().at(-1);
/** Calls `listener` when the chat on screen changes. Returns a function that stops it. */
export function onChatOnScreen(listener: () => void) {
  watchers.add(listener);
  return () => void watchers.delete(listener);
}
/**
 * Follows a chat while the returned function is not called. It may be called before boot() or before
 * the link opens: the list is kept here and handed to each new client before it starts, so the first
 * sync already carries this chat's messages (a boot cache can prime the chat it shows this way).
 */
export function watchChat(id: string, showsReply = false) {
  noteRecentChat(id);
  // Opened another way than primeChat (a link, a notification, a screen coming back): read it back too.
  openFromDevice(id);
  let stop!: () => void;
  let stopReply: (() => void) | undefined;
  batchWatch(() => {
    stop = watched.watch(id);
    stopReply = showsReply ? replies.watch(id) : undefined;
    if (primed && primed.chatId === id) {
      clearTimeout(primeTimer);
      primeTimer = undefined;
      primed = null;
    }
    lastForegroundChat = null;
  });
  for (const tell of watchers) tell();
  return () => {
    const leavingWhileAway = AppState.currentState !== "active";
    const hadReply = replies.shown().includes(id);
    batchWatch(() => {
      stopReply?.();
      stop();
      if (leavingWhileAway && watched.shown().length === 0) {
        lastForegroundChat = { id, hadReply };
      } else if (!leavingWhileAway && lastForegroundChat?.id === id) {
        lastForegroundChat = null;
      }
    });
    if (!watched.shown().includes(id)) chatCache.left(id);
    for (const tell of watchers) tell();
  };
}
/** A visible chat or Activity sheet can follow reasoning even when replies arrive whole. */
export function watchReasoning(id: string) {
  return reasoningWatchers.watch(id);
}

/** Loads the page of messages before the ones a chat holds. */
export async function loadEarlier(chatId: string) {
  const view = useApp.getState().chats[chatId];
  if (!view || view.from === 0 || view.loadingEarlier) return;
  const setLoading = (loadingEarlier: boolean) =>
    useApp.setState((state) => (state.chats[chatId] ? { chats: { ...state.chats, [chatId]: { ...state.chats[chatId]!, loadingEarlier } } } : {}));
  setLoading(true);
  try {
    // Pages the person loaded before are kept on the device: read them from there, at once.
    const kept = await chatCache.readEarlier(chatId, view.from, 60);
    if (kept) {
      let joined = false;
      useApp.setState((state) => {
        const held = state.chats[chatId];
        if (!held || held.from !== view.from || held.activeFork !== view.activeFork || held.layout !== view.layout) return {};
        joined = true;
        const runs = { ...held.runs };
        for (const run of kept.runs) runs[run.id] ??= run;
        return { chats: { ...state.chats, [chatId]: { ...held, from: kept.from, messages: [...kept.messages, ...held.messages], runs, loadingEarlier: false } } };
      });
      if (joined) return;
    }
    const page = (await api["link.messages"](chatId, view.from, 60)) as ChatDetail | null;
    useApp.setState((state) => {
      const held = state.chats[chatId];
      if (!held || !page || page.activeFork !== held.activeFork || page.layout !== held.layout || page.from + page.messages.length !== held.from) return {};
      const runs = { ...held.runs };
      for (const run of page.runs) runs[run.id] = run;
      return { chats: { ...state.chats, [chatId]: { ...held, from: page.from, messages: [...page.messages, ...held.messages], runs, loadingEarlier: false } } };
    });
  } catch {
    // The chat still shows what it has.
  } finally {
    setLoading(false);
  }
}

export function wake() {
  if (!pool.size) return client?.wake("retry");
  for (const entry of pool.values()) if (entry.link === "offline") entry.client.wake("retry");
}

/** With several computers, whose answer counts. Without it the first one that answers does, whichever that is. */
export type SyncFrom = { host?: () => string | undefined; /** False once nobody waits any more. */ wanted?: () => boolean };
/** How often a wait for one computer ends the pause between two tries to reach it. */
const HURRY_MS = 2_000;

/**
 * For a wake in the background (a push): follows the computer until one sync has come back, so what
 * the app then reads is current, not what it held when it was suspended. Resolves false when there is
 * no link yet or no answer within `ms`.
 */
export function freshSync(ms: number, { host, wanted }: SyncFrom = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const target = host?.();
    // Asked again each time: a pool that is built anew has new clients.
    const one = () => (!target ? null : pool.size ? pool.get(target)?.client : useApp.getState().pairing?.serverId === target ? client : null);
    const clients = allClients();
    if (!clients.length || (host && !one())) return resolve(false);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      clearInterval(hurry);
      syncWaiters.delete(hit);
      resolve(ok);
    };
    const hit = (from: string) => { if (!target || from === target) done(true); };
    const timer = setTimeout(() => done(false), ms);
    const hurry = target ? setInterval(() => {
      if (one()?.state === "revoked" || wanted?.() === false) done(false);
      else one()?.hurry();
    }, HURRY_MS) : undefined;
    syncWaiters.add(hit);
    // Nobody is looking: the chat that was kept a little longer is let go, so this sync brings no chat's page.
    if (AppState.currentState !== "active") watched.release();
    for (const c of clients) c.wake();
  });
}

const BG_PREFETCH_MAX_CHATS = 3;
const BG_PREFETCH_COOLDOWN_MS = 15_000;
const BG_PREFETCH_MIN_BUDGET_MS = 3_000;
let lastBgPrefetchAt = 0;

/** A silent push gets one protected-storage attempt, summary sync, optional bounded chat-delta prefetch, and cache flush within its execution budget. */
export async function syncForPush(ms: number, { prefetchChats = true, ...from }: SyncFrom & { prefetchChats?: boolean } = {}) {
  const deadline = Date.now() + ms;
  const preparation = useApp.getState().booted ? retrySavedStorage() : boot();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([preparation, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
  const remaining = deadline - Date.now();
  const ok = remaining > 0 && (await freshSync(remaining, from));
  if (!ok) return false;
  if (!prefetchChats) return true;
  // Pull compact page deltas for up to 3 stale recent/unread chats while woken in background,
  // then persist the updated boot cache before the caller releases the background hold.
  if (AppState.currentState !== "active") {
    const now = Date.now();
    const state = useApp.getState();
    const homeId = startupChatId(state);
    const priorityIds = [
      ...(lastForegroundChat ? [lastForegroundChat.id] : []),
      ...recentChatIds,
      ...(homeId ? [homeId] : []),
    ];
    const stale =
      now - lastBgPrefetchAt >= BG_PREFETCH_COOLDOWN_MS && deadline - now >= BG_PREFETCH_MIN_BUDGET_MS
        ? staleBackgroundChats({
            summaries: state.parts.chats ?? [],
            heldChats: state.chats,
            marks: chatMarks,
            priorityIds,
            limit: BG_PREFETCH_MAX_CHATS,
          })
        : [];
    if (stale.length) {
      lastBgPrefetchAt = now;
      // A chat let go from memory comes back from the device first, so the computer sends only what changed.
      await Promise.race([
        Promise.all(stale.filter((id) => !state.chats[id] && chatCache.has(id)).map((id) => chatCache.restore(id))),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      bgWatch = stale;
      publishWatch();
      try {
        const left = deadline - Date.now();
        if (left > 0) await freshSync(left);
      } finally {
        bgWatch = [];
        publishWatch();
      }
    }
    if (useApp.getState().synced) {
      const writeBudget = Math.max(500, deadline - Date.now());
      let writeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.all([flushBootCache(), chatCache.flush({ force: true })]), new Promise<void>((resolve) => { writeTimer = setTimeout(resolve, writeBudget); })]);
      } finally {
        clearTimeout(writeTimer);
      }
    }
  }
  return true;
}

/** Back to rest after a wake in the background, unless the person opened the app meanwhile or a hold is active. */
export function restIfAway() {
  if (AppState.currentState !== "active") {
    if (background.held) return;
    for (const c of allClients()) c.rest();
    fetcher.rest({ force: true });
    background.sleepNowIfAway();
  }
}
export { mergeChat };
