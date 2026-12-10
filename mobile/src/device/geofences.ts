// Phone OS region monitoring via expo-location + expo-task-manager.
//
// Spec §6.2 & §9 (docs/personal-continuity-spec.md):
// - Uses OS region monitoring (`startGeofencingAsync` / `stopGeofencingAsync`), NEVER continuous GPS.
// - Off by default; never registers regions unless the owner opts in, binds a specific owner hostId,
//   grants background location permission, and has at least one enabled place.
// - `TaskManager.defineTask` is registered synchronously at module top-level (imported from `_layout.tsx`)
//   so iOS/Android cold background wakes always find the handler.
// - On cold background wake: fails closed unless `boundHostId` is set, Link wakes cleanly, and the
//   bound pairing is confirmed as an owner computer with `geofences-v1`. Routes strictly via `callHost`.
// - Place coordinates stay local on this phone (`GEOFENCES_KEY` via `keep.ts`); transitions sent to
//   the host over Link carry strictly `{ label, event: "enter" | "exit", at }`.

import {
  buildGeofenceTransition,
  GEOFENCE_TASK_NAME,
  GeofencePermissionState,
  GeofenceState,
  parseStoredGeofences,
  syncGeofenceRegistration,
  SyncGeofenceResult,
} from "./geofencesLogic";
import { locationModule, taskManagerModule } from "./native";
import { GEOFENCES_KEY, useGeofencePrefs } from "@/state/geofencePrefs";
import { readKept } from "@/state/keep";
import { callHost, holdBackgroundLink, hostView, restIfAway, syncForPush } from "@/state/link";

let taskDefined = false;

/** Maps Expo permission status strings to our normalized GeofencePermissionState. */
function mapPermission(status: string | undefined): GeofencePermissionState {
  if (status === "granted") return "granted";
  if (status === "denied") return "denied";
  if (status === "undetermined") return "undetermined";
  return "unavailable";
}

/**
 * Handles one OS background geofence wake: reads phone-local places, builds strictly `{ label, event, at }`,
 * wakes Link to the bound owner host, verifies confirmed owner identity + `geofences-v1` capability,
 * and delivers via explicit `callHost(boundHostId, "link.device.geofence", transition)`.
 */
async function handleBackgroundGeofenceWake(payload: { eventType?: number; region?: { identifier?: string } }): Promise<void> {
  if (typeof payload.eventType !== "number") return;
  const raw = await readKept(GEOFENCES_KEY).catch(() => null);
  const state = parseStoredGeofences(raw);
  // Fail closed when disabled or not bound to a specific owner hostId.
  if (!state.enabled || !state.boundHostId) return;
  const transition = buildGeofenceTransition(
    payload.eventType,
    payload.region?.identifier,
    state.places,
    Date.now(),
  );
  if (!transition) return;

  const releaseHold = holdBackgroundLink("geofence");
  try {
    // Wake the Link client if the app was launched cold or background-rested.
    const synced = await syncForPush(15_000).catch(() => false);
    if (!synced) return;
    const view = hostView(state.boundHostId);
    // Fail closed if the bound pairing is missing, not confirmed as owner, or lacks `geofences-v1`.
    if (!view.pairing) return;
    if (view.parts.meta?.you?.kind !== "owner") return;
    if (!view.parts.meta?.capabilities?.includes("geofences-v1")) return;
    // Strictly `{ label, event, at }` routed explicitly to the bound owner host.
    await callHost(state.boundHostId, "link.device.geofence", transition).catch(() => {});
  } finally {
    releaseHold();
    restIfAway();
  }
}

/**
 * Registers the background TaskManager callback synchronously so OS cold wakes always find it.
 * Does NOT start geofencing or request permissions.
 */
export function ensureGeofenceTaskDefined(): boolean {
  if (taskDefined) return true;
  try {
    const TaskManager = taskManagerModule();
    if (!TaskManager?.defineTask) return false;
    if (!TaskManager.isTaskDefined?.(GEOFENCE_TASK_NAME)) {
      TaskManager.defineTask(GEOFENCE_TASK_NAME, async ({ data, error }) => {
        if (error || !data || typeof data !== "object") return;
        await handleBackgroundGeofenceWake(data as { eventType?: number; region?: { identifier?: string } });
      });
    }
    taskDefined = true;
    return true;
  } catch {
    return false;
  }
}

// Synchronous top-level task definition required by Expo TaskManager for cold background wakes.
ensureGeofenceTaskDefined();

/** Checks current OS background location permission without prompting. */
export async function getGeofencePermissionStatus(): Promise<GeofencePermissionState> {
  try {
    const Location = locationModule();
    if (!Location) return "unavailable";
    const bg = await Location.getBackgroundPermissionsAsync();
    return mapPermission(bg?.status);
  } catch {
    return "unavailable";
  }
}

/**
 * Prompts the person for foreground (When In Use) and then background (Always) location permission
 * needed for OS region monitoring. Returns the resulting background permission status.
 */
export async function requestGeofencePermissions(): Promise<{
  status: GeofencePermissionState;
  canAskAgain: boolean;
}> {
  try {
    const Location = locationModule();
    if (!Location) return { status: "unavailable", canAskAgain: false };
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== "granted") {
      return { status: mapPermission(fg.status), canAskAgain: fg.canAskAgain !== false };
    }
    const bg = await Location.requestBackgroundPermissionsAsync();
    return { status: mapPermission(bg.status), canAskAgain: bg.canAskAgain !== false };
  } catch {
    return { status: "unavailable", canAskAgain: false };
  }
}

/**
 * Synchronizes OS region monitoring (`startGeofencingAsync` / `stopGeofencingAsync`) with
 * the current phone-local geofence state. Never registers anything unless opted in with a bound
 * owner host, background permission granted, and at least one enabled place.
 */
export async function syncPhoneGeofences(state?: GeofenceState): Promise<SyncGeofenceResult> {
  const current = state ?? useGeofencePrefs.getState();
  if (current.enabled) ensureGeofenceTaskDefined();
  const Location = locationModule();
  if (!Location) {
    return { registered: false, reason: "permission_required", stopped: false };
  }
  return syncGeofenceRegistration(current, {
    getBackgroundPermissionStatus: getGeofencePermissionStatus,
    hasStartedGeofencingAsync: (name) => Location.hasStartedGeofencingAsync(name),
    startGeofencingAsync: (name, regions) => Location.startGeofencingAsync(name, regions),
    stopGeofencingAsync: (name) => Location.stopGeofencingAsync(name),
  });
}

/**
 * Loads phone-local geofence prefs on boot and reconciles OS registration only if the person
 * previously opted in. Does nothing when opted out (the default).
 */
export async function bootGeofences(): Promise<void> {
  ensureGeofenceTaskDefined();
  const state = await useGeofencePrefs.getState().load();
  if (state.enabled || state.places.length > 0) {
    await syncPhoneGeofences(state).catch(() => {});
  }
}

/**
 * One-shot foreground coordinate lookup to help the person fill in a place on their phone.
 * Coordinates stay on the phone; never uses continuous GPS.
 */
export async function readOneShotCoordinates(): Promise<{ latitude: number; longitude: number }> {
  const Location = locationModule();
  if (!Location) throw new Error("Location services are unavailable on this build.");
  const perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== "granted") {
    throw new Error("Allow location access while using the app to fill in your current coordinates.");
  }
  const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
  return {
    latitude: Math.round(pos.coords.latitude * 1e6) / 1e6,
    longitude: Math.round(pos.coords.longitude * 1e6) / 1e6,
  };
}
