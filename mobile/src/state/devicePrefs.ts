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
type DevicePrefs = { loaded: boolean; sources: DeviceSources; limits: Limit[]; activity: DeviceActivity[] };

export const useDevicePrefs = create<DevicePrefs>(() => ({ loaded: false, sources: {}, limits: [], activity: [] }));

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
        } else next.sources = cleanSources(saved);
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
function encoded(sources: DeviceSources) {
  const { limits } = useDevicePrefs.getState();
  return JSON.stringify(limits.length ? { v: 2, sources, limits } : sources);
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
let locationRevision = 0;
export async function setSourceLevel(source: DeviceSource, level: DeviceLevel) {
  if (!useDevicePrefs.getState().loaded) await loadDevicePrefs();
  const version = source === 'location' ? ++locationRevision : 0;
  // Revoke immediately, but never announce a new location grant until saved.
  const grant = source === 'location' && level === 'read';
  const next = () => cleanSources({ ...useDevicePrefs.getState().sources, [source]: level });
  if (!grant) useDevicePrefs.setState({ sources: next() });
  const operation = pendingSources.then(async () => {
    if (source === 'location' && !grant) await keep(LOCATION_BLOCK, 'off').catch(() => {});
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
