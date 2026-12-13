// Where the phone is, for a live call (live/context.ts decides whether to ask and how long to wait).
// Uses the phone's own location code in src/device: the permission Device access asked for, and
// expo-location. It never asks for permission itself, and never logs what it finds.
import { locationAccess } from "@/device/location";
import { locationModule } from "@/device/native";
import { type LiveLocation, LOCATION_WAIT_MS, locationFor } from "./live/context";

/** Tight bound on a fresh GPS fix when no recent fix is cached. */
export const LOCATION_FIX_WAIT_MS = 150;
/** Tight bound on optional reverse-geocoding; coordinates still go through when geocode is slow. */
export const LOCATION_GEOCODE_WAIT_MS = 100;
const BUDGET_MARGIN_MS = 15;

async function timed<T>(work: Promise<T>, waitMs: number): Promise<T | null> {
  if (waitMs <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => null),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), waitMs))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readLocation(budgetMs = LOCATION_WAIT_MS): Promise<LiveLocation | null> {
  const Location = locationModule();
  if (!Location) return null;
  const deadline = Date.now() + budgetMs;
  const access = await locationAccess().catch(() => null);
  if (access?.state !== "granted") return null;
  // A recent fix is instant and close enough for "near"; a fresh one only when there is none and budget remains.
  let fix = await Location.getLastKnownPositionAsync({ maxAge: 30 * 60_000 }).catch(() => null);
  if (!fix) {
    const fixWait = Math.min(LOCATION_FIX_WAIT_MS, Math.max(0, deadline - Date.now() - BUDGET_MARGIN_MS));
    if (fixWait > 0) {
      fix = await timed(Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Low }), fixWait);
    }
  }
  if (!fix) return null;
  const { latitude, longitude } = fix.coords;
  const geocodeWait = Math.min(LOCATION_GEOCODE_WAIT_MS, Math.max(0, deadline - Date.now() - BUDGET_MARGIN_MS));
  const places = geocodeWait > 0 ? await timed(Location.reverseGeocodeAsync({ latitude, longitude }), geocodeWait) : null;
  return locationFor(latitude, longitude, places?.[0]);
}
