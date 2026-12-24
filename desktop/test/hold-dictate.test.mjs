import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_HOLD_KEY,
  HOLD_KEY_CHOICES,
  PERMISSION_PROMPTS,
  SYSTEM_SETTINGS_URLS,
  UNSUPPORTED_PLATFORM_MESSAGE,
  createHoldDictateManager,
  defaultHoldDictate,
  holdKeyChoice,
  MAC_HOLD_MONITOR_SCRIPT,
  holdDictateField,
} from "../desktop/hold-dictate.mjs";
import { holdKeyCodes, holdKeyFrom, holdKeyLabel, readHeldKeys } from "../desktop/hold-keys.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { HERE, splitPreferences } from "../desktop/remotehosts.mjs";
import { LOCAL_ONLY } from "../desktop/owner-calls.mjs";

function makeFakeMacPerms({ accessibility = false, microphone = "not-determined", grantMicOnAsk = false, grantAccOnPrompt = false } = {}) {
  let acc = accessibility;
  let mic = microphone;
  const calls = [];
  return {
    calls,
    setAccessibility(v) { acc = v; },
    setMicrophone(v) { mic = v; },
    isTrustedAccessibilityClient(prompt) {
      calls.push({ op: "accessibility", prompt: !!prompt });
      if (prompt && grantAccOnPrompt) acc = true;
      return acc;
    },
    getMediaAccessStatus(media) {
      calls.push({ op: "mediaStatus", media });
      return mic;
    },
    async askForMediaAccess(media) {
      calls.push({ op: "askMedia", media });
      if (grantMicOnAsk) mic = "granted";
      return mic === "granted";
    },
  };
}

function makeFakeMonitorSpawner() {
  const spawns = [];
  const spawnMonitor = (choice, handlers) => {
    const entry = { choice, handlers, stopped: false };
    spawns.push(entry);
    return {
      stop() {
        entry.stopped = true;
      },
    };
  };
  return { spawns, spawnMonitor };
}

test("hold-to-dictate is off by default and validates all supported hold keys", () => {
  assert.deepEqual(defaultHoldDictate(), { enabled: false, key: "right-option" });
  assert.equal(DEFAULT_HOLD_KEY, "right-option");
  for (const choice of HOLD_KEY_CHOICES) {
    assert.deepEqual(holdDictateField({ enabled: true, key: choice.id }), { enabled: true, key: choice.id });
  }
  // Legacy holdKey alias in stored JSON normalizes to key without losing the user's choice.
  assert.deepEqual(holdDictateField({ enabled: true, holdKey: "fn" }), { enabled: true, key: "fn" });
  assert.throws(() => holdDictateField({ enabled: true, key: "spacebar" }), /supported hold keys/i);
  assert.throws(() => holdDictateField({ unknown: true }), /unknown/i);
});

test("non-macOS platforms degrade gracefully without calling any macOS APIs", async () => {
  const perms = makeFakeMacPerms({ accessibility: true, microphone: "granted" });
  const { spawns, spawnMonitor } = makeFakeMonitorSpawner();
  const mgr = createHoldDictateManager({
    platform: "linux",
    systemPreferences: perms,
    spawnMonitor,
  });

  const initial = mgr.status();
  assert.equal(initial.supported, false);
  assert.equal(initial.enabled, false);
  assert.equal(initial.unsupportedReason, UNSUPPORTED_PLATFORM_MESSAGE);
  assert.deepEqual(initial.permissions, { accessibility: "unsupported", microphone: "unsupported" });

  const enableRes = mgr.apply({ enabled: true, key: "right-option" });
  assert.equal(enableRes.ok, false);
  assert.equal(enableRes.unsupported, true);
  assert.equal(enableRes.error, UNSUPPORTED_PLATFORM_MESSAGE);
  assert.equal(perms.calls.length, 0);
  assert.equal(spawns.length, 0);

  const reqRes = await mgr.requestPermission("microphone");
  assert.equal(reqRes.ok, false);
  assert.equal(reqRes.status, "unsupported");
  assert.equal(perms.calls.length, 0);
  mgr.dispose();
});

