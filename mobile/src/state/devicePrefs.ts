// Device access on this phone: which sources bots may use, and the last tool calls it answered.
// Saved on the phone only. The computer is told the switches (src/state/device.ts); it is never
// told the activity, and the activity never holds what a tool read.
import { forget, keep, readKept } from "@/state/keep";
import { create } from "zustand";
import { cleanSources } from "@/device/tools";
import type { DeviceLevel, DeviceSource, DeviceSources } from "@/link/types";

const SOURCES_KEY = "botkins.deviceSources.v1";
// A revocation must survive a failed update of the shared switches without
// erasing unrelated permissions. This marker never authorizes anything.
const LOCATION_BLOCK = 'botkins.locationOff.v1';
const ACTIVITY_KEY = "botkins.deviceActivity.v1";
export const MAX_ACTIVITY = 20;

/** One tool call this phone answered: which tool, for which bot, when, and whether it worked. */
export type DeviceActivity = { id: string; tool: string; botId?: string; bot?: string; at: number; ok: boolean; error?: string };

export type Limit = { host: string; agent: string; person: "owner"; source: DeviceSource | "screen"; choice: DeviceLevel | "ask" };
type DevicePrefs = { loaded: boolean; sources: DeviceSources; limits: Limit[]; activity: DeviceActivity[]; homekitV2: boolean };

export const useDevicePrefs = create<DevicePrefs>(() => ({ loaded: false, sources: {}, limits: [], activity: [], homekitV2: false }));

let loading: Promise<void> | null = null;

/** Reads what is saved once. Called by itself the first time this module is used. */
export function loadDevicePrefs(): Promise<void> {
  loading ??= (async () => {
    const [sources, activity, blocked] = await Promise.all([readKept(SOURCES_KEY).catch(() => null), readKept(ACTIVITY_KEY).catch(() => null),
      readKept(LOCATION_BLOCK).catch(() => 'off')]);
    const next: Partial<DevicePrefs> = { loaded: true };
    try {
      if (sources) {
        const saved = JSON.parse(sources);
        if (saved.v === 2) {
          if (!Array.isArray(saved.limits) || saved.limits.length > 400 || saved.limits.some((x: Limit) => !x?.host || !x.agent || !x.source || x.person !== "owner" || !["ask","off","read","interact"].includes(x.choice))) throw Error();
          next.limits = saved.limits;
          next.sources = cleanSources(saved.sources);
          next.homekitV2 = !!next.sources.homekit && saved.homekitV2 === true;
        } else next.sources = cleanSources(saved);
        // The original Allow control switch explicitly promised inventory stayed local.
        if (next.sources.homekit === "read" && !next.homekitV2) delete next.sources.homekit;
      }
      if (blocked && next.sources) delete next.sources.location;
    } catch {
      // Unreadable switches are all off.
    }
    try {
      const list = activity ? (JSON.parse(activity) as DeviceActivity[]) : [];
      if (Array.isArray(list)) next.activity = list.filter((entry) => entry && typeof entry.id === "string" && typeof entry.tool === "string").slice(0, MAX_ACTIVITY);
    } catch {
      // An unreadable list starts again.
    }
    useDevicePrefs.setState(next);
  })();
  return loading;
}

function save(key: string, value: unknown) {
  void keep(key, JSON.stringify(value)).catch(() => {});
}

let pendingSources = Promise.resolve();
function encoded(sources: DeviceSources, homekitV2 = useDevicePrefs.getState().homekitV2) {
  const { limits } = useDevicePrefs.getState();
  return JSON.stringify(limits.length || homekitV2 ? { v: 2, sources, limits, ...(homekitV2 && { homekitV2 }) } : sources);
}
export async function setAgentLimit(host: string, agent: string, source: Limit["source"], choice?: Limit["choice"]) {
  await loadDevicePrefs();
  const limits = useDevicePrefs.getState().limits.filter(x => x.host !== host || x.agent !== agent || x.source !== source);
  if (choice) limits.push({host, agent, source, choice, person: "owner"});
  if (limits.length > 400 || !host || !agent) throw new Error("Couldn't save this rule.");
  useDevicePrefs.setState({limits});
  const op = pendingSources.then(() => keep(SOURCES_KEY, encoded(useDevicePrefs.getState().sources)));
  pendingSources = op.catch(() => {});
  return op;
}
let homeRevision = 0;
function setHomeLevel(level: DeviceLevel, share: boolean) {
  const revision = ++homeRevision;
  const homekitV2 = level !== "off" && share;
  const sources = () => cleanSources({ ...useDevicePrefs.getState().sources, homekit: level });
  // Apply revocation immediately. Never announce a wider grant before it is saved.
  const current = useDevicePrefs.getState();
  if (level === "off" || (current.sources.homekit === "interact" && (current.homekitV2 || !share))) {
    useDevicePrefs.setState({ sources: sources(), homekitV2 });
  } else if (current.sources.homekit === "interact" && level === "read") {
    // Trading control-only for a read grant must stop control even if storage fails.
    useDevicePrefs.setState({ sources: cleanSources({ ...current.sources, homekit: "off" }), homekitV2: false });
  }
  const write = pendingSources.then(async () => {
    if (revision !== homeRevision) return;
    await keep(SOURCES_KEY, encoded(sources(), homekitV2));
    if (revision === homeRevision) useDevicePrefs.setState({ sources: sources(), homekitV2 });
  });
  pendingSources = write.catch(() => {});
  return write;
}

let locationRevision = 0;
const LOCATION_RANK: Record<DeviceLevel, number> = { off: 0, read: 1, interact: 2 };
export async function setSourceLevel(source: DeviceSource, level: DeviceLevel, options?: { homekitV2?: boolean }) {
  if (!useDevicePrefs.getState().loaded) await loadDevicePrefs();
  if (source === "homekit") return setHomeLevel(level, level === "read" || options?.homekitV2 === true);
  const version = source === 'location' ? ++locationRevision : 0;
  // Revoke or narrow immediately, but never announce a new or wider location grant until saved.
  const grant = source === 'location' && LOCATION_RANK[level] > LOCATION_RANK[useDevicePrefs.getState().sources.location ?? 'off'];
  const next = () => cleanSources({ ...useDevicePrefs.getState().sources, [source]: level });
  if (!grant) useDevicePrefs.setState({ sources: next() });
  const operation = pendingSources.then(async () => {
    if (source === 'location' && level === 'off') await keep(LOCATION_BLOCK, 'off').catch(() => {});
    if (grant && version !== locationRevision) return;
    try { await keep(SOURCES_KEY, encoded(next())); }
    catch (error) {
      if (source !== 'location' || grant) throw error;
      await keep(SOURCES_KEY, encoded(next()));
    }
    if (grant && version === locationRevision) {
      await forget(LOCATION_BLOCK);
      if (version === locationRevision) useDevicePrefs.setState({ sources: next() });
    }
  });
  pendingSources = operation.catch(() => {});
  return operation;
}

export function recordActivity(entry: DeviceActivity) {
  void loadDevicePrefs().then(() => {
    const clean: DeviceActivity = { ...entry, bot: entry.bot?.slice(0, 60), error: entry.error?.slice(0, 140) };
    const activity = [clean, ...useDevicePrefs.getState().activity.filter((held) => held.id !== entry.id)].slice(0, MAX_ACTIVITY);
    useDevicePrefs.setState({ activity });
    save(ACTIVITY_KEY, activity);
  });
}

export function clearActivity() {
  useDevicePrefs.setState({ activity: [] });
  void forget(ACTIVITY_KEY).catch(() => {});
}

void loadDevicePrefs();
