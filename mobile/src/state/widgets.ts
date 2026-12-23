// Keeps the widgets' snapshot (src/state/widgetData.ts) up to date: while the app runs it is
// written a moment after anything a widget shows changes, and at once when the app goes to the
// background. The native side saves it in the App Group and asks iOS to draw the widgets again.
import { AppState } from "react-native";
import { Activities } from "../../modules/botkins-activity";
import { AndroidWidgets } from "../../modules/botkins-widgets";
import { count } from "./ledger";
import { lookOf } from "@/data/botLook";
import { watchFaces } from "@/data/downloadedFaces";
import { readPanels, readSpaceOnce, watchSpaceContents } from "@/features/spaces/data";
import { spaceTitle } from "@/features/spaces/logic";
import { createCoalescedPacer, WIDGET_MIN_INTERVAL_MS, WIDGET_QUIET_MS } from "./activityPace";
import { isSavedStorageLocked, isUnifiedActive, pooledEntries } from "./link";
import { loadProviderUsage, providerUsageNow, usageOld, watchProviderUsage } from "./providerUsage";
import { type QuietLive, useApp } from "./store";
import { missionSnapshot, offlineMission } from "./mission";
import { usePrefs } from "./prefs";
import { hostOfId, unscopeId, unscopeValueForHost } from "./unified";
import { dismissedRefs } from "../../../desktop/src/shared/dismissals";
import { inboxDay } from "../../../desktop/src/shared/inboxUpdates";
import { changedKinds, computerPart, nativeWidget, panelParts, type WidgetPrints, type WidgetSnapshot, widgetPrints, widgetWrite, withComputer } from "./widgetData";

/** Plans and limits older than this are asked for again when the app comes to the front and a usage widget is on show. */
const USAGE_OLD_MS = 10 * 60_000;

let saved: WidgetSnapshot | undefined;
/** What each widget kind read from `saved`, so a check needs one pass over the new snapshot. */
let prints: WidgetPrints | undefined;
/** The widget kinds the person has put somewhere, asked at start and on each foreground; null until known. */
let installed: string[] | null = null;
let missionRefresh: ReturnType<typeof setInterval> | undefined;
/** Kinds that changed while nothing showing them was installed: reloaded once one is. */
const missed = new Set<string>();

/** Asks iOS which widgets are on show. A build without the call leaves it unknown (every change reloads). */
async function readInstalled() {
  if (!Activities?.installedWidgets) return;
  try {
    const next = await Activities.installedWidgets();
    const added = next.filter((kind) => !installed?.includes(kind) && missed.has(kind));
    const custom = next.includes("BotkinsCustom");
    if (custom !== installed?.includes("BotkinsCustom")) {
      void import("./push").then(push => push.reportCustomWidget(custom));
    }
    installed = next;
    if (missionRefresh) clearInterval(missionRefresh);
    missionRefresh = next.includes("BotkinsMission") ? setInterval(() => {
      if (AppState.currentState === "active") soon();
    }, 600_000) : undefined;
    // A widget put on the Home Screen since the last write gets what it missed: one full write now.
    if (added.length) {
      for (const kind of added) missed.delete(kind);
      prints = undefined;
      pacer.flushNow();
    }
  } catch {
    // Unknown: writes go on as before.
  }
}

function toQuietLive(live: NonNullable<ReturnType<typeof pooledEntries>[number]["parts"]["live"]>): QuietLive {
  const streams: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(live.streams ?? {})) streams[k] = !!v;
  const thinking: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(live.thinking ?? {})) if (v) thinking[k] = true;
  return { ...live, streams, thinking };
}

function pairedOwners() {
  const state = useApp.getState();
  const kept = new Set(state.pairings.filter(item => !item.member).map(item => item.serverId));
  if (state.pairing && !state.pairing.member) kept.add(state.pairing.serverId);
  if (isUnifiedActive()) {
    for (const entry of pooledEntries()) if (entry.link === "revoked" || entry.parts.meta?.you?.kind === "member") kept.delete(entry.pairing.serverId);
  } else if (state.pairing && (state.link === "revoked" || state.parts.meta?.you?.kind === "member")) kept.delete(state.pairing.serverId);
  return kept;
}