test("macOS permission checks never trigger OS prompt loops and expose plain-word prompts + System Settings URLs", async () => {
  const perms = makeFakeMacPerms({ accessibility: false, microphone: "denied" });
  const { spawns, spawnMonitor } = makeFakeMonitorSpawner();
  const mgr = createHoldDictateManager({
    platform: "darwin",
    systemPreferences: perms,
    spawnMonitor,
  });

  const res = mgr.apply({ enabled: true, key: "right-option" });
  assert.equal(res.ok, false);
  assert.deepEqual(res.missingPermissions, ["accessibility", "microphone"]);
  assert.equal(spawns.length, 0);
  // Checking Accessibility must ALWAYS pass prompt=false so enabling never spawns a macOS dialog loop.
  assert.ok(perms.calls.filter((c) => c.op === "accessibility").every((c) => c.prompt === false));

  const st = mgr.status();
  assert.equal(st.prompts.accessibility.title, PERMISSION_PROMPTS.accessibility.title);
  assert.ok(st.prompts.accessibility.body.length > 20);
  assert.equal(st.prompts.accessibility.settingsUrl, SYSTEM_SETTINGS_URLS.accessibility);
  assert.equal(st.prompts.microphone.settingsUrl, SYSTEM_SETTINGS_URLS.microphone);

  // Denied microphone must NOT call askForMediaAccess again (prevents prompt loops); guides to System Settings.
  const micReq = await mgr.requestPermission("microphone");
  assert.equal(micReq.ok, false);
  assert.equal(micReq.needsSettings, true);
  assert.equal(perms.calls.some((c) => c.op === "askMedia"), false);
  mgr.dispose();
});

test("macOS arms key-down/key-up monitor once permissions are granted, handles hold/release, key change, conflict, and quit", async () => {
  const perms = makeFakeMacPerms({ accessibility: true, microphone: "not-determined", grantMicOnAsk: true });
  const { spawns, spawnMonitor } = makeFakeMonitorSpawner();
  const events = [];
  const errors = [];
  const inserted = [];

  const mgr = createHoldDictateManager({
    platform: "darwin",
    systemPreferences: perms,
    spawnMonitor,
    getQuickChatConfig: () => ({ enabled: true, shortcut: "Alt+Space" }),
    insertText: async (text) => {
      inserted.push(text);
      return { ok: true, inserted: true, chars: text.length };
    },
    onKeyDown: (info) => events.push({ type: "down", key: info.key }),
    onKeyUp: (info) => events.push({ type: "up", key: info.key }),
    onError: (msg) => errors.push(msg),
  });

  // Option+Space conflicts with Quick Chat when Quick Chat uses Alt+Space.
  const conflictRes = mgr.apply({ enabled: true, key: "option-space" });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict, true);
  assert.match(conflictRes.error, /Quick Chat/i);
  assert.equal(spawns.length, 0);

  // Microphone not yet granted -> not armed yet.
  const pendingRes = mgr.apply({ enabled: true, key: "right-option" });
  assert.equal(pendingRes.ok, false);
  assert.deepEqual(pendingRes.missingPermissions, ["microphone"]);
  assert.equal(spawns.length, 0);

  // User grants microphone -> requestPermission auto-arms the monitor.
  const grantRes = await mgr.requestPermission("microphone");
  assert.equal(grantRes.ok, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].choice.id, "right-option");

  // Simulate monitor ready -> down -> up -> transcript insertion.
  spawns[0].handlers.onReady();
  assert.equal(mgr.status().armed, true);
  spawns[0].handlers.onDown();
  assert.equal(mgr.status().active, true);
  spawns[0].handlers.onUp();
  assert.equal(mgr.status().active, false);
  assert.deepEqual(events, [
    { type: "down", key: "right-option" },
    { type: "up", key: "right-option" },
  ]);

  const delivery = await mgr.deliverTranscript("Hello world");
  assert.deepEqual(delivery, { ok: true, inserted: true, chars: 11 });
  assert.deepEqual(inserted, ["Hello world"]);

  // Switching hold key stops the old monitor and spawns the new one.
  const switchRes = mgr.apply({ enabled: true, key: "left-option" });
  assert.equal(switchRes.ok, true);
  assert.equal(spawns[0].stopped, true);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].choice.id, "left-option");
  spawns[1].handlers.onReady();

  // Revoking Accessibility mid-session stops the monitor and surfaces an error cleanly instead of crashing.
  perms.setAccessibility(false);
  spawns[1].handlers.onDown();
  assert.equal(spawns[1].stopped, true);
  assert.equal(mgr.status().armed, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Accessibility/i);

  // Transcript delivery while Accessibility is revoked is refused cleanly.
  const blockedDelivery = await mgr.deliverTranscript("Should not insert");
  assert.equal(blockedDelivery.ok, false);
  assert.equal(blockedDelivery.inserted, false);
  assert.equal(blockedDelivery.permission, "accessibility");

  // Re-grant, re-arm, then dispose on quit cleans up the monitor.
  perms.setAccessibility(true);
  assert.equal(mgr.apply({ enabled: true, key: "left-option" }).ok, true);
  assert.equal(spawns.length, 3);
  mgr.dispose();
  assert.equal(spawns[2].stopped, true);
  assert.equal(mgr.status().armed, false);
});

