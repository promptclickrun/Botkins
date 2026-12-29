// Round-trip the phone's settings with the same stored JSON and startup path used on device.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";

const load = createRequire(__filename);
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

test("chat display and typing preferences use their defaults and preserve choices across restarts", async () => {
  let stored = "";
  standIn("react-native", { Platform: { OS: "ios", isPad: false } });
  standIn("../src/state/keep", {
    readKept: async () => stored || null,
    keep: async (_key: string, json: string) => { stored = json; },
  });
  async function restart() {
    const path = load.resolve("../src/state/chatPrefs");
    delete load.cache[path];
    const prefs = load(path) as typeof import("../src/state/chatPrefs");
    await prefs.loadChatPrefs();
    return prefs;
  }
  const defaults = (await restart()).useChatPrefs.getState();
  assert.equal(defaults.showNameAndRole, true);
  assert.equal(defaults.showRecentThreads, false);
  assert.equal(defaults.showModelUsed, false);
  assert.equal(defaults.realtimeReactions, true);
  assert.equal(defaults.inboxPinView, "half");
  assert.equal(defaults.composerStyle, "full");
  assert.equal(defaults.keepKeyboardOpenAfterSend, false);
  assert.equal(defaults.work, "lines", "Work in chat: one quiet line per turn is the default");
  assert.equal("steps" in defaults || "thinking" in defaults || "foldFinishedSteps" in defaults, false, "the old pair is gone");

  // A pick is kept across restarts.
  const fresh = await restart();
  fresh.setChatPrefs({ showNameAndRole: false, showRecentThreads: true, work: "off", showModelUsed: true, composerStyle: "compressed", keepKeyboardOpenAfterSend: true, inboxPinView: "full", realtimeReactions: false });
  await Promise.resolve();
  const picked = (await restart()).useChatPrefs.getState();
  assert.equal(picked.showNameAndRole, false);
  assert.equal(picked.showRecentThreads, true);
  assert.equal(picked.realtimeReactions, false);
  assert.equal(picked.inboxPinView, "full");
  assert.equal(picked.composerStyle, "compressed");
  assert.equal(picked.keepKeyboardOpenAfterSend, true);
  assert.equal(picked.work, "off");
  assert.equal(picked.showModelUsed, true);

  // An older phone's pair, read once into Work in chat (settleSteps and settleThinking, then workFromPair):
  // Saved without a pick, Steps and Thinking were defaults: Lines.
  stored = JSON.stringify({ steps: "show", thinking: "show", updates: true, foldFinishedSteps: true });
  const before = (await restart()).useChatPrefs.getState();
  assert.equal(before.showNameAndRole, true);
  assert.equal(before.showRecentThreads, false);
  assert.equal(before.inboxPinView, "half");
  assert.equal(before.composerStyle, "full");
  assert.equal(before.keepKeyboardOpenAfterSend, false, "older installations get the new default");
  assert.equal(before.work, "lines");
  assert.equal(before.showModelUsed, false);
  // Picked Open steps: Full.
  stored = JSON.stringify({ steps: "show", stepsPicked: true, thinking: "hide" });
  assert.equal((await restart()).useChatPrefs.getState().work, "full");
  // Picked Open thinking: Full.
  stored = JSON.stringify({ thinking: "show", thinkingPicked: true });
  assert.equal((await restart()).useChatPrefs.getState().work, "full");
  // Folded steps with Hidden thinking: Lines (Off is a new choice; nothing old means it).
  stored = JSON.stringify({ steps: "folded", stepsPicked: true, thinking: "hide", thinkingPicked: true });
  assert.equal((await restart()).useChatPrefs.getState().work, "lines");
  // Failed only: Lines (a failure always shows in the line).
  stored = JSON.stringify({ steps: "failed", stepsPicked: true, thinking: "folded" });
  assert.equal((await restart()).useChatPrefs.getState().work, "lines");
  stored = JSON.stringify({ steps: "hide", stepsPicked: true, thinking: "unexpected" });
  assert.equal((await restart()).useChatPrefs.getState().work, "lines");
  // Once read, the record is saved as Work in chat, without the pair.
  stored = JSON.stringify({ steps: "show", stepsPicked: true });
  const migrated = await restart();
  migrated.setChatPrefs({ timestamps: true });
  await Promise.resolve();
  await Promise.resolve();
  const saved = JSON.parse(stored) as Record<string, unknown>;
  assert.equal(saved.work, "full");
  assert.equal("steps" in saved || "stepsPicked" in saved, false);
  // A saved Work in chat wins over a pair left beside it.
  stored = JSON.stringify({ work: "off", steps: "show", stepsPicked: true });
  assert.equal((await restart()).useChatPrefs.getState().work, "off");
  stored = JSON.stringify({ work: "nonsense", inboxPinView: "unknown", showNameAndRole: "false", showRecentThreads: "true" });
  assert.equal((await restart()).useChatPrefs.getState().showRecentThreads, false);
  assert.equal((await restart()).useChatPrefs.getState().showNameAndRole, true);
  assert.equal((await restart()).useChatPrefs.getState().inboxPinView, "half");
  assert.equal((await restart()).useChatPrefs.getState().work, "lines");
});
