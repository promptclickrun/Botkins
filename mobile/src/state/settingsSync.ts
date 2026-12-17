// Cross-device settings sync on mobile:
// 1. Downloadable avatar faces referenced by bots (auto-install missing face-<sha256> IDs)
// 2. Appearance (mode, lightTheme, darkTheme, backdrop, thinkingStyle, font, textSize + textSizePicked, agentMessages, agentBubbleColor).
//    Animations stays per device: the phone's switch never moves the computer's, nor the reverse.
// 3. Menu layout / All-page arrangement (`bar`, `allOrder` <-> host `settings.sidebar`)
// 4. Chat display (`work`, `updates`, `completionPosition`, `botTap`, `markdown`, `highlight`, `wrapCode`, `timestamps`).
//    Work in chat goes to a computer with "work-in-chat-v1" as `work`, and to an older one as the old
//    pair (`steps`, `thinking`); either comes back as `work` (syncedWork in desktop/src/shared/workStory.ts).
// 5. Agent carousel order (single-host and unified cross-host canonical `<serverId>::<rawBotId>` refs)
// 6. Threads chip order (`prefs.chatChipOrder` <-> host `settings.chatChipOrder`; the leftmost chip is the default view)
//
// Outgoing changes push to the connected host (or all online hosts in unified mode for synced settings).
// Incoming host `parts.settings` updates reconcile into local `usePrefs` / `useChatPrefs` without echoing back.
import type { Appearance, Preferences } from "@/link/types";
import { getFaces } from "@/data/downloadedFaces";
import { ensureFaces, installAvatar } from "@/state/faceFiles";
import { AVATAR_CAP, loadAvatarBatch, type AvatarLayers } from "../../../desktop/src/shared/generatedAvatar";
import { api, callHost, pooledEntries } from "@/state/link";
import { onPrefsPatch, type Prefs, setPrefs, usePrefs } from "@/state/prefs";
import { cleanSavedFilters } from "@/features/work/factory";
import { onChatPrefsPatch, type ChatPrefs, setChatPrefs, useChatPrefs } from "@/state/chatPrefs";
import { showToast, useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import {
  canonicalBotRef,
  CHAT_DISPLAY_SWITCHES_CAP,
  cleanCarouselOrder,
  cleanChatChipOrder,
  cleanChatDisplay,
  hostAppearanceToMobilePrefs,
  missingDownloadedFaceIds,
  mobileMenuToSidebar,
  mobilePrefsToHostAppearance,
  mobileTextSizeToDesktop,
  sidebarToMobileMenu,
  SYNC_SETTINGS_CAP,
  WORK_IN_CHAT_CAP,
} from "../../link-host/settings-sync.mjs";
import { pairOfWork, syncedSwitches, syncedWork } from "../../../desktop/src/shared/workStory";
import { barFromSidebar } from "@/state/tabs";
import { placeOrder } from "@/features/all/places";

let applyingRemote = false;

/** Returns true when currently applying a host-pushed settings update (prevents push-back loops). */
export function isApplyingRemoteSync(): boolean {
  return applyingRemote;
}

function canSyncToHost(): boolean {
  const state = useApp.getState();
  if (state.hostedDemo || !state.synced || state.link !== "online") return false;
  return true;
}

function canWriteOwnerSettings(): boolean {
  const meta = useApp.getState().parts.meta;
  return meta?.you?.kind !== "member";
}

function hostHasCapability(name: string): boolean {
  const caps = useApp.getState().parts.meta?.capabilities;
  return Array.isArray(caps) && caps.includes(name);
}

function hostSupportsSync(): boolean {
  const caps = useApp.getState().parts.meta?.capabilities;
  return Array.isArray(caps) && caps.includes(SYNC_SETTINGS_CAP);
}

/** Sends a synced preferences patch to the active host, or to all online hosts when unified. */
export function pushSyncedPreferences(patch: Parameters<typeof api.setPreferences>[0]) {
  if (applyingRemote || !canSyncToHost()) return;
  const state = useApp.getState();
  if (state.unified) {
    const entries = pooledEntries().filter((e) => e.link === "online");
    for (const entry of entries) {
      void callHost(entry.pairing.serverId, "setPreferences", patch).catch(() => showToast(`Couldn't sync this setting to ${entry.pairing.name}.`, "error"));
    }
    return;
  }
  void api.setPreferences(patch).catch(() => showToast("Couldn't sync this setting to your computer.", "error"));
}

/** Pushes a mobile `Prefs` change to the host when it touches synced appearance or menu keys. */
export function pushMobilePrefsPatch(patch: Partial<Prefs>, before: Prefs) {
  if (applyingRemote || !canSyncToHost()) return;
  const out: Parameters<typeof api.setPreferences>[0] = {};
  const appearance = mobilePrefsToHostAppearance(patch as Record<string, unknown>, before) as Partial<Appearance> | null;
  if (appearance && canWriteOwnerSettings()) {
    out.appearance = appearance;
  }
  if ((patch.bar !== undefined || patch.allOrder !== undefined) && canWriteOwnerSettings()) {
    const currentSidebar = useApp.getState().parts.settings?.sidebar;
    const after = { bar: patch.bar ?? before.bar, allOrder: patch.allOrder ?? before.allOrder };
    out.sidebar = mobileMenuToSidebar(after, currentSidebar);
  }
  if (Object.keys(out).length > 0) {
    pushSyncedPreferences(out);
  }
  // Sent alone: a computer from before the field refuses it, and the rest of a patch still lands.
  if (patch.chatChipOrder !== undefined && hostSupportsSync()) {
    pushSyncedPreferences({ chatChipOrder: cleanChatChipOrder(patch.chatChipOrder) });
  }
  // Saved task filters ("task-factory-v1"), sent alone for the same reason.
  if (patch.taskFilters !== undefined && hostSupportsSync() && hostHasCapability("task-factory-v1")) {
    pushSyncedPreferences({ taskFilters: cleanSavedFilters(patch.taskFilters) });
  }
}

/** Pushes a mobile `ChatPrefs` change to the host (`settings.chatDisplay` + legacy flags). */
export function pushMobileChatPrefsPatch(patch: Partial<ChatPrefs>, before = useChatPrefs.getState()) {
  if (applyingRemote || !canSyncToHost() || !hostSupportsSync()) return;
  const display: NonNullable<Preferences["chatDisplay"]> = {};
  const hasSwitches = hostHasCapability(CHAT_DISPLAY_SWITCHES_CAP);
  const hasWork = hostHasCapability(WORK_IN_CHAT_CAP);
  // A computer from before Work in chat refuses the field: it gets the old pair, which it shows its own way.
  if (patch.work !== undefined) {
    if (hasWork) {
      display.work = patch.work;
      if (hasSwitches) {
        display.showThinking = patch.showThinking ?? before.showThinking;
        display.tools = patch.tools ?? before.tools;
      }
    } else {
      Object.assign(display, pairOfWork(patch.work));
    }
  }
  if (patch.updates !== undefined) display.updates = patch.updates;
  if (patch.showThinking !== undefined) {
    if (hasSwitches) {
      display.showThinking = patch.showThinking;
    } else if (!hasWork) {
      const work = patch.work ?? before.work;
      display.thinking = patch.showThinking ? (work === "full" ? "open" : "folded") : "hidden";
    }
  }
  if (patch.tools !== undefined && hasSwitches) display.tools = patch.tools;
  if (patch.completionPosition !== undefined) display.completionPosition = patch.completionPosition;
  if (patch.botTap !== undefined) display.botTap = patch.botTap;
  if (patch.busyDelivery !== undefined) display.busyDelivery = patch.busyDelivery;
  if (patch.markdown !== undefined) display.markdown = patch.markdown;
  if (patch.highlight !== undefined) display.highlight = patch.highlight;
  if (patch.wrapCode !== undefined) display.wrapCode = patch.wrapCode;
  if (patch.timestamps !== undefined) display.timestamps = patch.timestamps;
  if (patch.realtimeReactions !== undefined) display.realtimeReactions = patch.realtimeReactions;
  if (patch.usageLine !== undefined) display.usageLine = patch.usageLine;
  if (patch.usageLineShows !== undefined) display.usageLineShows = patch.usageLineShows;
  const out: Parameters<typeof api.setPreferences>[0] = {};
  if (Object.keys(display).length) out.chatDisplay = display;
  if (canWriteOwnerSettings() && patch.updates !== undefined) out.showUpdates = patch.updates;
  if (canWriteOwnerSettings() && patch.showThinking !== undefined) out.showThinking = patch.showThinking;
  if (!Object.keys(out).length) return;
  pushSyncedPreferences(out);
}

/** Pushes the canonical carousel order to the host (`settings.carouselOrder`). */
export function pushCarouselOrder(canonicalIds: string[]) {
  if (applyingRemote || !canSyncToHost() || !hostSupportsSync()) return;
  const clean = cleanCarouselOrder(canonicalIds);
  pushSyncedPreferences({ carouselOrder: clean });
}

/** Builds the canonical `<serverId>::<rawBotId>` ref for a bot on mobile. */
export function mobileBotCanonicalRef(bot: { id: string; hostId?: string }, fallbackServerId?: string | null): string {
  const hostId = bot.hostId ?? fallbackServerId;
  const rawId = unscopeId(bot.id);
  return canonicalBotRef(hostId, rawId);
}

/** Returns all lookup keys that match a mobile bot against a synced carousel order. */
export function mobileBotCarouselRefs(bot: { id: string; hostId?: string }, fallbackServerId?: string | null): string[] {
  const rawId = unscopeId(bot.id);
  const canonical = mobileBotCanonicalRef(bot, fallbackServerId);
  return canonical && canonical !== rawId ? [canonical, rawId, bot.id] : [rawId, bot.id];
}

// Track the last seen JSON snapshots from the host so we only reconcile when host values actually change.
let lastAppearanceJson = "";
let lastSidebarJson = "";
let lastChatDisplayJson = "";
let lastChipOrderJson = "";
let lastTaskFiltersJson = "";
type FaceRequest = { id: string; computer?: string; privateLookup: boolean };
const faceRequests = new Map<string, FaceRequest>();

export function resetSettingsSyncCursors() {
  lastAppearanceJson = "";
  lastSidebarJson = "";
  lastChatDisplayJson = "";
  lastChipOrderJson = "";
  lastTaskFiltersJson = "";
  faceRequests.clear();
}

function syncBotFaces(state: ReturnType<typeof useApp.getState>) {
  const bots = state.parts.bots;
  if (state.hostedDemo || !state.synced || !bots?.length) {
    faceRequests.clear();
    return;
  }
  const missing = new Set(missingDownloadedFaceIds(bots, getFaces()));
  for (const id of faceRequests.keys()) if (!missing.has(id)) faceRequests.delete(id);
  if (!missing.size) return;
  const hosts = new Map((state.unified ? pooledEntries() : []).map(entry => [entry.pairing.serverId, entry]));
  const pending: FaceRequest[] = [];
  for (const bot of bots) {
    const id = bot.look?.head;
    if (!id || !missing.has(id)) continue;
    const computer = bot.hostId ?? state.pairing?.serverId;
    const host = state.unified ? hosts.get(computer ?? "") : state;
    const meta = host?.parts.meta;
    if (!host?.synced || host.link !== "online" || !meta?.capabilities || (computer && state.pendingBaselines?.includes(computer))) continue;
    missing.delete(id);
    const privateLookup = meta.you?.kind === "owner" && meta.capabilities.includes(AVATAR_CAP);
    const previous = faceRequests.get(id);
    if (previous && previous.computer === computer && previous.privateLookup === privateLookup) continue;
    const request = { id, computer, privateLookup };
    faceRequests.set(id, request);
    pending.push(request);
  }
  // An offline host may still have cached bots. Retry on its next live baseline, not every store update.
  for (const id of missing) faceRequests.delete(id);
  if (!pending.length) return;
  const current = (request: FaceRequest) => faceRequests.get(request.id) === request;
  const downloads: FaceRequest[] = [];
  void loadAvatarBatch(pending, current, async request => {
    const { id, computer, privateLookup } = request;
    if (computer && privateLookup) {
      const face = await callHost<AvatarLayers | null>(computer, "avatars.read", { id, format: "layers" });
      if (!current(request)) return;
      if (face) return installAvatar(id, face);
    }
    downloads.push(request);
  }).then(() => {
    const ids = downloads.filter(current).map(request => request.id);
    if (ids.length) return ensureFaces(ids);
  }).catch(error => console.warn("Could not download avatar faces", error));
}

/** Applies incoming host `settings` and `bots` changes onto mobile state and triggers missing face downloads. */
export function applyHostSettingsSync(state: ReturnType<typeof useApp.getState>) {
  syncBotFaces(state);
  if (state.hostedDemo) return;

  if (!state.synced) return;
  const settings = state.parts.settings;
  if (!settings) return;
  const isOwner = state.parts.meta?.you?.kind !== "member";

  // 2. Sync Appearance (owner)
  if (isOwner && settings.appearance) {
    const json = JSON.stringify(settings.appearance);
    if (json !== lastAppearanceJson) {
      lastAppearanceJson = json;
      const patch = hostAppearanceToMobilePrefs(settings.appearance as Record<string, unknown>);
      if (patch) {
        const cur = usePrefs.getState();
        const diff: Partial<Prefs> = {};
        // The computer has four text sizes and the phone eight. A phone size in the same step as the
        // computer's is kept, so a picked 16 isn't turned into 17 by an unrelated change.
        if (patch.textSize !== undefined && mobileTextSizeToDesktop(cur.textSize) === settings.appearance.textSize) {
          delete patch.textSize;
          delete patch.textSizePicked;
        }
        for (const [k, v] of Object.entries(patch)) {
          if ((cur as Record<string, unknown>)[k] !== v) {
            (diff as Record<string, unknown>)[k] = v;
          }
        }
        if (Object.keys(diff).length) {
          applyingRemote = true;
          try {
            setPrefs(diff);
          } finally {
            applyingRemote = false;
          }
        }
      }
    }
  }

  // 3. Sync Menu Layout / Sidebar (owner)
  if (isOwner && settings.sidebar && Array.isArray(settings.sidebar.order) && Array.isArray(settings.sidebar.hidden)) {
    const json = JSON.stringify({ order: settings.sidebar.order, hidden: settings.sidebar.hidden });
    if (json !== lastSidebarJson) {
      lastSidebarJson = json;
      const cur = usePrefs.getState();
      const mapped = sidebarToMobileMenu(settings.sidebar, { allOrder: cur.allOrder });
      if (mapped) {
        const nextBar = barFromSidebar(cur.bar, mapped.bar);
        const nextOrder = placeOrder(mapped.allOrder);
        const diff: Partial<Prefs> = {};
        if (nextBar.join() !== cur.bar.join()) diff.bar = nextBar;
        if (nextOrder.join() !== placeOrder(cur.allOrder).join()) diff.allOrder = nextOrder;
        if (Object.keys(diff).length) {
          applyingRemote = true;
          try {
            setPrefs(diff);
          } finally {
            applyingRemote = false;
          }
        }
      }
    }
  }

  // 3b. Threads chip order (owner and member: each keeps their own). The computer's wins; a computer
  // that has none yet takes this phone's, so an order set before the sync isn't lost.
  if (Array.isArray(settings.chatChipOrder)) {
    const host = cleanChatChipOrder(settings.chatChipOrder);
    const json = JSON.stringify(host);
    if (json !== lastChipOrderJson) {
      lastChipOrderJson = json;
      const mine = usePrefs.getState().chatChipOrder;
      if (!host.length && mine.length) pushSyncedPreferences({ chatChipOrder: mine });
      else if (host.join("\n") !== mine.join("\n")) {
        applyingRemote = true;
        try {
          setPrefs({ chatChipOrder: host });
        } finally {
          applyingRemote = false;
        }
      }
    }
  }

  // 3c. Saved task filters (owner and member: each keeps their own), the same way as the chip order.
  if (Array.isArray(settings.taskFilters)) {
    const host = cleanSavedFilters(settings.taskFilters);
    const json = JSON.stringify(host);
    if (json !== lastTaskFiltersJson) {
      const firstSync = lastTaskFiltersJson === "";
      lastTaskFiltersJson = json;
      const mine = usePrefs.getState().taskFilters;
      if (firstSync && !host.length && mine.length) pushSyncedPreferences({ taskFilters: mine });
      else if (json !== JSON.stringify(mine)) {
        applyingRemote = true;
        try {
          setPrefs({ taskFilters: host });
        } finally {
          applyingRemote = false;
        }
      }
    }
  }

  // 4. Sync Chat Display (owner and member)
  if (settings.chatDisplay) {
    const clean = cleanChatDisplay(settings.chatDisplay);
    const json = JSON.stringify(clean);
    if (clean && json !== lastChatDisplayJson) {
      lastChatDisplayJson = json;
      const cur = useChatPrefs.getState();
      const diff: Partial<ChatPrefs> = {};
      // Its own `work`, or an older device's pair (this phone's own choice echoed back is kept).
      const work = syncedWork(clean, cur.work);
      if (work) diff.work = work;
      const switches = syncedSwitches(clean, {
        work: cur.work,
        showThinking: cur.showThinking,
        tools: cur.tools,
        updates: cur.updates,
      });
      if (switches.updates !== undefined) diff.updates = switches.updates;
      if (switches.showThinking !== undefined) diff.showThinking = switches.showThinking;
      if (switches.tools !== undefined) diff.tools = switches.tools;
      if (clean.completionPosition !== undefined && cur.completionPosition !== clean.completionPosition) diff.completionPosition = clean.completionPosition;
      if (clean.botTap !== undefined && cur.botTap !== clean.botTap) diff.botTap = clean.botTap;
      if (clean.busyDelivery !== undefined && cur.busyDelivery !== clean.busyDelivery) diff.busyDelivery = clean.busyDelivery;
      if (typeof clean.markdown === "boolean" && cur.markdown !== clean.markdown) diff.markdown = clean.markdown;
      if (typeof clean.highlight === "boolean" && cur.highlight !== clean.highlight) diff.highlight = clean.highlight;
      if (typeof clean.wrapCode === "boolean" && cur.wrapCode !== clean.wrapCode) diff.wrapCode = clean.wrapCode;
      if (typeof clean.timestamps === "boolean" && cur.timestamps !== clean.timestamps) diff.timestamps = clean.timestamps;
      if (typeof clean.realtimeReactions === "boolean" && cur.realtimeReactions !== clean.realtimeReactions) diff.realtimeReactions = clean.realtimeReactions;
      if (typeof clean.usageLine === "boolean" && cur.usageLine !== clean.usageLine) diff.usageLine = clean.usageLine;
      if (clean.usageLineShows !== undefined && cur.usageLineShows !== clean.usageLineShows) diff.usageLineShows = clean.usageLineShows;
      if (Object.keys(diff).length) {
        applyingRemote = true;
        try {
          setChatPrefs(diff);
        } finally {
          applyingRemote = false;
        }
      }
    }
  }
}

let started = false;
/** Starts bidirectional settings & downloadable face sync with the connected host(s). Safe to call multiple times. */
export function startSettingsSync() {
  if (started) return;
  started = true;
  onPrefsPatch(pushMobilePrefsPatch);
  onChatPrefsPatch(pushMobileChatPrefsPatch);
  applyHostSettingsSync(useApp.getState());
  useApp.subscribe((state, prev) => {
    if (state.pairing?.serverId !== prev.pairing?.serverId) {
      resetSettingsSyncCursors();
    }
    if (state.synced !== prev.synced || state.parts.settings !== prev.parts.settings || state.parts.bots !== prev.parts.bots) {
      applyHostSettingsSync(state);
    } else if (state.link !== prev.link || state.unifiedHosts !== prev.unifiedHosts || state.pendingBaselines !== prev.pendingBaselines ||
      state.parts.meta !== prev.parts.meta || state.pairing !== prev.pairing) {
      syncBotFaces(state);
    }
  });
}
