// Strictly phone-local opt-in geofence state (`botkins.geofences.v1`).
//
// Spec §6.2 & §9 (docs/personal-continuity-spec.md):
// - Place coordinates and radii stay strictly local to this phone via `keep.ts` (never synced to the host,
//   boot cache, Watch, widgets, or telemetry).
// - Geofencing is OFF by default.
// - Named `useGeofencePrefs` so the React Compiler recognizes it as a hook.

import { create } from "zustand";
import {
  DEFAULT_GEOFENCE_STATE,
  GeofencePlace,
  GeofenceState,
  MAX_GEOFENCE_PLACES,
  parseStoredGeofences,
  serializeGeofences,
  validateGeofencePlaceInput,
} from "@/device/geofencesLogic";
import { keep, readKept } from "./keep";

export const GEOFENCES_KEY = "botkins.geofences.v1";

type GeofenceStore = GeofenceState & {
  loaded: boolean;
  load: () => Promise<GeofenceState>;
  setEnabled: (enabled: boolean, hostId?: string | null) => Promise<GeofenceState>;
  savePlace: (
    input: {
      id?: string;
      label: string;
      latitude: number | string;
      longitude: number | string;
      radius?: number | string;
      notifyOnEnter?: boolean;
      notifyOnExit?: boolean;
      enabled?: boolean;
    },
  ) => Promise<{ ok: true; state: GeofenceState; place: GeofencePlace } | { ok: false; error: string }>;
  deletePlace: (id: string) => Promise<GeofenceState>;
  togglePlace: (id: string, enabled: boolean) => Promise<GeofenceState>;
};

function makePlaceId(): string {
  return "place-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

async function persist(state: GeofenceState): Promise<void> {
  await keep(GEOFENCES_KEY, serializeGeofences(state));
}

export const useGeofencePrefs = create<GeofenceStore>((set, get) => ({
  ...DEFAULT_GEOFENCE_STATE,
  boundHostId: null,
  places: [],
  loaded: false,

  async load() {
    try {
      const raw = await readKept(GEOFENCES_KEY);
      const next = parseStoredGeofences(raw);
      set({ ...next, loaded: true });
      return next;
    } catch {
      const fallback: GeofenceState = { enabled: false, boundHostId: null, places: [] };
      set({ ...fallback, loaded: true });
      return fallback;
    }
  },

  async setEnabled(enabled, hostId) {
    const boundHostId = enabled === true
      ? (typeof hostId === "string" && hostId.trim() ? hostId.trim() : get().boundHostId)
      : null;
    const next: GeofenceState = {
      enabled: enabled === true && boundHostId !== null,
      boundHostId,
      places: get().places,
    };
    set(next);
    await persist(next);
    return next;
  },

  async savePlace(input) {
    const current = get();
    const editingId = input.id;
    const checked = validateGeofencePlaceInput(input, current.places, editingId);
    if (!checked.ok) return checked;
    const place: GeofencePlace = {
      id: editingId ?? makePlaceId(),
      ...checked.value,
    };
    const exists = current.places.some((p) => p.id === place.id);
    const places = exists
      ? current.places.map((p) => (p.id === place.id ? place : p))
      : [...current.places, place].slice(0, MAX_GEOFENCE_PLACES);
    const next: GeofenceState = { enabled: current.enabled, boundHostId: current.boundHostId, places };
    set(next);
    await persist(next);
    return { ok: true, state: next, place };
  },

  async deletePlace(id) {
    const current = get();
    const places = current.places.filter((p) => p.id !== id);
    const next: GeofenceState = { enabled: current.enabled, boundHostId: current.boundHostId, places };
    set(next);
    await persist(next);
    return next;
  },

  async togglePlace(id, enabled) {
    const current = get();
    const places = current.places.map((p) => (p.id === id ? { ...p, enabled: enabled === true } : p));
    const next: GeofenceState = { enabled: current.enabled, boundHostId: current.boundHostId, places };
    set(next);
    await persist(next);
    return next;
  },
}));
