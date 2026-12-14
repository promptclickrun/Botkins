import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { type EventSubscription, requireOptionalNativeModule } from "expo-modules-core";
import type { Access } from "@/device/access";
import { DeviceError } from "@/device/args";
import { alarmId, isAlarmId, isPhoneAlarm } from "../../../link-host/phone-alarms.mjs";

export type PhoneAlarm = { id: string; title: string; at: number };
type Authorization = "granted" | "denied" | "undetermined" | "unsupported";
type Native = {
  supported(): Promise<boolean>;
  authorization(): Promise<Authorization>;
  requestAuthorization(): Promise<Authorization>;
  schedule(id: string, title: string, at: number): Promise<PhoneAlarm>;
  list(): Promise<PhoneAlarm[]>;
  cancel(id: string): Promise<void>;
  addListener(name: "onAlarmsChanged", fn: () => void): EventSubscription;
};

const native = requireOptionalNativeModule<Native>("BotkinsAlarms");
const unavailable = "Botkins alarms aren't available on this phone.";

export async function alarmAccess(request = false): Promise<Access> {
  try {
    if (!native || !(await native.supported())) return { state: "unavailable", reason: unavailable };
    let state = await native.authorization();
    if (request && state === "undetermined") state = await native.requestAuthorization();
    if (state === "granted" || state === "denied" || state === "undetermined") return { state };
    return { state: "unavailable", reason: unavailable };
  } catch {
    return { state: "unavailable", reason: "Couldn't check alarm access." };
  }
}

async function authorized() {
  const access = await alarmAccess();
  if (access.state === "denied") throw new DeviceError("Alarm access is off in this phone's Settings.");
  if (access.state === "undetermined") throw new DeviceError("Alarm access isn't set up. Turn on Alarms in Device access on this phone.");
  if (!native || access.state !== "granted") throw new DeviceError(access.reason ?? unavailable);
  return native;
}

export function subscribePhoneAlarms(fn: () => void): () => void {
  const subscription = native?.addListener("onAlarmsChanged", fn);
  return () => subscription?.remove();
}

async function readAlarms(module: Native, check?: () => void) {
  check?.();
  const alarms = await module.list();
  check?.();
  if (!Array.isArray(alarms) || !alarms.every(isPhoneAlarm)) throw new DeviceError("Couldn't read the alarms on this phone.");
  return alarms.map(({ id, title, at }) => ({ id: id.toLowerCase(), title, at })).sort((a, b) => a.at - b.at);
}

export async function listPhoneAlarms(check?: () => void): Promise<PhoneAlarm[]> {
  return readAlarms(await authorized(), check);
}

export async function cancelPhoneAlarm(id: string, check?: () => void): Promise<void> {
  if (!isAlarmId(id)) throw new DeviceError("Use the alarm ID from this phone's alarm list.");
  const module = await authorized();
  const matches = (alarm: PhoneAlarm) => alarm.id === id.toLowerCase();
  if (!(await readAlarms(module, check)).some(matches)) throw new DeviceError("Alarm not found on this phone.");
  check?.();
  await module.cancel(id.toLowerCase());
  if ((await readAlarms(module, check)).some(matches)) throw new DeviceError("Couldn't confirm cancellation on this phone.");
}

export async function schedulePhoneAlarm(deviceId: string, title: string, at: number, check: () => void): Promise<PhoneAlarm> {
  const module = await authorized();
  const id = alarmId(deviceId, title, at, (text) => sha256(utf8ToBytes(text)));
  const matches = (alarm: PhoneAlarm) => alarm.id.toLowerCase() === id && alarm.at === at && alarm.title === title;
  const existing = (await readAlarms(module, check)).find((alarm) => alarm.id === id);
  if (!(at > Date.now())) throw new DeviceError("Choose a time in the future.");
  if (existing && matches(existing)) return existing;
  if (existing) throw new DeviceError("That alarm ID is already in use on this phone.");
  check();
  const scheduled = await module.schedule(id, title, at);
  const confirmed = (await readAlarms(module, check)).find(matches);
  if (!isPhoneAlarm(scheduled) || !matches(scheduled) || !confirmed || at <= Date.now()) throw new DeviceError("Couldn't confirm the alarm on this phone. Check the alarm list before retrying.");
  return confirmed;
}
