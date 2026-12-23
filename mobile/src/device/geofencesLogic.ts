// Pure opt-in phone geofence logic (no React Native or Expo imports so mobile/tests/ runs it directly).
//
// Spec §6.2 & §9 (docs/personal-continuity-spec.md):
// - Geofencing is OFF by default. OS region monitoring (`startGeofencingAsync`) is never registered
//   unless opted in, background location permission is granted, and at least one enabled place exists.
// - Turning geofences off or deleting the last enabled place calls `stopGeofencingAsync`.
// - Continuous GPS APIs (`watchPositionAsync`, `startLocationUpdatesAsync`) are never used.
// - Places are capped at 20 (iOS OS region limit) with bounded finite coordinates and radius validation.
// - Place coordinates and radii stay strictly local to the phone; transitions sent to the host carry
//   ONLY `{ label, event: "enter" | "exit", at }`.

export const GEOFENCE_TASK_NAME = "botkins-geofence-v1";
export const MAX_GEOFENCE_PLACES = 20;
export const MIN_GEOFENCE_RADIUS_M = 50;
export const MAX_GEOFENCE_RADIUS_M = 5000;
export const DEFAULT_GEOFENCE_RADIUS_M = 150;
export const MAX_PLACE_LABEL = 64;

/** Matches Expo Location's GeofencingEventType enum values (Enter = 1, Exit = 2). */
export const GEOFENCE_EVENT_ENTER = 1;
export const GEOFENCE_EVENT_EXIT = 2;

export const PLACE_PRESETS = ["Home", "Work", "Gym"] as const;
export const RADIUS_PRESETS = [100, 150, 250, 500] as const;

export type GeofencePlace = {
  id: string;
  label: string;
  latitude: number;
  longitude: number;
  radius: number;
  notifyOnEnter: boolean;
  notifyOnExit: boolean;
  enabled: boolean;
};

export type GeofenceState = {
  enabled: boolean;
  /** Pairing serverId that owns this phone's Places opt-in consent. Required before sending any transition. */
  boundHostId: string | null;
  places: GeofencePlace[];
};

export type GeofenceTransitionPayload = {
  label: string;
  event: "enter" | "exit";
  at: number;
};

export type LocationRegionSpec = {
  identifier: string;
  latitude: number;
  longitude: number;
  radius: number;
  notifyOnEnter: boolean;
  notifyOnExit: boolean;
};

export type GeofencePermissionState = "granted" | "denied" | "undetermined" | "unavailable";

export const DEFAULT_GEOFENCE_STATE: GeofenceState = {
  enabled: false,
  boundHostId: null,
  places: [],
};

