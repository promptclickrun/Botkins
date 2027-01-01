import { router } from "expo-router";
import { Alert, AppState, Platform } from "react-native";
import type { EventSubscription } from "expo-modules-core";
import { asrId, Capture, checked, type Bridge, packError } from "../../../../desktop/src/shared/tinyAsr";
import { audioModule, duplexAudio } from "./native";
import type { Handlers, Session } from "./dictation";
import { showToast } from "@/state/store";

type Input = {
  available: boolean;
  request(json: string): Promise<string>;
  start(): Promise<void>;
  stop(): Promise<void>;
  addListener(name: "frame", callback: (frame: { data: string; level: number }) => void): EventSubscription;
  addListener(name: "interrupted", callback: (event: { began: boolean }) => void): EventSubscription;
};

export function tinyModule() {
  const native = (require("expo-modules-core") as typeof import("expo-modules-core")).requireOptionalNativeModule<Input>("BotkinsTinyAsr");
  return native?.available ? native : null;
}

export const bridge: Bridge = async request => JSON.parse(await tinyModule()!.request(JSON.stringify(request)));
let busy = false;
export const tinyRecording = () => busy;

export async function tinyListen(lang: string, handlers: Handlers): Promise<Session | null> {
  const report = (message: string) => handlers.failed ? handlers.failed(message) : showToast(message, "error");
  const android = Platform.OS === "android" ? tinyModule() : null;
  const ios = Platform.OS === "ios" ? duplexAudio() : null;
  const input = android ?? ios;
  if (!input || busy || AppState.currentState === "background") {
    report(packError);
    return null;
  }
  busy = true;
  let closed = false;
  let opening: Promise<void> | undefined;
  let dropped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const subscriptions: { remove(): void }[] = [];
  const cancelled = () => dropped || handlers.cancelled?.() || AppState.currentState === "background";
  const capture = new Capture(bridge, (text, endpoint) => {
    if (cancelled() || closed) return;
    handlers.onText(text, false);
    if (endpoint && text) handlers.endpoint?.();
  }, () => void close(false, packError));

  async function close(finish: boolean, error?: string) {
    if (!finish) dropped = true;
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    subscriptions.forEach(sub => sub.remove());
    handlers.quiet();
    try {
      if (opening) {
        await opening.catch(() => {});
        await input!.stop();
      }
      if (finish && !cancelled()) {
        const text = await capture.finish();
        if (!cancelled()) handlers.onText(text, true);
      } else await capture.cancel();
    } catch {
      await capture.cancel();
      error = packError;
    } finally {
      busy = false;
      if (error) report(error);
      handlers.ended();
    }
  }

  async function missingPack() {
    if (!cancelled()) {
      Alert.alert("Restore TinyASR?", "The language pack is missing or damaged. Download it again in Dictation, then tap the microphone.", [
        { text: "Cancel", style: "cancel" },
        { text: "Open Dictation", onPress: () => router.push("/settings/voice/dictation") },
      ]);
    }
    await close(false, cancelled() ? undefined : packError);
  }

  try {
    const audio = audioModule();
    const granted = (await audio?.getRecordingPermissionsAsync())?.granted;
    if (cancelled()) { await close(false); return null; }
    // Don't hold the recognizer's 15-second input window across a permission sheet.
    // With permission already granted, avoid decompressing both models twice.
    if (!granted && !(await checked(bridge, { op: "check", id: asrId(), lang })).installed) {
      await missingPack();
      return null;
    }
    if (cancelled()) { await close(false); return null; }
    if (!granted && !(await audio?.requestRecordingPermissionsAsync())?.granted) {
      await close(false, "Microphone permission is off.");
      return null;
    }
    if (cancelled()) { await close(false); return null; }
    try {
      await capture.open(lang);
    } catch {
      if ((await checked(bridge, { op: "check", id: asrId(), lang })).installed) throw new Error();
      await missingPack();
      return null;
    }
    if (cancelled()) { await close(false); return null; }
    subscriptions.push(
      AppState.addEventListener("change", state => { if (state === "background") void close(false); }),
      input.addListener("frame", ({ data, level }) => {
        if (closed || cancelled()) return;
        capture.push(data);
        handlers.setLevel(level);
      }),
      input.addListener("interrupted", event => { if (event.began) void close(false, "Recording interrupted."); }),
    );
    opening = android ? android.start() : ios!.start({ inputRate: 16000, outputRate: 24000, turns: true, foregroundOnly: true });
    await opening;
    if (closed || cancelled()) {
      await close(false);
      return null;
    }
    timer = setTimeout(() => void close(true), 100000);
    return { cancel: () => void close(false), stop: () => void close(true) };
  } catch {
    await close(false, packError);
    return null;
  }
}
