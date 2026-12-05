// Keeps the widgets' snapshot (src/state/widgetData.ts) up to date: while the app runs it is
// written a moment after anything a widget shows changes, and at once when the app goes to the
// background. The native side saves it in the App Group and asks iOS to draw the widgets again.
import { AppState } from "react-native";
import { Activities } from "../../modules/botkins-activity";
import { count } from "./ledger";
import { lookOf } from "@/data/botLook";
import { watchFaces } from "@/data/downloadedFaces";
import { readPanels, readSpaceOnce, watchSpaceContents } from "@/features/spaces/data";
import { spaceTitle } from "@/features/spaces/logic";
import { createCoalescedPacer, WIDGET_MIN_INTERVAL_MS, WIDGET_QUIET_MS } from "./activityPace";
import { isUnifiedActive, pooledEntries } from "./link";
import { loadProviderUsage, providerUsageNow, watchProviderUsage } from "./providerUsage";
import { type QuietLive, useApp } from "./store";
import { unscopeValueForHost } from "./unified";
import { computerPart, panelParts, sameSnapshot, type WidgetSnapshot, withComputer } from "./widgetData";

/** Plans and limits older than this are asked for again when the app comes to the front and a usage widget is on show. */
const USAGE_OLD_MS = 10 * 60_000;

let saved: WidgetSnapshot | undefined;

function toQuietLive(live: NonNullable<ReturnType<typeof pooledEntries>[number]["parts"]["live"]>): QuietLive {
  const streams: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(live.streams ?? {})) if (v) streams[k] = true;
  const thinking: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(live.thinking ?? {})) if (v) thinking[k] = true;
  return { ...live, streams, thinking };
}

function snapshotNow(): WidgetSnapshot | undefined {
  const state = useApp.getState();
  const pairing = state.pairing;
  if (!pairing || !state.synced) return undefined;
  const keepIds = state.pairings.map((item) => item.serverId);
  const now = Date.now();
  if (isUnifiedActive()) {
    let next = saved;
    const entries = pooledEntries().filter((e) => e.synced);
    for (const entry of entries) {
      const rawParts = entry.pairing.serverId === pairing.serverId ? entry.parts : unscopeValueForHost(entry.parts, entry.pairing.serverId);
      const bots = rawParts.bots ?? [];
      const spaces = rawParts.meta?.capabilities.includes("spaces-v1") ? (rawParts.spaces ?? []) : [];
      const part = computerPart({
        name: rawParts.meta?.name ?? entry.pairing.name ?? "Your computer",
        panels: panelParts(spaces, readPanels(), bots, lookOf, spaceTitle, next?.computers[entry.pairing.serverId]?.panels),
        bots,
        chats: rawParts.chats ?? [],
        runs: rawParts.runs ?? [],
        live: rawParts.live ? toQuietLive(rawParts.live) : undefined,
        defaultProvider: rawParts.settings?.model?.provider,
        models: entry.pairing.serverId === pairing.serverId ? state.models : undefined,
        usage: entry.pairing.serverId === pairing.serverId ? providerUsageNow() : undefined,
        look: lookOf,
        now,
      });
      next = withComputer(next, entry.pairing.serverId, part, keepIds, now);
    }
    return next;
  }
  const bots = state.parts.bots ?? [];
  // A panel's widget ("spaces-v1"): the panels of the person's spaces, as the phone last read them.
  const spaces = state.parts.meta?.capabilities.includes("spaces-v1") ? (state.parts.spaces ?? []) : [];
  const part = computerPart({
    name: state.parts.meta?.name ?? pairing.name ?? "Your computer",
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
  return withComputer(saved, pairing.serverId, part, keepIds, now);
}

function write() {
  const next = snapshotNow();
  if (!next || !Activities?.setWidgetData || sameSnapshot(saved, next)) return;
  saved = next;
  // Each write asks iOS to reload every widget timeline.
  count("widgetReloads");
  void Activities.setWidgetData(JSON.stringify(next)).catch(() => {});
}
const pacer = createCoalescedPacer({ quietMs: WIDGET_QUIET_MS, minIntervalMs: WIDGET_MIN_INTERVAL_MS, run: write });
const soon = () => {
  // In the background (a push woke the app to sync) no foreground comes to flush it: write now.
  // The snapshot diff skips a write when nothing the widgets show has changed.
  if (AppState.currentState !== "active") return pacer.flushNow();
  pacer.schedule();
};

/** Asks the computer for plans and limits when a usage widget is on show and the last answer is old. */
async function freshUsage() {
  const meta = useApp.getState().parts.meta;
  if (!meta?.capabilities.includes("provider-usage-v1") || !Activities?.installedWidgets) return;
  const { fetchedAt, loading } = providerUsageNow();
  if (loading || (fetchedAt && Date.now() - fetchedAt < USAGE_OLD_MS)) return;
  try {
    if ((await Activities.installedWidgets()).includes("BotkinsUsage")) await loadProviderUsage();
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

let started = false;
/** Called once when the app starts. */
export async function startWidgets() {
  if (started || !Activities?.setWidgetData) return;
  started = true;
  try {
    const kept = await Activities.getWidgetData?.();
    if (kept) saved = JSON.parse(kept) as WidgetSnapshot;
  } catch {
    // Unreadable: the next write starts it afresh.
  }
  syncFaces();
  useApp.subscribe((state, before) => {
    if (state.parts.bots !== before.parts.bots || state.parts.chats !== before.parts.chats || state.parts.runs !== before.parts.runs || state.parts.live !== before.parts.live || state.models !== before.models || state.pairing !== before.pairing || state.synced !== before.synced) soon();
    if (state.parts.spaces !== before.parts.spaces) soon();
    if (state.synced && !before.synced) {
      void freshUsage();
      void freshPanels();
    }
  });
  watchFaces(syncFaces);
  watchProviderUsage(soon);
  watchSpaceContents(soon);
  AppState.addEventListener("change", (next) => {
    if (next === "active") {
      void freshUsage();
      void freshPanels();
    } else pacer.flushNow();
  });
  soon();
}