test("holdDictate setting defaults off in preferences and stays computer-local", () => {
  assert.deepEqual(defaultSettings.holdDictate, { enabled: false, key: "right-option" });
  const updated = changeSettings({ ...defaultSettings }, { holdDictate: { enabled: true, key: "fn" } });
  assert.deepEqual(updated.holdDictate, { enabled: true, key: "fn" });
  assert.throws(() => changeSettings({ ...defaultSettings }, { holdDictate: { enabled: true, key: "invalid-key" } }));
  const split = splitPreferences({ holdDictate: { enabled: true, key: "fn" } });
  assert.deepEqual(split.own, { holdDictate: { enabled: true, key: "fn" } });
  assert.equal(split.theirs, null);
  assert.equal(HERE.has("holdDictateStatus"), true);
  assert.equal(HERE.has("holdDictateRequestPermission"), true);
  assert.equal(HERE.has("holdDictateOpenPermissionSettings"), true);
  assert.equal(HERE.has("holdDictateComplete"), true);
  assert.equal(HERE.has("holdDictatePhase"), true);
  assert.equal(Object.hasOwn(LOCAL_ONLY, "onHoldDictateEvent"), true);
  assert.equal(Object.hasOwn(LOCAL_ONLY, "onHoldDictateStatus"), true);
});

const { createDictationCaptureController } = await import("../src/dictationCaptureController.ts");

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCaptureHarness(overrides = {}) {
  const calls = {
    beginDictation: [],
    endDictation: [],
    transcribe: [],
    holdDictatePhase: [],
    holdDictateComplete: [],
    recorderStart: 0,
    recorderStop: 0,
    recorderCancel: 0,
    toSttWav: 0,
  };
  let ui = { starting: false, recording: false, busy: false, note: "", errorText: "" };
  const deps = {
    async voiceSettings() {
      return {
        stt: { provider: "openai", language: "en" },
        providers: { local: { available: false, models: [] } },
      };
    },
    async snapshot() {
      return { remote: { selection: 7 } };
    },
    async beginDictation(options) {
      calls.beginDictation.push(options);
      return { handle: `handle-${calls.beginDictation.length}` };
    },
    async endDictation(handle) {
      calls.endDictation.push(handle);
    },
    async transcribe(bytes, format, language, opts) {
      calls.transcribe.push({ bytes, format, language, opts });
      return { text: "hello world" };
    },
    async holdDictatePhase(phase) {
      calls.holdDictatePhase.push(phase);
    },
    async holdDictateComplete(payload) {
      calls.holdDictateComplete.push(payload);
      return { ok: true };
    },
    createRecorder() {
      return {
        async start() {
          calls.recorderStart += 1;
        },
        async stop() {
          calls.recorderStop += 1;
          return { bytes: new Uint8Array([1, 2, 3]), format: "webm" };
        },
        cancel() {
          calls.recorderCancel += 1;
        },
      };
    },
    async toSttWav(bytes) {
      calls.toSttWav += 1;
      return bytes;
    },
    formatError(error, fallback) {
      return error instanceof Error ? error.message : String(fallback ?? error);
    },
    onState(patch) {
      ui = { ...ui, ...patch };
    },
    ...overrides,
  };
  return {
    controller: createDictationCaptureController(deps),
    calls,
    getUi: () => ui,
  };
}

