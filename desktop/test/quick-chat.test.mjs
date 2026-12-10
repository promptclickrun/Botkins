import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_QUICK_CHAT_SHORTCUT,
  createQuickChatManager,
  defaultQuickChat,
  formatShortcutLabel,
  normalizeAccelerator,
  quickChatField,
} from "../desktop/quick-chat.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { HERE, splitPreferences } from "../desktop/remotehosts.mjs";
import { LOCAL_ONLY } from "../desktop/owner-calls.mjs";

function makeFakeGlobalShortcut({ failOn = new Set(), throwOn = new Set() } = {}) {
  const registered = new Map();
  const calls = [];
  return {
    registered,
    calls,
    register(accelerator, cb) {
      calls.push({ op: "register", accelerator });
      if (throwOn.has(accelerator)) throw new Error("OS rejected shortcut");
      if (failOn.has(accelerator)) return false;
      registered.set(accelerator, cb);
      return true;
    },
    unregister(accelerator) {
      calls.push({ op: "unregister", accelerator });
      registered.delete(accelerator);
    },
    isRegistered(accelerator) {
      return registered.has(accelerator);
    },
    trigger(accelerator) {
      const cb = registered.get(accelerator);
      if (cb) cb();
    },
  };
}

test("default Quick Chat shortcut is Option+Space on macOS and Alt+Space elsewhere", () => {
  assert.deepEqual(defaultQuickChat(), { enabled: true, shortcut: "Alt+Space" });
  assert.equal(DEFAULT_QUICK_CHAT_SHORTCUT, "Alt+Space");
  assert.equal(formatShortcutLabel("Alt+Space", "darwin"), "Option+Space");
  assert.equal(formatShortcutLabel("Alt+Space", "win32"), "Alt+Space");
  assert.equal(formatShortcutLabel("Alt+Space", "linux"), "Alt+Space");
  assert.equal(formatShortcutLabel("CommandOrControl+Shift+Space", "darwin"), "Command+Shift+Space");
  assert.equal(formatShortcutLabel("CommandOrControl+Shift+Space", "linux"), "Ctrl+Shift+Space");
});

test("shortcut normalization accepts aliases and rejects modifier-only or unknown keys", () => {
  assert.equal(normalizeAccelerator("Option+Space"), "Alt+Space");
  assert.equal(normalizeAccelerator("cmd+shift+k"), "Command+Shift+K");
  assert.equal(normalizeAccelerator("cmdorctrl+shift+k"), "CommandOrControl+Shift+K");
  assert.equal(normalizeAccelerator("ctrl+alt+f5"), "Control+Alt+F5");
  assert.throws(() => normalizeAccelerator(""), /choose a keyboard shortcut/i);
  assert.throws(() => normalizeAccelerator("Space"), /modifier/i);
  assert.throws(() => normalizeAccelerator("Option+Shift"), /add a key/i);
  assert.throws(() => normalizeAccelerator("Alt+NotAKey"), /valid keyboard shortcut/i);
});

test("quickChatField validates patches and preserves unspecified fields", () => {
  const initial = quickChatField(undefined);
  assert.deepEqual(initial, { enabled: true, shortcut: "Alt+Space" });
  const changed = quickChatField({ shortcut: "Option+Shift+Space" }, initial);
  assert.deepEqual(changed, { enabled: true, shortcut: "Alt+Shift+Space" });
  const disabled = quickChatField({ enabled: false }, changed);
  assert.deepEqual(disabled, { enabled: false, shortcut: "Alt+Shift+Space" });
  assert.throws(() => quickChatField({ extra: 1 }, initial), /unknown/i);
  assert.throws(() => quickChatField({ enabled: "yes" }, initial), /true or false/i);
});

test("register, trigger, re-register on change, disable, and dispose leave no leaked registrations", () => {
  const gs = makeFakeGlobalShortcut();
  let triggers = 0;
  const statuses = [];
  const mgr = createQuickChatManager({
    globalShortcut: gs,
    platform: "darwin",
    onTrigger: () => { triggers += 1; },
    onStatusChange: (s) => statuses.push(s),
  });

  const r1 = mgr.apply({ enabled: true, shortcut: "Alt+Space" });
  assert.equal(r1.ok, true);
  assert.equal(r1.conflict, false);
  assert.equal(r1.status.registered, true);
  assert.equal(r1.status.label, "Option+Space");
  assert.equal(gs.registered.size, 1);
  gs.trigger("Alt+Space");
  assert.equal(triggers, 1);

  // Changing shortcut registers the new one and unregisters the old one.
  const r2 = mgr.apply({ enabled: true, shortcut: "CommandOrControl+Shift+Space" });
  assert.equal(r2.ok, true);
  assert.equal(gs.isRegistered("Alt+Space"), false);
  assert.equal(gs.isRegistered("CommandOrControl+Shift+Space"), true);
  assert.equal(gs.registered.size, 1);
  gs.trigger("CommandOrControl+Shift+Space");
  assert.equal(triggers, 2);

  // Turning Quick Chat off unregisters cleanly.
  const r3 = mgr.apply({ enabled: false });
  assert.equal(r3.ok, true);
  assert.equal(r3.status.enabled, false);
  assert.equal(r3.status.registered, false);
  assert.equal(gs.registered.size, 0);

  // Re-enable then dispose (simulating app will-quit).
  assert.equal(mgr.apply({ enabled: true, shortcut: "Alt+Space" }).ok, true);
  assert.equal(gs.registered.size, 1);
  mgr.dispose();
  assert.equal(gs.registered.size, 0);
  assert.equal(mgr.status().registered, false);
  assert.ok(statuses.length >= 4);
});