let androidPrint: string | undefined;
let pending = Promise.resolve();
let completedWrites = 0;
function syncAndroid() {
  const state = useApp.getState();
  if (!AndroidWidgets || !state.booted || state.hostedDemo || isSavedStorageLocked()) return pending;
  const paired = pairedOwners();
  const entries = isUnifiedActive() ? pooledEntries() : state.pairing ? [{ ...state, pairing: state.pairing }] : [];
  const hosts = Object.fromEntries(entries.filter(e => paired.has(e.pairing.serverId) && e.synced).map(e => [e.pairing.serverId, {
    name: e.parts.meta?.name ?? e.pairing.name,
    widgets: e.parts.meta?.capabilities.includes("home-widgets-v1") ? e.parts.homeWidgets?.map(nativeWidget) ?? [] : [],
  }]));
  const json = JSON.stringify(hosts);
  const keep = [...paired];
  const print = JSON.stringify(keep) + json;
  const bridge = AndroidWidgets;
  const update = async () => {
    if (print === androidPrint) return;
    const needsUpdates = await bridge.setWidgets(json, keep);
    const { scheduleWidgetSync } = await import("./widgetRefresh");
    await scheduleWidgetSync(needsUpdates);
    androidPrint = print;
    completedWrites++;
  };
  pending = pending.then(update, update);
  return pending;
}

export async function pinHomeWidget(chatId: string, id: string) {
  const primary = useApp.getState().pairing?.serverId ?? null;
  const host = hostOfId(chatId, primary);
  if (!AndroidWidgets || !host || !pairedOwners().has(host)) return false;
  await syncAndroid();
  if (primary !== useApp.getState().pairing?.serverId || !pairedOwners().has(host)) return false;
  return AndroidWidgets.pinWidget(host, unscopeId(id));
}

