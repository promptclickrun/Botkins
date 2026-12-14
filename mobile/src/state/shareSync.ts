// Mirrors minimal Link pairing credentials into the isolated iOS Share Extension Keychain group
// so BotkinsShare can send directly over the encrypted Link protocol without launching the app.
import { AppState } from "react-native";
import { Activities } from "../../modules/botkins-activity";
import { serializeSharePairings } from "@/features/open/share";
import { isSavedStorageLocked } from "./link";
import { useApp } from "./store";

let started = false;
let lastWritten: string | null = null;
let writing = false;
let dirty = false;

async function syncNow() {
  if (!Activities?.setSharePairings) return;
  const state = useApp.getState();
  if (!state.booted || state.hostedDemo || isSavedStorageLocked()) return;
  const json = serializeSharePairings(state.pairings, state.pairing);
  if (json === lastWritten) return;
  if (writing) {
    dirty = true;
    return;
  }
  writing = true;
  try {
    await Activities.setSharePairings(json);
    lastWritten = json;
  } catch {
    // Device may be locked (kSecAttrAccessibleWhenUnlockedThisDeviceOnly); retry next foreground.
  } finally {
    writing = false;
    if (dirty) {
      dirty = false;
      void syncNow();
    }
  }
}

/** Called once when the app starts (src/state/link.ts). */
export function startShareSync() {
  if (started || !Activities?.setSharePairings) return;
  started = true;
  useApp.subscribe((state, before) => {
    if (state.booted !== before.booted || state.pairing !== before.pairing || state.pairings !== before.pairings) {
      void syncNow();
    }
  });
  AppState.addEventListener("change", (next) => {
    if (next === "active") void syncNow();
  });
  void syncNow();
}
