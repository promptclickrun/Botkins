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
  assert.equal(defaults.composerStyle, "compressed");
  assert.equal(defaults.keepKeyboardOpenAfterSend, false);
  assert.equal(defaults.foldFinishedSteps, true);
  assert.equal(defaults.steps, "folded", "Folded, one quiet line per turn, is the default for Steps");
  assert.equal(defaults.thinking, "folded", "and for Thinking");

  // A pick is kept across restarts, and marks itself picked.
  const fresh = await restart();
  fresh.setChatPrefs({ steps: "folded", thinking: "folded", composerStyle: "full", keepKeyboardOpenAfterSend: true });
  await Promise.resolve();
  const picked = (await restart()).useChatPrefs.getState();
  assert.equal(picked.composerStyle, "full");
  assert.equal(picked.keepKeyboardOpenAfterSend, true);
  assert.deepEqual([picked.steps, picked.stepsPicked, picked.thinking, picked.thinkingPicked], ["folded", true, "folded", true]);

  // Saved without a pick: unpicked Steps and Thinking were defaults, and become Folded.
  stored = JSON.stringify({ steps: "show", thinking: "show", updates: true, foldFinishedSteps: true });
  const before = (await restart()).useChatPrefs.getState();
  assert.equal(before.composerStyle, "compressed");
  assert.equal(before.keepKeyboardOpenAfterSend, false, "older installations get the new default");
  assert.deepEqual([before.steps, before.thinking], ["folded", "folded"]);
  // Hidden thinking was never a default, so it was the person's choice and stays.
  stored = JSON.stringify({ steps: "show", stepsPicked: true, thinking: "hide" });
  const prefs = await restart();
  assert.equal(prefs.useChatPrefs.getState().thinking, "hide");
  assert.equal(prefs.useChatPrefs.getState().foldFinishedSteps, true, "Open folds into the island's receipt now");
  prefs.setChatPrefs({ foldFinishedSteps: false });
  prefs.setChatPrefs({ steps: "show" });
  await Promise.resolve();
  assert.equal((await restart()).useChatPrefs.getState().foldFinishedSteps, false);

  stored = JSON.stringify({ steps: "hide", stepsPicked: true, thinking: "unexpected" });
  const oldHidden = (await restart()).useChatPrefs.getState();
  assert.deepEqual([oldHidden.steps, oldHidden.thinking, oldHidden.foldFinishedSteps], ["folded", "folded", true]);
  stored = JSON.stringify({ steps: "show", foldFinishedSteps: "no" });
  assert.equal((await restart()).useChatPrefs.getState().foldFinishedSteps, true);
  // A picked Folded thinking stays Folded.
  stored = JSON.stringify({ thinking: "folded", thinkingPicked: true });
  assert.equal((await restart()).useChatPrefs.getState().thinking, "folded");
});
