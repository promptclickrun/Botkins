// The first launch's way to turn a device source on, with the same steps and rules as Tools › Device
// access: ask the phone for what the level needs, then save the level only when the phone said yes.
// Also the sources this phone and computer can offer, with Device access's own eligibility, including
// Apple Home's availability and its legacy (control by name) and v2 (read, interact) levels.
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";
import type { Access } from "@/device/access";
import { homeAccess, homeV2Available } from "@/device/home";
import { remindersAvailable } from "@/device/reminders";
import { APPLE_ACCESS, HOME_V2, isAppleSource, levelsOf, SOURCES } from "@/device/tools";
import type { DeviceLevel, DeviceSource } from "@/link/types";
import { appChoice, onAIChoiceChange } from "@/state/aiChoice";
import { setSourceLevel } from "@/state/devicePrefs";
import { useHostCapability, useHostMember, usePart } from "@/state/hooks";
import { ALARM_CAPABILITY } from "../../../link-host/phone-alarms.mjs";
import { SOURCE_UI } from "./sources";

export type On = Exclude<DeviceLevel, "off">;
export type Held = { access?: Access; refused?: boolean };

export const PHONE_SOURCES = Platform.OS === "ios" ? SOURCES : SOURCES.filter((source) => source !== "music" && source !== "messages" && !isAppleSource(source));
export const usable = (access: Access | undefined) => access?.state === "granted" || access?.state === "limited" || access?.state === "asked";

/** The levels the first launch offers for a source: Device access's own, with Apple Home's old computers limited to control by name. */
export function levelsFor(source: DeviceSource, homeV2: boolean): On[] {
  const levels = levelsOf(source).filter((level): level is On => level !== "off");
  return source === "homekit" && !homeV2 ? levels.filter((level) => level === "interact") : levels;
}

/**
 * Asks the phone for `level` of `source` and saves it once the phone allows it. A refusal leaves the
 * source as it was. `saved` is false when the phone allowed it but the save failed: offer Try again.
 * Apple Home is saved with the computer's policy version, as Device access saves it.
 */
export async function grantSource(source: DeviceSource, level: On, options?: { homeV2?: boolean }): Promise<Held & { saved: boolean }> {
  let access: Access;
  try {
    access = await SOURCE_UI[source].ask(level);
  } catch {
    access = { state: "unavailable" };
  }
  if (!usable(access)) return { access, refused: access.state === "denied" || access.state === "undetermined", saved: false };
  try {
    await setSourceLevel(source, level, source === "homekit" ? { homekitV2: !!options?.homeV2 } : undefined);
  } catch {
    return { access, saved: false };
  }
  return { access, saved: true };
}

/** Whether AI sharing is allowed on this phone. Reminders and Apple Home reach bots only with it. Undefined while unknown. */
export function useAIAllowed(): boolean | undefined {
  const [allowed, setAllowed] = useState<boolean | undefined>(Platform.OS === "ios" ? undefined : true);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let live = true;
    const read = () => void appChoice().then((value) => live && setAllowed(value === "allow"), () => live && setAllowed(false));
    read();
    const off = onAIChoiceChange(read);
    return () => {
      live = false;
      off();
    };
  }, []);
  return allowed;
}

/**
 * The sources this phone may offer for the connected computer, with the same rules as Device access.
 * `sources` is undefined while the computer's capabilities or this phone's Apple Home check aren't
 * known yet: that is never "nothing applies".
 */
export function useEligibleSources(): { sources: DeviceSource[] | undefined; member: boolean; old: boolean; alarmsMissing: boolean; homeV2: boolean } {
  const meta = usePart("meta");
  const [homeAvailable, setHomeAvailable] = useState<boolean | undefined>(Platform.OS === "ios" ? undefined : false);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let live = true;
    const read = () => void homeAccess().then((access) => live && setHomeAvailable(access.state !== "unavailable"), () => live && setHomeAvailable(false));
    read();
    const sub = AppState.addEventListener("change", (state) => state === "active" && read());
    return () => {
      live = false;
      sub.remove();
    };
  }, []);
  const old = !!meta && !meta.capabilities?.includes("device-v1");
  const alarms = useHostCapability(ALARM_CAPABILITY);
  const messages = useHostCapability("device-messages-v1");
  const policy = useHostCapability("device-policy-v1");
  const home = useHostCapability(APPLE_ACCESS.homekit);
  const homeV2 = useHostCapability(HOME_V2) && homeV2Available();
  const reminders = useHostCapability(APPLE_ACCESS.reminders);
  // A member's own phone serves their bots on a computer with "member-device-v1".
  const ownPhone = useHostCapability("member-device-v1");
  const member = useHostMember() && !ownPhone;
  if (!meta || homeAvailable === undefined) return { sources: undefined, member, old, alarmsMissing: false, homeV2 };
  const sources = old ? [] : PHONE_SOURCES.filter((source) => {
    if (source === "homekit") return !member && policy && home && homeAvailable;
    if (source === "reminders") return !member && policy && reminders && remindersAvailable();
    return source === "messages" ? messages && !member : source !== "alarms" || (alarms && !member);
  });
  return { sources, member, old, alarmsMissing: !member && !old && !alarms, homeV2 };
}
