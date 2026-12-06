// Usage and diagnostics from the phone (docs/telemetry.md). Plain logic is in telemetryLogic.ts.
//
// The Object ID and this phone's Device ID are random UUIDv4s kept in the keychain (keep.ts), apart from the
// pairing's keys. On by default. Settings › About › "Share usage and diagnostics" turns it off: nothing waiting
// is sent, nothing new is recorded, and each paired computer the person owns is told to stop too (a computer
// switched off by its own environment or config stays off whatever the phone says).
//
// Never blocks anything: events wait in memory, a batch leaves every minute (or at 50), a failure backs off.
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import { AppState, Platform } from "react-native";
import { create } from "zustand";
import { Diagnostics } from "../../modules/botkins-activity/diagnostics";
import { readKept, keep } from "./keep";
import { BATCH_SIZE, batchOf, clampMs, contextFor, errorCode, FLUSH_MS, keptFrom, type Kept, MAX_QUEUE, metricKitEvents, nextBackoff, pushed, TELEMETRY_URL, type TelemetryEvent, uuidFrom } from "./telemetryLogic";

const KEY = "botkins.telemetry";

type State = { loaded: boolean; enabled: boolean; objectId: string; deviceId: string };
export const useTelemetry = create<State>(() => ({ loaded: false, enabled: true, objectId: "", deviceId: "" }));

let kept: Kept | null = null;
let queue: TelemetryEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let sending = false;
let backoff = 0;
let session = "";
// One session is one stretch in the foreground: it starts when the app comes (or starts) in front, and
// session.ended goes once when it leaves. A launch straight into the background starts no session.
let foregroundSince: number | null = AppState.currentState === "active" ? Date.now() : null;

const fresh = () => uuidFrom(Crypto.getRandomBytes(16));

function context() {
  return contextFor({
    os: Platform.OS,
    osVersion: Platform.Version,
    version: Application.nativeApplicationVersion ?? Constants.expoConfig?.version,
    build: Application.nativeBuildVersion,
    tablet: Device.deviceType === Device.DeviceType.TABLET,
    dev: __DEV__,
  });
}

function save() {
  if (kept) void keep(KEY, JSON.stringify(kept)).catch(() => {});
}

/** Reads the ids and the choice. Called once as the app starts; events recorded before it are kept until then. */
export async function startTelemetry(): Promise<void> {
  if (kept) return;
  let text: string | null = null;
  try {
    text = await readKept(KEY);
  } catch {
    // The keychain can't be read yet (a locked phone after a restart): try again on the next launch.
    return;
  }
  kept = keptFrom(text, fresh);
  save();
  session = fresh();
  useTelemetry.setState({ loaded: true, enabled: kept.enabled, objectId: kept.objectId, deviceId: kept.deviceId });
  if (!kept.enabled) queue = [];
  // iOS: MetricKit's crash and hang reports, on with the switch (a crash also keeps the native side subscribed).
  Diagnostics?.setEnabled(kept.enabled);
  drainMetricKit();
  record("app.opened", { coldStart: true });
  AppState.addEventListener("change", (next) => {
    if (next === "active") {
      if (foregroundSince === null) {
        foregroundSince = Date.now();
        session = fresh();
      }
      drainMetricKit();
    } else if (next === "background" && foregroundSince !== null) {
      const foregroundMs = clampMs(Date.now() - foregroundSince);
      foregroundSince = null;
      record("app.backgrounded", { foregroundMs });
      record("session.ended", { durationMs: foregroundMs, foregroundMs });
      void flush();
    }
  });
}

function drainMetricKit() {
  if (!Diagnostics || !kept?.enabled) return;
  try {
    for (const event of metricKitEvents(Diagnostics.drain(), Date.now())) queue = pushed(queue, event);
    schedule();
  } catch {
    // Nothing kept, or a module from an older build.
  }
}

export function record(name: string, p: Record<string, string | number | boolean | undefined> = {}): void {
  if (kept && !kept.enabled) return;
  try {
    const clean: TelemetryEvent["p"] = {};
    for (const [key, value] of Object.entries(p)) if (value !== undefined) clean[key] = value;
    queue = pushed(queue, { name, t: Date.now(), p: clean });
    if (queue.length >= BATCH_SIZE) void flush();
    else schedule();
  } catch {
    // Never a second error.
  }
}

export const feature = (name: string) => record("feature.used", { feature: name });
export const telemetryError = (error: unknown, stage?: string) => record("error", { code: errorCode(error), ...(stage && { stage }) });

function schedule(ms = FLUSH_MS) {
  if (timer || !queue.length) return;
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, Math.max(ms, backoff));
}

async function flush(): Promise<void> {
  if (!kept || sending) return;
  if (timer) clearTimeout(timer);
  timer = null;
  if (!kept.enabled) {
    queue = [];
    return;
  }
  if (!queue.length) return;
  const events = queue.slice(0, BATCH_SIZE);
  queue = queue.slice(events.length);
  sending = true;
  try {
    const response = await fetch(TELEMETRY_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(batchOf(kept, session, context(), events)) });
    if (response.status === 202 || response.ok || response.status === 400 || response.status === 413 || response.status === 415) backoff = 0;
    else throw new Error("retry");
  } catch {
    backoff = nextBackoff(backoff);
    if (kept.enabled) queue = [...events, ...queue].slice(-MAX_QUEUE);
  } finally {
    sending = false;
    if (queue.length) schedule();
  }
}

/** The person's switch. Off drops what waits at once; on starts recording again. */
export function setTelemetryEnabled(on: boolean): void {
  if (!kept) return;
  kept = { ...kept, enabled: on };
  save();
  if (!on) {
    queue = [];
    if (timer) clearTimeout(timer);
    timer = null;
  }
  Diagnostics?.setEnabled(on);
  useTelemetry.setState({ enabled: on });
  if (on) record("telemetry.toggled", { enabled: true });
}

/** An error nothing in the app caught (lastCrash.ts), as a code only. */
export function recordCrash(error: unknown): void {
  record("crash", { kind: "js", reason: errorCode(error) });
}