test("dictation capture passes selection from start event and falls back to snapshot selection", async () => {
  const withEventSel = makeCaptureHarness();
  await withEventSel.controller.start(42);
  assert.deepEqual(withEventSel.calls.beginDictation, [{ provider: "openai", selection: 42 }]);
  await withEventSel.controller.stop();
  assert.equal(withEventSel.calls.transcribe.length, 1);
  assert.equal(withEventSel.calls.transcribe[0].opts.handle, "handle-1");
  assert.deepEqual(withEventSel.calls.holdDictateComplete, [{ text: "hello world" }]);

  const fallbackSel = makeCaptureHarness({
    async snapshot() {
      return { remote: { selection: 9 } };
    },
  });
  await fallbackSel.controller.start();
  assert.deepEqual(fallbackSel.calls.beginDictation, [{ provider: "openai", selection: 9 }]);
  await fallbackSel.controller.stop();
  assert.deepEqual(fallbackSel.calls.holdDictateComplete, [{ text: "hello world" }]);
});

test("short hold released while recorder is starting still stops and transcribes cleanly", async () => {
  const startGate = makeDeferred();
  const harness = makeCaptureHarness({
    createRecorder() {
      return {
        async start() {
          harness.calls.recorderStart += 1;
          await startGate.promise;
        },
        async stop() {
          harness.calls.recorderStop += 1;
          return { bytes: new Uint8Array([9, 8]), format: "webm" };
        },
        cancel() {
          harness.calls.recorderCancel += 1;
        },
      };
    },
  });

  const startPromise = harness.controller.start(3);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(harness.calls.recorderStart, 1);
  assert.equal(harness.calls.recorderStop, 0);

  // Release the hold key before rec.start() resolves.
  await harness.controller.stop();
  assert.equal(harness.calls.recorderStop, 0);

  // Now rec.start() resolves; the pending stop must immediately stop and transcribe.
  startGate.resolve();
  await startPromise;

  assert.equal(harness.calls.recorderStop, 1);
  assert.equal(harness.calls.transcribe.length, 1);
  assert.deepEqual(harness.calls.holdDictateComplete, [{ text: "hello world" }]);
  assert.equal(harness.getUi().recording, false);
  assert.equal(harness.getUi().busy, false);
});

