// Background live voice & floating Picture-in-Picture (PiP) avatar tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { VoicePiPAction, VoicePiPStartOptions, VoicePiPUpdateOptions } from "../modules/botkins-audio";
import {
  createVoicePiPBridge,
  DEFAULT_PIP_COLORS,
  resolveBotPiPColors,
  type VoicePiPLike,
} from "../src/features/voice/pip";
import { createBackgroundController } from "../src/state/backgroundRelay";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

class FakeVoicePiP implements VoicePiPLike {
  supported = true;
  starts: VoicePiPStartOptions[] = [];
  updates: VoicePiPUpdateOptions[] = [];
  stops = 0;
  listeners = new Set<(event: VoicePiPAction) => void>();

  isSupported() {
    return this.supported;
  }
  start(options: VoicePiPStartOptions) {
    this.starts.push(options);
  }
  update(options: VoicePiPUpdateOptions) {
    this.updates.push(options);
  }
  stop() {
    this.stops++;
  }
  addListener(_name: "action", listener: (event: VoicePiPAction) => void) {
    this.listeners.add(listener);
    return { remove: () => this.listeners.delete(listener) };
  }
  emit(event: VoicePiPAction) {
    for (const listener of [...this.listeners]) listener(event);
  }
}

// ---- resolveBotPiPColors

test("resolveBotPiPColors prefers custom look.colors and normalizes hex values", () => {
  assert.deepEqual(
    resolveBotPiPColors({ palette: "honey", colors: ["#abc", "#112233", "445566", "#778899"] }),
    ["#aabbcc", "#112233", "#445566", "#778899"],
  );
});

test("resolveBotPiPColors resolves named kit and template palettes", () => {
  assert.deepEqual(resolveBotPiPColors({ palette: "tidepool" }), [
    "#518477",
    "#dfad58",
    "#f6e7c7",
    "#303b30",
  ]);
  assert.deepEqual(resolveBotPiPColors({ palette: "FIG" }), [
    "#946079",
    "#b99655",
    "#f7e1cf",
    "#482d39",
  ]);
  assert.deepEqual(resolveBotPiPColors({ palette: "midnight" }), [
    "#3e4f86",
    "#e0b354",
    "#e8ecf6",
    "#151a2e",
  ]);
});

test("resolveBotPiPColors uses head own colors for original palette and falls back cleanly", () => {
  const headOwn = ["#123456", "#654321", "#fedcba", "#101010"];
  assert.deepEqual(resolveBotPiPColors({ palette: "original" }, headOwn), headOwn);
  assert.deepEqual(resolveBotPiPColors({ palette: "unknown", colors: ["bad"] }, headOwn), headOwn);
  assert.deepEqual(resolveBotPiPColors(undefined, undefined), DEFAULT_PIP_COLORS);
});

// ---- createVoicePiPBridge

test("createVoicePiPBridge starts, updates, throttles audio levels, and stops cleanly", () => {
  const native = new FakeVoicePiP();
  let clock = 1000;
  let toggles = 0;
  let closes = 0;
  let restores = 0;

  const bridge = createVoicePiPBridge({
    native,
    name: "Alfie",
    dark: true,
    colors: ["#c75e35", "#788449", "#ffe5b7", "#502e1e"],
    onToggleMute: () => { toggles++; },
    onClose: () => { closes++; },
    onRestore: () => { restores++; },
    levelThrottleMs: 80,
    now: () => clock,
  });

  bridge.start({ status: "connecting", muted: false });
  assert.equal(bridge.active, true);
  assert.equal(native.starts.length, 1);
  assert.deepEqual(native.starts[0], {
    name: "Alfie",
    status: "connecting",
    muted: false,
    dark: true,
    colors: ["#c75e35", "#788449", "#ffe5b7", "#502e1e"],
  });

  native.emit({ type: "started" });
  // Status change flushes immediately even inside the throttle window.
  clock += 10;
  bridge.update({ status: "listening", muted: false, level: 0.25 });
  assert.equal(native.updates.length, 1);
  assert.deepEqual(native.updates[0], { status: "listening", muted: false, level: 0.25 });

  // Rapid level-only update inside throttle window is skipped.
  clock += 30;
  bridge.update({ status: "listening", muted: false, level: 0.6 });
  assert.equal(native.updates.length, 1);

  // Level update after throttle window is forwarded and clamped.
  clock += 60;
  bridge.update({ status: "listening", muted: false, level: 1.5 });
  assert.equal(native.updates.length, 2);
  assert.deepEqual(native.updates[1], { status: "listening", muted: false, level: 1 });

  // Mute change flushes immediately even inside the throttle window.
  clock += 5;
  bridge.update({ status: "listening", muted: true, level: 0 });
  assert.equal(native.updates.length, 3);
  assert.deepEqual(native.updates[2], { status: "listening", muted: true, level: 0 });

  // Native PiP controls: toggleMute toggles mute, restored keeps call alive, closed ends call.
  native.emit({ type: "toggleMute", muted: false });
  assert.equal(toggles, 1);
  assert.equal(closes, 0);

  native.emit({ type: "restored" });
  assert.equal(restores, 1);
  assert.equal(closes, 0);
  assert.equal(bridge.active, true, "restoring the app keeps PiP bridge active until call ends");

  native.emit({ type: "closed" });
  assert.equal(closes, 1);

  // Stopping cleans up listener and is idempotent.
  bridge.stop();
  bridge.stop();
  assert.equal(bridge.active, false);
  assert.equal(native.stops, 1);
  assert.equal(native.listeners.size, 0);

  // Events after stop are ignored.
  native.emit({ type: "toggleMute" });
  native.emit({ type: "closed" });
  assert.equal(toggles, 1);
  assert.equal(closes, 1);
});

