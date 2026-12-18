// The first launch's way to turn a device source on, with the same steps as Tools › Device access:
// ask the phone for what the level needs, then save the level only when the phone said yes. Also the
// sources this phone and computer can offer, with Device access's rules. Apple Home is left to Device
// access, where its own levels and policy versions are chosen.
import { Platform } from "react-native";
import type { Access } from "@/device/access";
import { remindersAvailable } from "@/device/reminders";
import { isAppleSource, SOURCES, APPLE_ACCESS } from "@/device/tools";
import type { DeviceLevel, DeviceSource } from "@/link/types";
import { setSourceLevel } from "@/state/devicePrefs";
import { useHostCapability, useHostMember, usePart } from "@/state/hooks";
import { ALARM_CAPABILITY } from "../../../link-host/phone-alarms.mjs";
import { SOURCE_UI } from "./sources";

export type On = Exclude<DeviceLevel, "off">;
export type Held = { access?: Access; refused?: boolean };

export const PHONE_SOURCES = Platform.OS === "ios" ? SOURCES : SOURCES.filter((source) => source !== "music" && source !== "messages" && !isAppleSource(source));
export const usable = (access: Access | undefined) => access?.state === "granted" || access?.state === "limited" || access?.state === "asked";

/**
 * Asks the phone for `level` of `source` and saves it once the phone allows it. A refusal leaves the
 * source as it was. `saved` is false when the phone allowed it but the save failed: offer Try again.
 */
export async function grantSource(source: DeviceSource, level: On): Promise<Held & { saved: boolean }> {
  let access: Access;
  try {
    access = await SOURCE_UI[source].ask(level);
  } catch {
    access = { state: "unavailable" };
  }
  if (!usable(access)) return { access, refused: access.state === "denied" || access.state === "undetermined", saved: false };
  try {
    await setSourceLevel(source, level);
  } catch {
    return { access, saved: false };
  }
  return { access, saved: true };
}

/**
 * The sources this phone may offer for the connected computer, with the same rules as Device access.
 * Undefined while the computer's capabilities aren't known yet:
 * that is never "nothing applies".
 */
export function useEligibleSources(): { sources: DeviceSource[] | undefined; member: boolean; old: boolean; alarmsMissing: boolean } {
  const meta = usePart("meta");
  const old = !!meta && !meta.capabilities?.includes("device-v1");
  const alarms = useHostCapability(ALARM_CAPABILITY);
  const messages = useHostCapability("device-messages-v1");
  const policy = useHostCapability("device-policy-v1");
  const reminders = useHostCapability(APPLE_ACCESS.reminders);
  // A member's own phone serves their bots on a computer with "member-device-v1".
  const ownPhone = useHostCapability("member-device-v1");
  const member = useHostMember() && !ownPhone;
  if (!meta) return { sources: undefined, member, old, alarmsMissing: false };
  const sources = old ? [] : PHONE_SOURCES.filter((source) => {
    if (source === "homekit") return false;
    if (source === "reminders") return !member && policy && reminders && remindersAvailable();
    return source === "messages" ? messages && !member : source !== "alarms" || (alarms && !member);
  });
  return { sources, member, old, alarmsMissing: !member && !old && !alarms };
}