const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;
const PRECISE_LABEL_RE =
  /(?<![\d.])-?(?:[1-8]?\d\.\d{4,}|90\.0+)\s*,\s*-?(?:1[0-7]\d\.\d{4,}|[1-9]?\d\.\d{4,}|180\.0+)(?![\d.])|\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?!way\b)(?:[A-Za-z][A-Za-z0-9.'-]*|\d+(?:st|nd|rd|th))(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|court|ct\.?|circle|cir\.?|parkway|pkwy\.?|terrace|ter\.?|trail|trl\.?)\b|\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?!(?:1st|2nd|3rd|\d+th|st|nd|rd|th|first|second|third|last|best|only|right|wrong|same|other|good|great|bad|new|old|one|two|three|way)\b)[A-Za-z][A-Za-z.'-]{2,}(?:\s+[A-Za-z0-9.'-]+){0,2}\s+(?:way|place|pl\.?)\b/i;

export type PlaceValidationResult =
  | { ok: true; value: Omit<GeofencePlace, "id"> }
  | { ok: false; error: string };

/** Validates a named place's label, finite coordinates, bounded radius, and 20-place OS cap. */
export function validateGeofencePlaceInput(
  input: {
    label: string;
    latitude: number | string;
    longitude: number | string;
    radius?: number | string;
    notifyOnEnter?: boolean;
    notifyOnExit?: boolean;
    enabled?: boolean;
  },
  existingPlaces: readonly GeofencePlace[],
  editingId?: string,
): PlaceValidationResult {
  const label = typeof input.label === "string" ? input.label.trim() : "";
  if (!label) return { ok: false, error: "Give this place a name, such as Home, Work, or Gym." };
  if (label.length > MAX_PLACE_LABEL || CONTROL_RE.test(label)) {
    return { ok: false, error: `Place name must be 1 to ${MAX_PLACE_LABEL} plain characters.` };
  }
  if (PRECISE_LABEL_RE.test(label)) {
    return { ok: false, error: "Use a short place name (like Home or Work), not coordinates or a street address." };
  }
  const duplicate = existingPlaces.find(
    (p) => p.id !== editingId && p.label.trim().toLowerCase() === label.toLowerCase(),
  );
  if (duplicate) {
    return { ok: false, error: `You already have a place named "${duplicate.label}".` };
  }
  if (!editingId && existingPlaces.length >= MAX_GEOFENCE_PLACES) {
    return { ok: false, error: `You can monitor up to ${MAX_GEOFENCE_PLACES} places on this phone.` };
  }

  const lat = typeof input.latitude === "string" ? Number(input.latitude.trim()) : input.latitude;
  const lon = typeof input.longitude === "string" ? Number(input.longitude.trim()) : input.longitude;
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    return { ok: false, error: "Latitude must be a number between -90 and 90." };
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    return { ok: false, error: "Longitude must be a number between -180 and 180." };
  }

  const rawRadius =
    input.radius === undefined || input.radius === ""
      ? DEFAULT_GEOFENCE_RADIUS_M
      : typeof input.radius === "string"
        ? Number(input.radius.trim())
        : input.radius;
  if (!Number.isFinite(rawRadius) || rawRadius < MIN_GEOFENCE_RADIUS_M || rawRadius > MAX_GEOFENCE_RADIUS_M) {
    return {
      ok: false,
      error: `Radius must be between ${MIN_GEOFENCE_RADIUS_M} and ${MAX_GEOFENCE_RADIUS_M} meters.`,
    };
  }

  const notifyOnEnter = input.notifyOnEnter !== false;
  const notifyOnExit = input.notifyOnExit !== false;
  if (!notifyOnEnter && !notifyOnExit) {
    return { ok: false, error: "Turn on at least Enter or Exit for this place." };
  }

  return {
    ok: true,
    value: {
      label,
      latitude: Math.round(lat * 1e6) / 1e6,
      longitude: Math.round(lon * 1e6) / 1e6,
      radius: Math.round(rawRadius),
      notifyOnEnter,
      notifyOnExit,
      enabled: input.enabled !== false,
    },
  };
}

/** Parses phone-local stored geofence JSON safely, enforcing bounds and off-by-default. */
export function parseStoredGeofences(raw: string | null | undefined): GeofenceState {
  if (!raw) return { ...DEFAULT_GEOFENCE_STATE, places: [] };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_GEOFENCE_STATE, places: [] };
    }
    const obj = parsed as { enabled?: unknown; boundHostId?: unknown; places?: unknown };
    const boundHostId = typeof obj.boundHostId === "string" && obj.boundHostId.trim() ? obj.boundHostId.trim() : null;
    const places: GeofencePlace[] = [];
    const seen = new Set<string>();
    if (Array.isArray(obj.places)) {
      for (const item of obj.places) {
        if (places.length >= MAX_GEOFENCE_PLACES) break;
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const p = item as Record<string, unknown>;
        if (typeof p.id !== "string" || !p.id.trim() || seen.has(p.id)) continue;
        const checked = validateGeofencePlaceInput(
          {
            label: typeof p.label === "string" ? p.label : "",
            latitude: typeof p.latitude === "number" ? p.latitude : NaN,
            longitude: typeof p.longitude === "number" ? p.longitude : NaN,
            radius: typeof p.radius === "number" ? p.radius : DEFAULT_GEOFENCE_RADIUS_M,
            notifyOnEnter: p.notifyOnEnter !== false,
            notifyOnExit: p.notifyOnExit !== false,
            enabled: p.enabled !== false,
          },
          places,
        );
        if (!checked.ok) continue;
        seen.add(p.id);
        places.push({ id: p.id, ...checked.value });
      }
    }
    return {
      enabled: obj.enabled === true && boundHostId !== null,
      boundHostId,
      places,
    };
  } catch {
    return { ...DEFAULT_GEOFENCE_STATE, places: [] };
  }
}

export function serializeGeofences(state: GeofenceState): string {
  const boundHostId = typeof state.boundHostId === "string" && state.boundHostId.trim() ? state.boundHostId.trim() : null;
  return JSON.stringify({
    enabled: state.enabled === true && boundHostId !== null,
    boundHostId,
    places: state.places.slice(0, MAX_GEOFENCE_PLACES),
  });
}