test("createVoicePiPBridge stops automatically when session status reaches ended", () => {
  const native = new FakeVoicePiP();
  const bridge = createVoicePiPBridge({
    native,
    name: "Alfie",
    dark: false,
    colors: DEFAULT_PIP_COLORS,
    onToggleMute() {},
    onClose() {},
  });

  bridge.start({ status: "listening", muted: false });
  assert.equal(bridge.active, true);

  bridge.update({ status: "ended", muted: false, level: 0 });
  assert.equal(bridge.active, false);
  assert.equal(native.stops, 1);
});

test("createVoicePiPBridge is a safe no-op when unsupported or native module is absent", () => {
  const unsupported = new FakeVoicePiP();
  unsupported.supported = false;

  const b1 = createVoicePiPBridge({
    native: unsupported,
    name: "Alfie",
    dark: false,
    colors: DEFAULT_PIP_COLORS,
    onToggleMute() {},
    onClose() {},
  });
  b1.start({ status: "connecting", muted: false });
  b1.update({ status: "listening", muted: false, level: 0.5 });
  b1.stop();
  assert.equal(b1.active, false);
  assert.equal(unsupported.starts.length, 0);
  assert.equal(unsupported.updates.length, 0);
  assert.equal(unsupported.stops, 0);

  const b2 = createVoicePiPBridge({
    native: null,
    name: "Alfie",
    dark: false,
    colors: DEFAULT_PIP_COLORS,
    onToggleMute() {},
    onClose() {},
  });
  b2.start({ status: "connecting", muted: false });
  b2.stop();
  assert.equal(b2.active, false);
});

// ---- Background voice hold & config invariants