test("conflict when globalShortcut.register returns false or throws keeps prior valid binding intact", () => {
  const gs = makeFakeGlobalShortcut({
    failOn: new Set(["CommandOrControl+Shift+Space"]),
    throwOn: new Set(["Alt+Shift+Space"]),
  });
  let triggers = 0;
  const mgr = createQuickChatManager({
    globalShortcut: gs,
    platform: "darwin",
    onTrigger: () => { triggers += 1; },
  });

  assert.equal(mgr.apply({ enabled: true, shortcut: "Alt+Space" }).ok, true);
  assert.equal(gs.isRegistered("Alt+Space"), true);

  // Conflict returning false: plain-word error, prior binding stays live!
  const failRes = mgr.apply({ enabled: true, shortcut: "CommandOrControl+Shift+Space" });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.conflict, true);
  assert.match(failRes.error, /Command\+Shift\+Space/);
  assert.match(failRes.error, /Keeping Option\+Space active/i);
  assert.equal(gs.isRegistered("Alt+Space"), true);
  assert.equal(failRes.status.registeredShortcut, "Alt+Space");
  assert.equal(failRes.status.shortcut, "Alt+Space");
  gs.trigger("Alt+Space");
  assert.equal(triggers, 1);

  // Conflict throwing: does not crash, prior binding still stays live!
  const throwRes = mgr.apply({ enabled: true, shortcut: "Alt+Shift+Space" });
  assert.equal(throwRes.ok, false);
  assert.equal(throwRes.conflict, true);
  assert.match(throwRes.error, /Option\+Shift\+Space/);
  assert.equal(gs.isRegistered("Alt+Space"), true);
  mgr.dispose();
});

test("startup conflict with no prior binding surfaces conflict without crashing", () => {
  const gs = makeFakeGlobalShortcut({ failOn: new Set(["Alt+Space"]) });
  const mgr = createQuickChatManager({ globalShortcut: gs, platform: "linux" });
  const res = mgr.apply({ enabled: true, shortcut: "Alt+Space" });
  assert.equal(res.ok, false);
  assert.equal(res.conflict, true);
  assert.equal(res.status.registered, false);
  assert.equal(res.status.shortcut, "Alt+Space");
  assert.match(res.error, /Alt\+Space/);
  mgr.dispose();
});

test("quickChat setting is allowlisted in preferences and stays computer-local (never synced)", () => {
  assert.deepEqual(defaultSettings.quickChat, { enabled: true, shortcut: "Alt+Space" });
  const updated = changeSettings({ ...defaultSettings }, { quickChat: { enabled: false, shortcut: "CommandOrControl+Shift+Space" } });
  assert.deepEqual(updated.quickChat, { enabled: false, shortcut: "CommandOrControl+Shift+Space" });
  assert.throws(() => changeSettings({ ...defaultSettings }, { quickChat: { enabled: true, shortcut: "NotValid" } }));
  const split = splitPreferences({ quickChat: { enabled: false, shortcut: "Alt+Space" } });
  assert.deepEqual(split.own, { quickChat: { enabled: false, shortcut: "Alt+Space" } });
  assert.equal(split.theirs, null);
  assert.equal(HERE.has("quickChatStatus"), true);
  assert.equal(HERE.has("quickChatHide"), true);
  assert.equal(HERE.has("quickChatOpenInBotkins"), true);
  assert.equal(Object.hasOwn(LOCAL_ONLY, "onQuickChatFocus"), true);
  assert.equal(Object.hasOwn(LOCAL_ONLY, "onQuickChatStatus"), true);
});

const { formatShortcutForDisplay, keyEventToAccelerator } = await import("../src/quickChatShortcut.ts");

test("keyEventToAccelerator maps Control and Meta per platform without colliding Cmd+Space on macOS", () => {
  const base = { key: " ", code: "Space", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

  // macOS: Ctrl+Space stays Control+Space (NOT CommandOrControl+Space / Cmd+Space).
  assert.equal(keyEventToAccelerator({ ...base, ctrlKey: true }, true), "Control+Space");
  assert.equal(normalizeAccelerator(keyEventToAccelerator({ ...base, ctrlKey: true }, true)), "Control+Space");
  // macOS: Cmd+Space maps to CommandOrControl+Space.
  assert.equal(keyEventToAccelerator({ ...base, metaKey: true }, true), "CommandOrControl+Space");
  assert.equal(keyEventToAccelerator({ ...base, altKey: true }, true), "Alt+Space");
  // macOS: Cmd+Ctrl+K preserves both modifiers cleanly.
  assert.equal(
    keyEventToAccelerator({ ...base, key: "k", code: "KeyK", metaKey: true, ctrlKey: true }, true),
    "CommandOrControl+Control+K",
  );

  // Windows/Linux: Ctrl+Space maps to CommandOrControl+Space, Meta+Space maps to Super+Space.
  assert.equal(keyEventToAccelerator({ ...base, ctrlKey: true }, false), "CommandOrControl+Space");
  assert.equal(keyEventToAccelerator({ ...base, metaKey: true }, false), "Super+Space");
  assert.equal(normalizeAccelerator(keyEventToAccelerator({ ...base, metaKey: true }, false)), "Super+Space");
  assert.equal(
    keyEventToAccelerator({ ...base, key: "k", code: "KeyK", ctrlKey: true, metaKey: true }, false),
    "CommandOrControl+Super+K",
  );

  // Display formatting matches platform conventions.
  assert.equal(formatShortcutForDisplay("Control+Space", true, false), "Ctrl+Space");
  assert.equal(formatShortcutForDisplay("CommandOrControl+Space", true, false), "Cmd+Space");
  assert.equal(formatShortcutForDisplay("Super+Space", false, true), "Win+Space");
  assert.equal(formatShortcutForDisplay("Super+Space", false, false), "Super+Space");
});