test("dictation capture releases beginDictation handle on rec.start, stop, toSttWav, transcribe, and mid-start cancel", async () => {
  // 1. rec.start() throws after beginDictation succeeded.
  const recStartFail = makeCaptureHarness({
    createRecorder() {
      return {
        async start() {
          throw new Error("Permission denied");
        },
        async stop() {
          return { bytes: new Uint8Array(), format: "webm" };
        },
        cancel() {},
      };
    },
  });
  await recStartFail.controller.start(1);
  assert.deepEqual(recStartFail.calls.endDictation, ["handle-1"]);
  assert.equal(recStartFail.calls.holdDictateComplete.length, 1);
  assert.ok(recStartFail.calls.holdDictateComplete[0].error);

  // 2. recorder.stop() throws.
  const stopFail = makeCaptureHarness({
    createRecorder() {
      return {
        async start() {},
        async stop() {
          throw new Error("Recorder stopped unexpectedly");
        },
        cancel() {},
      };
    },
  });
  await stopFail.controller.start(1);
  await stopFail.controller.stop();
  assert.deepEqual(stopFail.calls.endDictation, ["handle-1"]);
  assert.ok(stopFail.calls.holdDictateComplete[0].error);

  // 3. toSttWav() throws on local STT.
  const wavFail = makeCaptureHarness({
    async voiceSettings() {
      return {
        stt: { provider: "local", language: "en" },
        providers: { local: { available: true, models: [{ kind: "stt", installed: true }] } },
      };
    },
    async toSttWav() {
      throw new Error("WAV conversion failed");
    },
  });
  await wavFail.controller.start(1);
  await wavFail.controller.stop();
  assert.deepEqual(wavFail.calls.endDictation, ["handle-1"]);
  assert.ok(wavFail.calls.holdDictateComplete[0].error);

  // 4. api.transcribe() throws.
  const transcribeFail = makeCaptureHarness({
    async transcribe() {
      throw new Error("STT backend unavailable");
    },
  });
  await transcribeFail.controller.start(1);
  await transcribeFail.controller.stop();
  assert.deepEqual(transcribeFail.calls.endDictation, ["handle-1"]);
  assert.ok(transcribeFail.calls.holdDictateComplete[0].error);

  // 5. cancel() during rec.start() cancels the recorder and releases the handle.
  const cancelGate = makeDeferred();
  const midCancel = makeCaptureHarness({
    createRecorder() {
      return {
        async start() {
          midCancel.calls.recorderStart += 1;
          await cancelGate.promise;
        },
        async stop() {
          midCancel.calls.recorderStop += 1;
          return { bytes: new Uint8Array(), format: "webm" };
        },
        cancel() {
          midCancel.calls.recorderCancel += 1;
        },
      };
    },
  });
  const pendingStart = midCancel.controller.start(5);
  await new Promise((r) => setTimeout(r, 10));
  midCancel.controller.cancel();
  cancelGate.resolve();
  await pendingStart;
  assert.equal(midCancel.calls.recorderCancel, 1);
  assert.deepEqual(midCancel.calls.endDictation, ["handle-1"]);
  assert.equal(midCancel.calls.recorderStop, 0);
});

test("holdDictateManager.apply returns synchronously rather than a Promise", () => {
  const perms = makeFakeMacPerms({ accessibility: true, microphone: "granted" });
  let readyHandler = null;
  const mgr = createHoldDictateManager({
    platform: "darwin",
    systemPreferences: perms,
    spawnMonitor: (_choice, handlers) => {
      readyHandler = handlers.onReady;
      return { stop() {} };
    },
    insertText: async () => ({ ok: true, inserted: true, chars: 0 }),
  });
  const res = mgr.apply({ enabled: true, key: "right-option" });
  assert.equal(typeof res.then, "undefined");
  assert.equal(res.ok, true);
  readyHandler();
  assert.equal(mgr.status().armed, true);
  mgr.dispose();
});


test("the person can set their own hold key or combination", () => {
  assert.equal(holdKeyFrom(["KeyD", "AltLeft"]), "keys:58+2");
  assert.equal(holdKeyLabel("keys:58+2"), "Left Option + D");
  assert.equal(holdKeyFrom(["MetaRight", "ShiftRight"]), "keys:60+54");
  assert.equal(holdKeyFrom(["F18"]), "keys:79");
  for (const no of [["KeyD"], ["ShiftLeft", "KeyD"], ["Space"], ["AltLeft", "KeyD", "KeyE"], ["Escape"], []]) assert.equal(holdKeyFrom(no), null, no.join("+"));
  for (const no of ["keys:", "keys:999", "keys:2", "keys:58+2;x", 7, null]) assert.equal(holdKeyCodes(no), null, String(no));
  const saved = holdDictateField({ enabled: true, key: "keys:2+58" });
  assert.deepEqual(saved, { enabled: true, key: "keys:58+2" });
  assert.deepEqual(holdDictateField(undefined, saved), saved, "it is still there after a restart");
  assert.deepEqual(holdKeyChoice("keys:58+2").keyCodes, [58, 2]);
  assert.throws(() => holdDictateField({ key: "keys:2" }), /Use Control, Option/);
  assert.deepEqual([readHeldKeys(["AltLeft", "KeyD"]).label, readHeldKeys(["AltLeft", "KeyD"]).key], ["Left Option + D", "keys:58+2"]);
  assert.equal(readHeldKeys(["toString"]).key, null);
  assert.equal(readHeldKeys("x").key, null);
});