test("background voice hold keeps link awake across background transitions until released", () => {
  let sleeps = 0;
  let scheduled: (() => void) | null = null;
  const ctrl = createBackgroundController({
    graceMs: 3000,
    onSleep: () => { sleeps++; },
    onWake() {},
    setTimeout: ((fn: () => void) => {
      scheduled = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: (() => { scheduled = null; }) as typeof clearTimeout,
  });

  const releaseVoice = ctrl.hold("voice");
  ctrl.setAppState("background");
  assert.equal(ctrl.sleeping, false);
  assert.equal(scheduled, null, "voice hold prevents scheduling background sleep");

  releaseVoice();
  assert.ok(scheduled, "releasing voice hold while backgrounded schedules grace sleep");
  scheduled!();
  assert.equal(sleeps, 1);
  assert.equal(ctrl.sleeping, true);
});

test("useLiveSession has no 30-second background hangup timeout and app config enables background audio/PiP", () => {
  const mobileRoot = resolve(import.meta.dirname, "..");
  const useLiveSessionSrc = readFileSync(resolve(mobileRoot, "src/features/voice/useLiveSession.ts"), "utf8");
  const appConfigSrc = readFileSync(resolve(mobileRoot, "app.config.ts"), "utf8");
  const ttsSrc = readFileSync(resolve(mobileRoot, "src/features/voice/tts.ts"), "utf8");

  assert.equal(useLiveSessionSrc.includes("BACKGROUND_LIMIT"), false, "30s background timeout must be removed");
  assert.ok(useLiveSessionSrc.includes("createVoicePiPBridge"), "useLiveSession wires the PiP bridge");
  assert.ok(appConfigSrc.includes("enableBackgroundRecording: true"), "expo-audio enables background recording");
  assert.ok(appConfigSrc.includes("./plugins/withBackgroundVoice.js"), "app.config registers Android background voice plugin");
  assert.ok(ttsSrc.includes("shouldPlayInBackground: true"), "Read Aloud enables background playback");
});

test("withBackgroundVoice Android plugin configures PiP activity flags and microphone foreground service idempotently", () => {
  const { patchAndroidManifest } = require("../plugins/withBackgroundVoice.js") as {
    patchAndroidManifest(manifest: Record<string, unknown>): Record<string, unknown>;
  };

  const manifest = {
    manifest: {
      $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
      "uses-permission": [],
      application: [
        {
          $: { "android:name": ".MainApplication" },
          activity: [
            {
              $: {
                "android:name": ".MainActivity",
                "android:configChanges": "keyboard|keyboardHidden|orientation|screenSize",
              },
            },
          ],
          service: [],
        },
      ],
    },
  };

  patchAndroidManifest(manifest);
  patchAndroidManifest(manifest); // idempotent on second run

  const root = manifest.manifest as {
    "uses-permission": { $: Record<string, string> }[];
    application: {
      activity: { $: Record<string, string> }[];
      service: { $: Record<string, string> }[];
    }[];
  };

  const perms = root["uses-permission"].map((p) => p.$["android:name"]);
  assert.deepEqual(perms, [
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_MICROPHONE",
  ]);

  const activity = root.application[0]!.activity[0]!.$;
  assert.equal(activity["android:supportsPictureInPicture"], "true");
  const configParts = new Set((activity["android:configChanges"] ?? "").split("|"));
  for (const needed of ["screenSize", "smallestScreenSize", "screenLayout", "orientation"]) {
    assert.ok(configParts.has(needed), `missing configChanges token: ${needed}`);
  }

  assert.equal(root.application[0]!.service.length, 1);
  assert.deepEqual(root.application[0]!.service[0]!.$, {
    "android:name": "app.botkins.audio.BotkinsVoiceService",
    "android:exported": "false",
    "android:foregroundServiceType": "microphone",
  });
});

test("createVoicePiPBridge forwards eyeStyle when specified", () => {
  const native = new FakeVoicePiP();
  const bridge = createVoicePiPBridge({
    native,
    name: "Alfie",
    dark: true,
    colors: DEFAULT_PIP_COLORS,
    eyeStyle: "curious",
    onToggleMute() {},
    onClose() {},
  });

  bridge.start({ status: "listening", muted: false });
  assert.equal(native.starts.length, 1);
  assert.equal(native.starts[0]!.eyeStyle, "curious");
  bridge.stop();
});

test("iOS Voice PiP renders Retina vector buffers and responds to PiP render-size transitions", () => {
  const mobileRoot = resolve(import.meta.dirname, "..");
  const swiftSrc = readFileSync(
    resolve(mobileRoot, "modules/botkins-audio/ios/BotkinsVoicePiPModule.swift"),
    "utf8",
  );

  assert.equal(
    swiftSrc.includes("private static let frameSize = 360"),
    false,
    "iOS PiP must not hardcode a 360px raster buffer",
  );
  assert.ok(swiftSrc.includes("private static let minFrameSize = 720"), "PiP minimum buffer must be at least 720px");
  assert.ok(swiftSrc.includes("private static let maxFrameSize = 1440"), "PiP max buffer must support Retina expansion up to 1440px");
  assert.ok(swiftSrc.includes("displayLayer.contentsScale = screenScale"), "displayLayer must match screen scale");
  assert.ok(swiftSrc.includes("ctx.scaleBy(x: vectorScale, y: -vectorScale)"), "vector drawing must scale cleanly into the Retina pixel buffer");
  assert.ok(swiftSrc.includes("ctx.setFlatness(0.25)"), "Bezier flatness should be tuned for crisp Retina curves");
  assert.ok(
    swiftSrc.includes("didTransitionToRenderSize newRenderSize: CMVideoDimensions") &&
      swiftSrc.includes("self.pixelSize = nextSize"),
    "didTransitionToRenderSize must resize the CVPixelBufferPool when the PiP window resizes",
  );
  assert.ok(swiftSrc.includes("@Field var eyeStyle: String"), "PiPStartOptions must accept eyeStyle");
});


test("only visible PiP needs ongoing meter updates, including after restoring and re-entering", () => {
  const native = new FakeVoicePiP();
  let clock = 0;
  const bridge = createVoicePiPBridge({
    native, name: "Alfie", dark: false, colors: DEFAULT_PIP_COLORS,
    now: () => clock, onToggleMute() {}, onClose() {},
  });
  const level = (level: number) => {
    clock += 100;
    bridge.update({ status: "listening", level, muted: false });
  };
  bridge.start({ status: "listening", muted: false });
  level(0.25);
  level(0.6);
  assert.equal(native.updates.length, 0);
  native.emit({ type: "started" });
  level(0.7);
  assert.equal(native.updates.at(-1)?.level, 0.7);
  native.emit({ type: "restored" });
  const sent = native.updates.length;
  level(0.1);
  level(0.3);
  assert.equal(native.updates.length, sent);
  bridge.update({ status: "listening", muted: true, level: 0 });
  assert.equal(native.updates.at(-1)?.muted, true);
  native.emit({ type: "started" });
  level(0.5);
  assert.equal(native.updates.at(-1)?.level, 0.5);
  bridge.stop();
});
