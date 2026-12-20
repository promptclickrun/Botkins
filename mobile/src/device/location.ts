// Where the phone is, through expo-location. Read ("While open") takes a fresh fix only with Botkins
// in front; Interact ("Always") also takes one in the background, once iOS allows Always.
import { AppState } from "react-native";
import type { DeviceLevel } from "@/link/types";
import { useDevicePrefs } from "@/state/devicePrefs";
import { type Access, accessOf, requireAccess } from "./access";
import { checkArgs, DeviceError, isoLocal } from "./args";
import { locationModule, need } from "./native";
import { grantFor } from "./policy";
import type { RunContext } from "./run";
import { argsOf } from "./tools";
import { compact, round } from "./shape";

type LocationModule = NonNullable<ReturnType<typeof locationModule>>;
type Permission = Awaited<ReturnType<LocationModule["getForegroundPermissionsAsync"]>>;
type On = Exclude<DeviceLevel, "off">;

function locationAccessOf(response: Permission): Access {
  const access = accessOf(response);
  return response.ios?.accuracy === "reduced" && access.state === "granted" ? { ...access, approximate: true } : access;
}

/** At Always, iOS must allow location in the background too; until it does, that answer stands. */
async function alwaysOf(Location: LocationModule, front: Access, ask: boolean): Promise<Access> {
  if (front.state !== "granted") return front;
  const back = accessOf(await (ask ? Location.requestBackgroundPermissionsAsync() : Location.getBackgroundPermissionsAsync()));
  return back.state === "granted" ? front : back;
}

export async function locationAccess(level: On = "read"): Promise<Access> {
  const Location = locationModule();
  if (!Location) return { state: "unavailable" };
  const front = locationAccessOf(await Location.getForegroundPermissionsAsync());
  return level === "interact" ? alwaysOf(Location, front, false) : front;
}
export async function askLocation(level: On = "read"): Promise<Access> {
  const Location = locationModule();
  if (!Location) return { state: "unavailable" };
  const front = locationAccessOf(await Location.requestForegroundPermissionsAsync());
  return level === "interact" ? alwaysOf(Location, front, true) : front;
}

function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([work, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

/** Whether this bot may have a fresh fix with Botkins behind: Always on this phone, for this bot, and in iOS. */
async function always(Location: LocationModule, context: RunContext): Promise<boolean> {
  const { sources, limits } = useDevicePrefs.getState();
  if (!grantFor(sources, limits, context.host, context.agent, "location", "interact").allowed) return false;
  return (await Location.getBackgroundPermissionsAsync().catch(() => null))?.granted === true;
}

async function here(raw: unknown, context: RunContext = {}) {
  const args = checkArgs(raw, argsOf("phone_location"));
  let detail: "city" | "exact" = "city";
  if (args.detail !== undefined) {
    if (args.detail !== "city" && args.detail !== "exact") {
      throw new DeviceError('detail must be "city" or "exact".');
    }
    detail = args.detail;
  }
  const Location = need(locationModule);
  const access = locationAccessOf(await Location.getForegroundPermissionsAsync());
  requireAccess("location", access);
  if (!(await Location.hasServicesEnabledAsync().catch(() => true))) throw new DeviceError("Location Services are off on the phone.");
  // A fresh fix needs the app in front, or Always. Otherwise the last one from the past 10 minutes will do.
  const front = AppState.currentState === "active";
  const fresh = front || (await always(Location, context));
  const fix =
    (fresh ? await within(Location.getCurrentPositionAsync({ accuracy: detail === "exact" ? Location.Accuracy.High : Location.Accuracy.Balanced }).catch(() => null), 15_000) : null) ??
    (await Location.getLastKnownPositionAsync({ maxAge: front ? 5 * 60_000 : 10 * 60_000 }).catch(() => null));
  if (!fix) throw new DeviceError(fresh ? "The phone couldn't find where it is just now." : "The phone needs Botkins open to find where it is, or Location set to Always in Botkins.");
  const { latitude, longitude, accuracy, altitude } = fix.coords;
  let address: Record<string, unknown> | undefined;
  let line: string | undefined;
  const places = await within(Location.reverseGeocodeAsync({ latitude, longitude }).catch(() => null), 6_000);
  const place = places?.[0];
  if (detail === "city") {
    return compact({
      detail: "city",
      city: place?.city ?? undefined,
      region: place?.region ?? undefined,
      country: place?.country ?? undefined,
      countryCode: place?.isoCountryCode ?? undefined,
      accuracyMeters: accuracy !== null ? Math.round(accuracy) : undefined,
      approximate: access.approximate,
      at: isoLocal(fix.timestamp),
    });
  }
  if (place) {
    const street = [place.streetNumber, place.street].filter(Boolean).join(" ");
    address = compact({ name: place.name, street: street || undefined, district: place.district, city: place.city, region: place.region, postalCode: place.postalCode, country: place.country, countryCode: place.isoCountryCode });
    line = [street || place.name, place.city, place.region, place.postalCode, place.country].filter(Boolean).join(", ") || undefined;
  }
  return compact({
    detail: "exact",
    latitude: round(latitude, 6),
    longitude: round(longitude, 6),
    accuracyMeters: accuracy !== null ? Math.round(accuracy) : undefined,
    altitudeMeters: altitude !== null ? Math.round(altitude) : undefined,
    approximate: access.approximate,
    at: isoLocal(fix.timestamp),
    city: place?.city ?? undefined,
    region: place?.region ?? undefined,
    country: place?.country ?? undefined,
    street: place ? [place.streetNumber, place.street].filter(Boolean).join(" ") || undefined : undefined,
    postalCode: place?.postalCode ?? undefined,
    address,
    addressLine: line,
  });
}

export const locationTools = { phone_location: here };
