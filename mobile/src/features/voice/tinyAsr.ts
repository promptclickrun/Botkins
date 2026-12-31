import { AppState, Platform } from "react-native";
import type { EventSubscription } from "expo-modules-core";
import { Capture, type Bridge, packError } from "../../../../desktop/src/shared/tinyAsr";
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

  try {
    const permission = await audioModule()?.requestRecordingPermissionsAsync();
    if (!permission?.granted || cancelled()) {
      await close(false, permission?.granted ? undefined : "Microphone permission is off.");
      return null;
    }
    await capture.open(lang);
    if (cancelled()) {
      await close(false);
      return null;
    }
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