/** Builds the OS LocationRegion array for `Location.startGeofencingAsync`. Empty unless opted in with a bound owner host. */
export function toLocationRegions(state: GeofenceState): LocationRegionSpec[] {
  if (!state.enabled || !state.boundHostId) return [];
  return state.places
    .filter(
      (p) =>
        p.enabled &&
        (p.notifyOnEnter || p.notifyOnExit) &&
        Number.isFinite(p.latitude) &&
        p.latitude >= -90 &&
        p.latitude <= 90 &&
        Number.isFinite(p.longitude) &&
        p.longitude >= -180 &&
        p.longitude <= 180 &&
        Number.isFinite(p.radius) &&
        p.radius >= MIN_GEOFENCE_RADIUS_M &&
        p.radius <= MAX_GEOFENCE_RADIUS_M,
    )
    .slice(0, MAX_GEOFENCE_PLACES)
    .map((p) => ({
      identifier: p.id,
      latitude: p.latitude,
      longitude: p.longitude,
      radius: p.radius,
      notifyOnEnter: p.notifyOnEnter,
      notifyOnExit: p.notifyOnExit,
    }));
}

/**
 * Converts a native OS geofencing callback event into the strict wire payload
 * `{ label, event: "enter" | "exit", at }`. Coordinates and radius are NEVER included.
 */
export function buildGeofenceTransition(
  eventType: number,
  regionIdentifier: string | undefined,
  places: readonly GeofencePlace[],
  now = Date.now(),
): GeofenceTransitionPayload | null {
  if (!regionIdentifier) return null;
  const event: "enter" | "exit" | null =
    eventType === GEOFENCE_EVENT_ENTER ? "enter" : eventType === GEOFENCE_EVENT_EXIT ? "exit" : null;
  if (!event) return null;
  const place = places.find((p) => p.id === regionIdentifier && p.enabled);
  if (!place) return null;
  if (event === "enter" && !place.notifyOnEnter) return null;
  if (event === "exit" && !place.notifyOnExit) return null;
  return {
    label: place.label,
    event,
    at: Math.round(now),
  };
}

export type GeofenceNativeDeps = {
  getBackgroundPermissionStatus: () => Promise<GeofencePermissionState>;
  hasStartedGeofencingAsync: (taskName: string) => Promise<boolean>;
  startGeofencingAsync: (taskName: string, regions: LocationRegionSpec[]) => Promise<void>;
  stopGeofencingAsync: (taskName: string) => Promise<void>;
};

export type SyncGeofenceResult =
  | { registered: true; count: number }
  | { registered: false; reason: "disabled" | "no_places" | "permission_required"; stopped: boolean };

/**
 * Synchronizes OS region monitoring with phone-local opt-in state.
 * - NEVER calls `startGeofencingAsync` unless `state.enabled === true`, background permission is granted,
 *   and at least one enabled place exists.
 * - Calls `stopGeofencingAsync` whenever disabled or the last enabled place is removed/paused.
 */
export async function syncGeofenceRegistration(
  state: GeofenceState,
  deps: GeofenceNativeDeps,
): Promise<SyncGeofenceResult> {
  const regions = toLocationRegions(state);
  const started = await deps.hasStartedGeofencingAsync(GEOFENCE_TASK_NAME).catch(() => false);

  if (!state.enabled || !state.boundHostId) {
    if (started) await deps.stopGeofencingAsync(GEOFENCE_TASK_NAME);
    return { registered: false, reason: "disabled", stopped: started };
  }

  if (regions.length === 0) {
    if (started) await deps.stopGeofencingAsync(GEOFENCE_TASK_NAME);
    return { registered: false, reason: "no_places", stopped: started };
  }

  const permission = await deps.getBackgroundPermissionStatus();
  if (permission !== "granted") {
    if (started) await deps.stopGeofencingAsync(GEOFENCE_TASK_NAME);
    return { registered: false, reason: "permission_required", stopped: started };
  }

  await deps.startGeofencingAsync(GEOFENCE_TASK_NAME, regions);
  return { registered: true, count: regions.length };
}

/** Short subtitle for a place row in Settings > Location (never exposes coordinates). */
export function placeRowSubtitle(place: GeofencePlace): string {
  if (!place.enabled) return "Paused";
  const events =
    place.notifyOnEnter && place.notifyOnExit
      ? "Arriving and leaving"
      : place.notifyOnEnter
        ? "Arriving"
        : "Leaving";
  return `${events} · ${place.radius} m`;
}

/** Short summary shown on Settings > Location row in the main Settings screen. */
export function locationSettingSummary(
  state: GeofenceState,
  homeZone?: string | null,
): string {
  const activeCount = state.places.filter((p) => p.enabled).length;
  const parts: string[] = [];
  if (homeZone) parts.push(homeZone.split("/").pop()?.replace(/_/g, " ") ?? homeZone);
  if (state.enabled) {
    parts.push(activeCount === 1 ? "1 place active" : `${activeCount} places active`);
  } else if (state.places.length > 0) {
    parts.push("Places off");
  }
  return parts.join(" · ") || "Time zones and places";
}
