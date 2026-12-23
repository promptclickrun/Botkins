// Settings before and after Face. fixtures/settings-before-face.json is the list as it was
// (scanned from the source at the commit it names). Every page and control in it is either still
// here and found by search, or in RETIRED below with the reason and where its link opens now.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { CONTROLS, controlFor } from "../src/settingsControls.ts";
import { GROUPS, parentOf, searchPages, SECTION_TEXT, sectionFor } from "../src/settingsLayout.ts";
import { settleChatDisplay } from "../src/chatDisplay.ts";

const src = new URL("../src/", import.meta.url);
const before = JSON.parse(readFileSync(new URL("fixtures/settings-before-face.json", import.meta.url), "utf8")).desktop;
const all = Object.keys(SECTION_TEXT);

const RETIRED = {
  pages: { sidebar: { was: "Side menu", why: "Face has a menu of five places and no sidebar", opens: "appearance" } },
  controls: {
    "Start screen": "Face is the only start screen",
    "When you select a bot": "choosing a bot always opens its Main chat",
    "Chats in Inbox": "the Inbox is gone; what needs you shows on the bot",
    "Show your spaces": "part of the sidebar",
    "Hide the side column": "part of the sidebar",
    "Compaction retention floor": "it is Keep newest now",
    "No bot yet": "Experimental lists bots only once one has a Proactive agent",
  },
};
// Settings that are still here under a plainer name. Search finds their page by the old words too.
const RENAMED = {
  Label: "Name",
  "Bound bot": "Answers as",
  "DM policy": "Direct messages",
  "Phone notifications for replies": "Phone alerts",
  "Allow group channels": "Groups",
  "Group trigger mode": "Group replies",
  "Allowed group channel IDs": "Allowed group IDs",
  "Daily turn cap": "Daily limit",
};
// An empty list says so in a row; that is not a setting.
const isSetting = (label) => !/^No /.test(label);

function controlsNow() {
  const files = readdirSync(src).filter((file) => /Settings\.tsx$|^Preferences\.tsx$|^SettingsModels/.test(file));
  return new Set(files.flatMap((file) => [...readFileSync(new URL(file, src), "utf8").matchAll(/<(?:Row|SwitchRow|ValueRow|Choices)\b[^>]*?\blabel="([^"]+)"/gs)].map((m) => m[1])));
}

test("every page from before Face is still here, or retired for a reason", () => {
  for (const [id, label] of Object.entries(before.sections)) {
    const gone = RETIRED.pages[id];
    if (gone) {
      assert.ok(!all.includes(id), id + " is retired");
      assert.equal(gone.was, label);
      assert.equal(sectionFor(label), gone.opens, "a link to " + label + " opens " + gone.opens);
      assert.equal(sectionFor(id), gone.opens);
    } else {
      assert.ok(all.includes(id), id + " is missing");
      assert.equal(sectionFor(label), id, "a link to " + label + " still opens it");
      assert.equal(sectionFor(id) === id || sectionFor(label) === id, true);
    }
  }
  assert.ok(!existsSync(new URL("SidebarSettings.tsx", src)));
});

test("every control from before Face is still here, or retired for a reason", () => {
  const now = controlsNow();
  const was = [...new Set(Object.values(before.controls).flat())];
  const missing = was.filter((label) => isSetting(label) && !now.has(label) && !(label in RENAMED));
  assert.deepEqual(missing.sort(), Object.keys(RETIRED.controls).sort(), "each removal has its reason in RETIRED, and nothing else went");
  for (const [old, name] of Object.entries(RENAMED)) {
    assert.ok(was.includes(old) && now.has(name), old + " is " + name + " now");
    assert.ok(searchPages(old, all).includes("channels"), old + " still finds it");
  }
});

test("search finds every control that is left, and names it", () => {
  const indexed = new Map(Object.entries(CONTROLS).flatMap(([id, names]) => names.map((name) => [name, id])));
  for (const label of controlsNow()) if (isSetting(label)) assert.ok(indexed.has(label), label + " is missing from settingsControls.ts");
  for (const [id, names] of Object.entries(CONTROLS)) for (const name of names) {
    assert.ok(searchPages(name, all).includes(id), name + " finds " + id);
    assert.ok(controlFor(id, name), name + " is named under " + id);
  }
  for (const id of all) assert.ok(GROUPS.some((group) => group.ids.includes(parentOf(id))), id + " has a place on the list");
});

test("search no longer offers what is gone", () => {
  for (const words of [...Object.keys(RETIRED.controls), "Side menu", "carousel"]) assert.deepEqual(searchPages(words, all), [], words);
});

test("saved values for retired settings are ignored without an error", () => {
  for (const botTap of ["new", "latest", "nonsense", 4, null]) assert.equal(settleChatDisplay({ botTap }).botTap, "main");
  for (const inboxPinView of ["full", "half", {}, null]) assert.equal(settleChatDisplay({ inboxPinView }).inboxPinView, "half");
});