// Runs the listener's own script against a made-up keyboard. As on macOS, the key state names a right modifier
// by its left twin, and only the flags know the side.
function listen(keyCodes, moments) {
  const lines = [];
  let at = 0;
  const now = () => moments.findLast((m) => m.at <= at) ?? { flags: 0, keys: [] };
  const stop = new Error("over");
  const $ = {
    NSUTF8StringEncoding: 4,
    NSFileHandle: { fileHandleWithStandardOutput: { writeData: (line) => lines.push(line.trim()) } },
    NSString: { stringWithString: (text) => ({ dataUsingEncoding: () => text }) },
    AXIsProcessTrusted: () => true,
    CGEventSourceFlagsState: () => now().flags,
    CGEventSourceKeyState: (_, code) => (now().keys ?? []).includes(code),
    NSThread: { sleepForTimeInterval(s) { at += s * 1000; if (at > 3000) throw stop; } },
  };
  const run = new Function("ObjC", "$", "Date", MAC_HOLD_MONITOR_SCRIPT + "\nreturn run;")({ import() {} }, $, { now: () => at + 1 });
  assert.throws(() => run([JSON.stringify({ keyCodes, altKeyCodes: null })]), stop);
  return lines;
}

test("the listener hears the right-hand keys, which macOS reports as the left ones", () => {
  const held = (flags, keys, until = 900) => [{ at: 200, flags, keys }, { at: until, flags: 0, keys: [] }];
  const right = held(0x80040, [58]);
  assert.deepEqual(listen([61], right), ["ready", "down", "up"]);
  assert.deepEqual(listen([58], right), ["ready"], "right is not left");
  assert.deepEqual(listen([61], held(0x80020, [58])), ["ready"]);
  assert.deepEqual(listen([62], held(0x42000, [59])), ["ready", "down", "up"]);
  assert.deepEqual(listen([54], held(0x100010, [55])), ["ready", "down", "up"]);
  assert.deepEqual(listen([61], held(0x80000, [58])), ["ready", "down", "up"], "a keyboard that names no side");
  assert.deepEqual(listen([61], held(0x80040, [58], 260)), ["ready"], "a tap starts nothing");
  assert.deepEqual(listen([58, 2], held(0x80020, [58, 2])), ["ready", "down", "up"]);
  assert.deepEqual(listen([58, 2], held(0x80020, [58])), ["ready"]);
  const flicker = [{ at: 200, flags: 0x80040 }, { at: 500, flags: 0 }, { at: 540, flags: 0x80040 }, { at: 900, flags: 0 }];
  assert.deepEqual(listen([61], flicker), ["ready", "down", "up"]);
});

test("setting a new key pauses the old one", () => {
  const { spawns, spawnMonitor } = makeFakeMonitorSpawner();
  const seen = [];
  const mgr = createHoldDictateManager({ platform: "darwin", systemPreferences: makeFakeMacPerms({ accessibility: true, microphone: "granted" }), spawnMonitor, onKeyDown: () => seen.push("down") });
  mgr.apply({ enabled: true, key: "right-option" });
  spawns[0].handlers.onReady();
  mgr.pause(true);
  spawns[0].handlers.onDown();
  assert.deepEqual(seen, []);
  mgr.pause(false);
  spawns[0].handlers.onDown();
  assert.deepEqual(seen, ["down"]);
  mgr.dispose();
});
