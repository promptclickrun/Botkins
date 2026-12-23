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
    "Saved capability menus": "a count with nothing to do about it",
  },
};
// Rows whose facts are still on the page, in a row beside them.
const FOLDED = {
  "Saved runs": "said under Workspace size",
  "Preview": "the last row of the card says what cleaning up frees",
  "Allowlist rules": "the rules themselves are listed under Commands",
  "No project folders yet": "an empty list, in new words",
  "No saved grants": "no list while there is nothing in it",
  "No operations recorded": "no list while there is nothing in it",
};
// The same setting under a plainer name. Its page is still found by the old one.
const RENAMED = {
  "Prune mode": "Older runs",
  "Auto-prune workspace": "Clean up automatically",
  "Policy mode": "Commands",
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
  for (const [old, name] of Object.entries(RENAMED)) {
    assert.ok(was.includes(old) && !now.has(old), old + " was renamed");
    assert.ok(now.has(name), name + " is on its page");
    const page = Object.entries(CONTROLS).find(([, names]) => names.includes(name))[0];
    assert.ok(searchPages(old, all).includes(page), old + " still finds " + page);
  }
  const missing = was.filter((label) => !now.has(label) && !(label in RENAMED) && !(label in FOLDED));
  assert.deepEqual(missing.sort(), Object.keys(RETIRED.controls).sort(), "each removal has its reason in RETIRED, RENAMED or FOLDED, and nothing else went");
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
