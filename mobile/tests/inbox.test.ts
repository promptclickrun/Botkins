import assert from "node:assert/strict";
import { test } from "node:test";
import { phoneModule } from "./render-phone";

test("only fingerprints are read back from what was put aside", () => {
  const held = "a".repeat(32);
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  assert.deepEqual(readPrefs({ inboxCleared: [held, 12, "invalid", held] }).inboxCleared, [held]);
  const day = new Date().setHours(0, 0, 0, 0);
  assert.deepEqual(readPrefs({ inboxDismissed: { day, refs: [held, "invalid", 3, held] } }).inboxDismissed, { day, refs: [held] });
  assert.equal(readPrefs({ inboxDismissed: { day, refs: {} } }).inboxDismissed, undefined);
});

test("what the old Inbox saved is kept through a restart, and an old choice to open on it is ignored", async () => {
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  const day = new Date().setHours(0, 0, 0, 0);
  const held = "a".repeat(32);
  const saved = { inboxOrders: { unified: ["one", "two"] }, inboxCleared: [held], inboxDismissed: { day, refs: [held] } };
  const read = readPrefs({ ...saved, mainChat: "brief", startPromptSeen: false });
  for (const [key, value] of Object.entries(saved)) assert.deepEqual(read[key], value);
  assert.deepEqual(read, readPrefs(saved), "nothing reads the choice");
  assert.deepEqual(readPrefs(JSON.parse(JSON.stringify(read))), read);
});

test("choices only an earlier version had are kept when this one saves, so going back finds them", async () => {
  const old = { mode: "dark", bar: ["chats", "work"], barVersion: 7, allOrder: ["wiki"], mainChat: "list", nameTag: false, startBot: { host: "h", person: "owner", bot: "b" } };
  let stored = JSON.stringify(old);
  const { loadPrefs, setPrefs, usePrefs } = phoneModule("../src/state/prefs", {
    "@/state/keep": { readKept: async () => stored, keep: async (_key: string, json: string) => { stored = json; } },
    "./preferenceWrites": phoneModule("../src/state/preferenceWrites", { "./store": { showToast: () => assert.fail("not saved") } }),
  });
  await loadPrefs();
  assert.equal("bar" in usePrefs.getState(), false, "nothing here reads them");
  await new Promise<void>((done) => setPrefs({ mode: "light" }, { current: () => true, done: () => done() }));
  const { mode, ...rest } = old;
  const saved = JSON.parse(stored);
  assert.equal(saved.mode, "light");
  for (const [key, value] of Object.entries(rest)) assert.deepEqual(saved[key], value, key);
});
