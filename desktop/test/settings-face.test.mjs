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
    "Harness engine": "Botkins runs on its own harness, so there is nothing to choose",
    "Phone geofences": "a note and never a setting; the footer says where places are set",
  },
};
// Rows whose facts are still on the page, in a row beside them.
const FOLDED = {
  "Saved runs": "said under Workspace size",
  "Preview": "the last row of the card says what cleaning up frees",
  "Allowlist rules": "the rules themselves are listed under Commands",
};
// Still here under a plainer name: what it was called, what it is called now, and the page that holds it.
const RENAMED = {
  "Compaction retention floor": ["Keep newest", "defaults"],
  Label: ["Name", "channels"],
  "Bound bot": ["Answers as", "channels"],
  "DM policy": ["Direct messages", "channels"],
  "Phone notifications for replies": ["Phone alerts", "channels"],
  "Allow group channels": ["Groups", "channels"],
  "Group trigger mode": ["Group replies", "channels"],
  "Allowed group channel IDs": ["Allowed group IDs", "channels"],
  "Daily turn cap": ["Daily limit", "channels"],
  "Bot replies in bubbles": ["Bot replies", "appearance"],
  "Agent message style": ["Bot replies", "appearance"],
  "Use theme color for agent replies": ["Use theme color for bot replies", "appearance"],
  "Position after response completes": ["When a reply finishes", "chats"],
  "Proactive signals": ["Send bot alerts to", "chats"],
  "Auto-summarize": ["Name chats automatically", "chats"],
  "Personal continuity context": ["Use what bots know about you", "chats"],
  "Share memory bank across bots": ["Share across your bots", "people"],
  "Show": ["Usage shows", "chats"],
  "Route existing bot-created Review tasks to creator": ["Bots review older tasks they made", "running"],
  "Prune mode": ["Older runs", "storage"],
  "Auto-prune workspace": ["Clean up automatically", "storage"],
  "Policy mode": ["Commands", "node"],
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
  const missing = was.filter((label) => isSetting(label) && !now.has(label) && !Object.hasOwn(RENAMED, label) && !Object.hasOwn(FOLDED, label));
  assert.deepEqual(missing.sort(), Object.keys(RETIRED.controls).sort(), "each removal has its reason in RETIRED, RENAMED or FOLDED, and nothing else went");
  for (const [old, [label, page]] of Object.entries(RENAMED)) {
    assert.ok(was.includes(old), old + " is an earlier name");
    assert.ok(now.has(label), old + " is now " + label);
    assert.ok(CONTROLS[page].includes(label) && searchPages(label, all).includes(page), label + " is found on " + page);
    assert.ok(searchPages(old, all).includes(page), old + " still finds " + page);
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

test("the menu only shows recent threads when explicitly enabled on this device", () => {
  assert.equal(settleChatDisplay({}).showRecentThreads, false);
  assert.equal(settleChatDisplay({ showRecentThreads: "true" }).showRecentThreads, false);
  assert.equal(settleChatDisplay({ showRecentThreads: true }).showRecentThreads, true);
  assert.equal(settleChatDisplay({ showRecentThreads: false }).showRecentThreads, false);
});

test("saved values for retired settings are ignored without an error", () => {
  for (const botTap of ["new", "latest", "nonsense", 4, null]) assert.equal(settleChatDisplay({ botTap }).botTap, "main");
  for (const inboxPinView of ["full", "half", {}, null]) assert.equal(settleChatDisplay({ inboxPinView }).inboxPinView, "half");
});
