import test from "node:test";
import assert from "node:assert/strict";
import { preferenceChange, undoPatch } from "../src/settingsHistory.ts";

const settings = { appearance: { theme: "system", contrast: 40 }, notifications: { quietHours: { enabled: true, from: "22:00", to: "07:00" } } };

test("Undo checks host and current value and writes only the one display field", () => {
  const change = preferenceChange("a", settings, { appearance: { theme: "dark" } });
  const now = { appearance: { theme: "dark", contrast: 60 } };
  assert.deepEqual(undoPatch(change, "a", now), { appearance: { theme: "system" } });
  assert.equal(undoPatch(change, "b", now), undefined);
  assert.equal(undoPatch(change, "a", settings), undefined);
  assert.equal(preferenceChange("a", settings, { appearance: { theme: "system" } }), undefined);
});

test("the Home screen can be undone the first time too, when the computer has kept no choice yet", () => {
  const change = preferenceChange("a", settings, { appearance: { homeScreen: "bots" } });
  assert.deepEqual([change.label, change.before], ["Home screen", "primary"]);
  assert.deepEqual(undoPatch(change, "a", { appearance: { homeScreen: "bots" } }), { appearance: { homeScreen: "primary" } });
  assert.equal(preferenceChange("a", settings, { appearance: { homeScreen: "carousel" } }), undefined);
});

test("no free text, permissions, keys, destructive actions, or whole snapshots in history", () => {
  for (const patch of [{ approval: "all" }, { access: { allBots: true } }, { clarificationInstructions: "private" }, { workspacePrune: { enabled: true } }, { appearance: { theme: "dark" }, approval: "all" }]) {
    assert.equal(preferenceChange("a", settings, patch), undefined);
  }
  assert.equal(preferenceChange("a", settings, { appearance: { theme: "secret" } }), undefined);
  assert.equal(preferenceChange("a", settings, { notifications: { quietHours: { to: "99:98" } } }), undefined);
  const change = preferenceChange("a", { ...settings, secret: "sensitive" }, { notifications: { quietHours: { from: "23:00" } } });
  assert.doesNotMatch(JSON.stringify(change), /sensitive|contrast/);
  const now = { notifications: { quietHours: { enabled: true, from: "23:00", to: "09:00" }, mutedBots: ["new"] } };
  assert.deepEqual(undoPatch(change, "a", now), { notifications: { quietHours: { from: "22:00" } } });
});
