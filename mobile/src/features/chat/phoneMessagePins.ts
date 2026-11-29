import { create } from "zustand";
import type { Pairing } from "@/link/client";
import type { MessagePin } from "@/link/types";
import { keep, readKept } from "@/state/keep";
import { messagePinKey } from "./messagePins";

type PinsByChat = Record<string, MessagePin[]>;
const KEY = "botkins.phone-message-pins.v1";
export const usePhonePins = create<{ byChat: PinsByChat; loaded: boolean }>(() => ({ byChat: {}, loaded: false }));
export const phonePinKey = (pairing: Pick<Pairing, "serverId" | "deviceId">, person: string, chat: string) =>
  JSON.stringify([pairing.serverId, pairing.deviceId, person, chat]);

let reading: Promise<void> | undefined;
export function loadPhonePins() {
  if (usePhonePins.getState().loaded) return Promise.resolve();
  return reading ??= readKept(KEY).then(value => {
    usePhonePins.setState({ byChat: value ? JSON.parse(value) : {}, loaded: true });
  }).finally(() => { reading = undefined; });
}

let writing = Promise.resolve();
export function setPhonePin(key: string, pin: MessagePin, add: boolean) {
  const result = writing.then(async () => {
    await loadPhonePins();
    const byChat = usePhonePins.getState().byChat;
    const previous = byChat[key] ?? [];
    const id = messagePinKey(pin);
    const held = previous.find(one => messagePinKey(one) === id);
    if (add && held && held.time === pin.time) return;
    if (!add && (!held || (pin.time !== undefined && held.time !== pin.time))) return;
    const pins = previous.filter(one => messagePinKey(one) !== id);
    if (add) pins.push(pin);
    const next = { ...byChat };
    if (pins.length) next[key] = pins;
    else delete next[key];
    await keep(KEY, JSON.stringify(next));
    usePhonePins.setState({ byChat: next });
  });
  writing = result.catch(() => {});
  return result;
}

export function visiblePins(synced?: MessagePin[], local?: MessagePin[]) {
  if (!local?.length) return synced;
  if (!synced?.length) return local;
  const keys = new Set(synced.map(messagePinKey));
  return [...synced, ...local.filter(pin => !keys.has(messagePinKey(pin)))];
}