function snapshotNow(): WidgetSnapshot | undefined {
  const state = useApp.getState();
  const pairing = state.pairing;
  if (state.hostedDemo || isSavedStorageLocked()) return undefined;
  const owners = pairedOwners();
  const revoked = new Set(isUnifiedActive() ? pooledEntries().filter(e => e.link === "revoked").map(e => e.pairing.serverId)
    : pairing && state.link === "revoked" ? [pairing.serverId] : []);
  const keepIds = [...new Set([...state.pairings, ...(pairing ? [pairing] : [])].map(item => item.serverId))].filter(id => !revoked.has(id));
  const now = Date.now();
  // What was put aside on this phone is not counted on its widgets either.
  const hidden = dismissedRefs(usePrefs.getState().inboxDismissed, inboxDay(now).start);
  let kept = saved;
  if (kept && state.booted) {
    const computers = { ...kept.computers };
    for (const [id, part] of Object.entries(computers)) {
      if (!keepIds.includes(id)) delete computers[id];
      else if (!owners.has(id) && part.widgets) computers[id] = { ...part, widgets: undefined };
    }
    const eligible = isUnifiedActive() ? pooledEntries().map(e => e.pairing.serverId) : pairing ? [pairing.serverId] : [];
    const history = offlineMission(kept.mission, new Set(eligible.filter(id => owners.has(id) && keepIds.includes(id))));
    kept = { ...kept, computers, mission: history };
  }
  if (!pairing || !state.synced) return kept;
  if (isUnifiedActive()) {
    let next = kept;
    const entries = pooledEntries().filter((e) => e.synced && keepIds.includes(e.pairing.serverId));
    const sources: Parameters<typeof missionSnapshot>[0] = [];
    for (const entry of entries) {
      const rawParts = entry.pairing.serverId === pairing.serverId ? entry.parts : unscopeValueForHost(entry.parts, entry.pairing.serverId);
      const bots = rawParts.bots ?? [];
      const live = rawParts.live ? toQuietLive(rawParts.live) : undefined;
      if (entry.link === "online") sources.push({ host: entry.pairing.serverId, member: !!entry.pairing.member, parts: { ...rawParts, live } });
      const spaces = rawParts.meta?.capabilities.includes("spaces-v1") ? (rawParts.spaces ?? []) : [];
      const part = computerPart({
        name: rawParts.meta?.name ?? entry.pairing.name ?? "Your computer",
        widgets: owners.has(entry.pairing.serverId) && rawParts.meta?.capabilities.includes("home-widgets-v1") ? entry.parts.homeWidgets : undefined,
        panels: panelParts(spaces, readPanels(), bots, lookOf, spaceTitle, next?.computers[entry.pairing.serverId]?.panels),
        bots,
        chats: rawParts.chats ?? [],
        runs: rawParts.runs ?? [],
        live,
        defaultProvider: rawParts.settings?.model?.provider,
        models: entry.pairing.serverId === pairing.serverId ? state.models : undefined,
        usage: entry.pairing.serverId === pairing.serverId ? providerUsageNow() : undefined,
        look: lookOf,
        now,
      });
      next = withComputer(next, entry.pairing.serverId, part, keepIds, now, pairing.serverId);
    }
    const mission = missionSnapshot(sources, state.unifiedHosts.filter(host => host.included !== false).length, now, hidden);
    return next ? { ...next, inUse: pairing.serverId, mission: sources.length ? mission : kept?.mission } : next;
  }
  const bots = state.parts.bots ?? [];
  // A panel's widget ("spaces-v1"): the panels of the person's spaces, as the phone last read them.
  const spaces = state.parts.meta?.capabilities.includes("spaces-v1") ? (state.parts.spaces ?? []) : [];
  const part = computerPart({
    name: state.parts.meta?.name ?? pairing.name ?? "Your computer",
    widgets: owners.has(pairing.serverId) && state.parts.meta?.capabilities.includes("home-widgets-v1") ? state.parts.homeWidgets : undefined,
    panels: panelParts(spaces, readPanels(), bots, lookOf, spaceTitle, saved?.computers[pairing.serverId]?.panels),
    bots,
    chats: state.parts.chats ?? [],
    runs: state.parts.runs ?? [],
    live: state.parts.live,
    defaultProvider: state.parts.settings?.model?.provider,
    models: state.models,
    usage: providerUsageNow(),
    look: lookOf,
    now,
  });
  if (state.link === "revoked") return kept;
  const next = withComputer(kept, pairing.serverId, part, keepIds, now);
  next.mission = kept?.mission;
  if (state.link === "online") next.mission = missionSnapshot([{ host: pairing.serverId, member: !!pairing.member, parts: state.parts }], 1, now, hidden);
  return next;
}

function write() {
  if (AndroidWidgets) {
    void syncAndroid().catch(() => console.warn("Could not update Android widgets."));
    return;
  }
  const next = snapshotNow();
  if (!next || !Activities?.setWidgetData) return;
  const nextPrints = widgetPrints(next);
  const changed = changedKinds(prints, nextPrints);
  // The picker needs the saved list before a first Custom widget is installed.
  const pickerChanged = changed.includes("BotkinsCustom") && !!(prints?.BotkinsCustom || nextPrints.BotkinsCustom);
  const plan = widgetWrite(changed, Activities.setWidgetDataFor ? installed : null, !pickerChanged && AppState.currentState === "active");
  // Kinds nobody has on show are noted, and reloaded when the person adds one.
  if (installed) for (const kind of changed) if (!installed.includes(kind)) missed.add(kind);
  if (!plan.write) return;
  saved = next;
  prints = nextPrints;
  const json = JSON.stringify(next);
  let operation: Promise<void>;
  if (Activities.setWidgetDataFor) {
    if (plan.reload.length) count("widgetReloads", plan.reload.length);
    operation = Activities.setWidgetDataFor(json, plan.reload);
  } else {
    count("widgetReloads");
    operation = Activities.setWidgetData(json);
  }
  pending = operation.then(() => { completedWrites++; }, () => {
    if (prints === nextPrints) prints = undefined;
    console.warn("Could not update the iOS widget snapshot.");
  });
}
const pacer = createCoalescedPacer({ quietMs: WIDGET_QUIET_MS, minIntervalMs: WIDGET_MIN_INTERVAL_MS, run: write });
const soon = () => {
  // In the background (a push woke the app to sync) no foreground comes to flush it: write now.
  // The snapshot diff skips a write when nothing the widgets show has changed.
  if (AppState.currentState !== "active") return pacer.flushNow();
  pacer.schedule();
};

