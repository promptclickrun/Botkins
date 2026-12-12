// The phone and desktop run the same provider and lifecycle cases.
import "../../desktop/test/inbox-weather.test.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { mount, phoneModule } from "./render-phone";

test("phone weather is a separate opt-in, uses one low-accuracy fix and cancels when the app leaves the foreground", async () => {
  let saved: string | null = null;
  let change: (() => void) | undefined;
  let prompts = 0, reads = 0, stops = 0;
  let granted = true; // Existing Device access must not opt the phone into weather.
  let signal: AbortSignal | undefined;
  const AppState = {
    currentState: "active",
    addEventListener(_name: string, fn: () => void) { change = fn; return { remove() { change = undefined; } }; },
  };
  const Location = {
    Accuracy: { Lowest: 1 },
    getForegroundPermissionsAsync: async () => ({ granted, status: granted ? "granted" : "denied", canAskAgain: false }),
    hasServicesEnabledAsync: async () => true,
    watchPositionAsync: async (options, emit) => {
      reads++;
      assert.equal(options.accuracy, 1);
      assert.equal(options.mayShowUserSettingsDialog, false);
      emit({ coords: { latitude: 51.51876, longitude: -0.11345 }, timestamp: Date.now() });
      return { remove() { stops++; } };
    },
  };
  const { useInboxWeather } = phoneModule("../src/features/home/useInboxWeather", {
    "react-native": { AppState, Alert: { alert(_title, message, buttons) {
      prompts++;
      assert.match(message, /Bright Sky/);
      buttons.find((button) => button.style !== "cancel").onPress();
    } } },
    "@/ui/useOnShow": { useOnShow: (active) => active },
    "@/device/native": { locationModule: () => Location },
    "@/state/keep": {
      readKept: async (key) => key === "botkins.inboxWeather.v1" ? "allow" : saved,
      keep: async (key, flag) => { assert.equal(key, "botkins.inboxWeather.brightsky.v1"); saved = flag; },
      forget: async () => { saved = null; },
    },
    "expo/fetch": { fetch: async (url, options) => {
      assert.equal(new URL(url).host, "api.brightsky.dev");
      assert.equal(new URL(url).searchParams.get("wmo_station_id"), "03779");
      assert.doesNotMatch(url, /lat|lon|51\.5/);
      assert.equal(options.body, undefined);
      assert.equal(options.headers["Cache-Control"], "no-store");
      signal = options.signal;
      return new Promise(() => {});
    } },
  });
  let state;
  function Screen({ active }) { state = useInboxWeather(active); return null; }
  const { root, unmount } = await mount(createElement(Screen, { active: false }));
  try {
    state.enable();
    assert.equal(change, undefined);
    await act(async () => root.update(createElement(Screen, { active: true })));
    assert.equal(state.status, "idle");
    assert.equal(reads + prompts, 0);
    await act(async () => state.enable());
    assert.equal(prompts, 1);
    assert.equal(saved, "allow");
    assert.equal(stops, 1);
    assert.equal(signal?.aborted, false);
    await act(async () => { AppState.currentState = "background"; change?.(); });
    assert.ok(signal?.aborted);
    granted = false;
    await act(async () => { AppState.currentState = "active"; change?.(); });
    assert.equal(state.status, "denied");
    assert.equal(reads, 1);
    assert.equal(prompts, 1);
    await act(async () => state.disable());
    assert.equal(saved, null);
    assert.equal(state.status, "idle");
  } finally {
    await unmount();
  }
  assert.equal(change, undefined);
});

async function storageFailure(failure: "keep" | "forget", rejectFallback = false) {
  let saved = failure === "forget" ? "allow" : null;
  let fail = true;
  let approve = true;
  let change: () => void;
  const calls = { asks: 0, reads: 0, fixes: 0, network: 0, forget: 0 };
  const AppState = {
    currentState: "active",
    addEventListener(_name, fn) { change = fn; return { remove() {} }; },
  };
  const { useInboxWeather } = phoneModule("../src/features/home/useInboxWeather", {
    "react-native": { AppState, Alert: { alert(_title, _message, buttons, options) {
      calls.asks++;
      if (!approve) return options.onDismiss();
      buttons.find(button => button.style !== "cancel").onPress();
    } } },
    "@/ui/useOnShow": { useOnShow: (active) => active },
    "@/device/native": { locationModule: () => ({
      Accuracy: { Lowest: 1 }, getForegroundPermissionsAsync: async () => ({ granted: true }), hasServicesEnabledAsync: async () => true,
      watchPositionAsync: async (_options, emit) => {
        calls.fixes++;
        emit({ coords: { latitude: 51.5, longitude: -0.1 }, timestamp: Date.now() });
        return { remove() {} };
      },
    }) },
    "@/state/keep": {
      readKept: async () => { calls.reads++; return saved; },
      keep: async (_key, value) => {
        if (rejectFallback && value === "deny") throw Error("storage still busy");
        if (fail && failure === "keep") { fail = false; throw Error("storage busy"); }
        saved = value;
      },
      forget: async () => {
        calls.forget++;
        if (fail && failure === "forget") { fail = false; throw Error("storage busy"); }
        saved = null;
      },
    },
    "expo/fetch": { fetch: async () => { calls.network++; return { ok: false, status: 503 }; } },
  });
  let state;
  function Screen() { state = useInboxWeather(true); return null; }
  const { unmount } = await mount(createElement(Screen));
  return {
    calls, unmount, saved: () => saved, status: () => state.status,
    enable: (yes = true) => act(async () => { approve = yes; state.enable(); }),
    disable: () => act(async () => state.disable()),
    wake: () => act(async () => { AppState.currentState = "background"; change(); AppState.currentState = "active"; change(); }),
  };
}

test("a rejected consent write can be retried without restarting the phone app", async () => {
  const app = await storageFailure("keep");
  try {
    await app.enable();
    assert.equal(app.status(), "unavailable");
    assert.equal(app.saved(), null);
    assert.equal(app.calls.fixes, 0);
    const before = app.calls.reads;
    await app.wake();
    assert.ok(app.calls.reads > before);
    await app.enable();
    assert.equal(app.calls.asks, 2);
    assert.equal(app.saved(), "allow");
    assert.equal(app.calls.network, 1);
  } finally { await app.unmount(); }
});

test("failed removal stays off through wake and prompt dismissal until fresh affirmative consent", async () => {
  const app = await storageFailure("forget", true);
  try {
    assert.equal(app.calls.network, 1);
    await app.disable();
    assert.equal(app.status(), "unavailable");
    assert.equal(app.saved(), "allow", "the stale value survived both storage calls");
    await app.wake();
    await app.enable(false);
    await app.wake();
    assert.equal(app.calls.asks, 1);
    assert.equal(app.calls.fixes, 1);
    assert.equal(app.calls.network, 1);
    await app.enable();
    assert.equal(app.calls.asks, 2);
    assert.equal(app.calls.network, 2);
  } finally { await app.unmount(); }
});

test("a second opt-out retries deletion even when weather never loaded", async () => {
  const app = await storageFailure("forget");
  try {
    await app.disable();
    assert.equal(app.saved(), "deny", "if only deletion fails, persist refusal for the next launch");
    await app.disable();
    assert.equal(app.calls.forget, 2);
    assert.equal(app.saved(), null);
    await app.wake();
    assert.equal(app.calls.network, 1);
    assert.equal(app.status(), "idle");
  } finally { await app.unmount(); }
});
