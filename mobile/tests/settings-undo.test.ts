import { test } from "node:test";
import assert from "node:assert/strict";
import { makeChange, restoreLatest, type Change } from "../src/features/settings/recent";
import { phoneModule } from "./render-phone";
import { create } from "zustand";

test("Undo rechecks the latest record, scope, and every value before a write", () => {
  const before = { mode: "system", darkTheme: "ink", lightTheme: "fern", themePicked: true } as const;
  const after = { darkTheme: "fig", lightTheme: "fig", themePicked: true };
  const change = makeChange("appearance", "A", before, after)!;
  const changes: Change[] = [change];
  assert.equal(restoreLatest(changes, change, "B", after), undefined);
  assert.equal(restoreLatest(changes, change, "A", { ...after, darkTheme: "ink" }), undefined);
  assert.deepEqual(restoreLatest(changes, change, "A", after), { darkTheme: "ink", lightTheme: "fern", themePicked: true });
  changes.unshift(makeChange("chat", "A", { work: "off" }, { work: "lines" })!);
  assert.equal(restoreLatest(changes, change, "A", after), undefined);
});

test("only explicit, changed display preferences may enter history", () => {
  const before = { haptics: true, settingsHost: "a" };
  for (const patch of [{ settingsHost: "b" }, { haptics: true }, { haptics: false, key: "private" }, { grants: true }, { clearCache: true }]) {
    assert.equal(makeChange("appearance", "A", before, patch), undefined);
  }
  const item = makeChange("appearance", "A", before, { haptics: false })!;
  assert.deepEqual(item.before, { haptics: true });
  assert.deepEqual(restoreLatest([item], item, "A", { haptics: false }), { haptics: true });
});

test("a rejected device write rolls back and a new audience blocks the actual Undo action", async () => {
  let refuse = true;
  const prefs = phoneModule("../src/state/prefs", {
    "@/state/keep": { readKept: async () => null, keep: async () => { if (refuse) throw new Error("storage unavailable"); } },
  });
  const useApp = create(() => ({ pairing: { serverId: "A" }, parts: { meta: { serverId: "A" } }, unified: true,
    unifiedHosts: [{ id: "A", included: true, state: "online" }], settingsHostId: "A", link: "online", synced: true }));
  const errors: string[] = [];
  const { changeAppearance, undoChange, useChanges } = phoneModule("../src/features/settings/changes", {
    "@/state/chatPrefs": {}, "@/state/prefs": prefs, "@/state/store": { useApp, onComputerChange: () => {}, showToast: (text: string) => errors.push(text) },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  changeAppearance({ haptics: false });
  await settle();
  assert.equal(prefs.usePrefs.getState().haptics, true);
  assert.equal(errors.length, 1);
  assert.deepEqual(useChanges.getState().items, []);
  refuse = false;
  changeAppearance({ haptics: false });
  await settle();
  const [item] = useChanges.getState().items;
  const hosts = useApp.getState().unifiedHosts;
  useApp.setState({ unifiedHosts: [...hosts, { id: "B", included: true, state: "online" }] });
  undoChange(item);
  assert.equal(prefs.usePrefs.getState().haptics, false);
  assert.equal(errors.length, 2);
  useApp.setState({ unifiedHosts: hosts });
  undoChange(item);
  await settle();
  assert.equal(prefs.usePrefs.getState().haptics, true);
  assert.deepEqual(useChanges.getState().items, []);
});