/** Asks the computer for plans and limits when a usage widget is on show and its numbers are old. */
async function freshUsage() {
  const meta = useApp.getState().parts.meta;
  if (!meta?.capabilities.includes("provider-usage-v1") || !Activities?.installedWidgets) return;
  const { items, loading } = providerUsageNow();
  if (loading || (items && !usageOld(items, USAGE_OLD_MS))) return;
  try {
    if (!(await Activities.installedWidgets()).includes("BotkinsUsage")) return;
    await loadProviderUsage();
    // The computer reads behind an old answer: ask once more for the new numbers.
    if (!usageOld(providerUsageNow().items, USAGE_OLD_MS)) return;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await loadProviderUsage();
  } catch {
    // The widget keeps the numbers it has, and says how old they are.
  }
}

/** Reads the pinned spaces the phone has not read yet, when a panel's widget is on show: its panels are then up to date without the person opening each space. */
async function freshPanels() {
  const state = useApp.getState();
  if (!state.parts.meta?.capabilities.includes("spaces-v1") || !Activities?.installedWidgets) return;
  try {
    if (!(await Activities.installedWidgets()).includes("BotkinsPanel")) return;
    for (const space of (useApp.getState().parts.spaces ?? []).filter((one) => one.pinned).slice(0, 8)) readSpaceOnce(space.id);
  } catch {
    // The widget keeps the panels it has.
  }
}

function syncFaces() {
  void Activities?.syncWidgetFaces?.().catch(() => {});
}

let starting: Promise<void> | undefined;
/** Cold pushes must wait for the same saved computers as app startup. */
export function startWidgets() {
  return starting ??= initializeWidgets();
}

async function initializeWidgets() {
  if (!Activities?.setWidgetData && !AndroidWidgets) return;
  try {
    const kept = await Activities?.getWidgetData?.();
    if (kept) {
      saved = JSON.parse(kept) as WidgetSnapshot;
      prints = widgetPrints(saved);
    }
  } catch {
    // Unreadable: the next write starts it afresh.
  }
  // An install can finish while iOS is answering installedWidgets(). Subscribe first.
  watchFaces(syncFaces);
  syncFaces();
  await readInstalled();
  useApp.subscribe((state, before) => {
    if (state.pairings !== before.pairings || state.link !== before.link || state.booted !== before.booted || state.pairing !== before.pairing ||
        state.synced !== before.synced || state.parts.homeWidgets !== before.parts.homeWidgets || state.unifiedHosts !== before.unifiedHosts ||
        (state.unified && state.parts !== before.parts)) soon();
    if (AndroidWidgets) return;
    if (state.parts.bots !== before.parts.bots || state.parts.chats !== before.parts.chats || state.parts.runs !== before.parts.runs || state.parts.live !== before.parts.live || state.models !== before.models || state.pairing !== before.pairing || state.synced !== before.synced) soon();
    if (state.parts.spaces !== before.parts.spaces || state.parts.tasks !== before.parts.tasks || state.parts.workflowRuns !== before.parts.workflowRuns || state.parts.team !== before.parts.team || state.parts.meta !== before.parts.meta) soon();
    if (state.synced && !before.synced) {
      void freshUsage();
      void freshPanels();
    }
  });
  usePrefs.subscribe((prefs, before) => { if (prefs.inboxDismissed !== before.inboxDismissed) soon(); });
  watchProviderUsage(soon);
  watchSpaceContents(soon);
  AppState.addEventListener("change", (next) => {
    if (next === "active") {
      soon();
      void readInstalled();
      void freshUsage();
      void freshPanels();
    } else pacer.flushNow();
  });
  soon();
}

// The store can flush during Link sync, before the wake handler runs its own flush.
export function widgetWriteCount() {
  return completedWrites;
}

export async function flushWidgets(since = completedWrites) {
  await startWidgets();
  pacer.flushNow();
  await pending;
  return completedWrites !== since;
}
