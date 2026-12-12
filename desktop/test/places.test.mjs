// The side menu's places as plain logic (src/places.ts): which are on the menu, in what order, and
// what a pin, a drop, a move and a reset save. The window's own behavior is test/all-smoke.mjs and
// test/sidebar-smoke.mjs; what the computer keeps is test/workspace.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { SIDEBAR, SIDEBAR_USUAL, sidebarField } from "../desktop/preferences.mjs";
import { hiddenPlaces, isUsual, menuPlaces, moved, pinned, placeOrder, PLACES, shifted, stepped, unpinned, USUAL_MENU, usualArrangement } from "../src/places.ts";

// A previously saved three-row menu must keep behaving exactly as before the desktop rebuild.
const usual = sidebarField({ hidden: ["Today", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"] });

test("fresh desktops expose work destinations, while a saved short menu keeps its pins", () => {
  assert.deepEqual(PLACES, SIDEBAR);
  assert.deepEqual(USUAL_MENU, SIDEBAR_USUAL);
  const fresh = sidebarField();
  assert.deepEqual(menuPlaces(fresh), ["Home", "Chats", "Work", "Projects", "Tasks", "Spaces"]);
  assert.deepEqual(menuPlaces(usual), ["Home", "Chats", "Work"]);
  assert.deepEqual(hiddenPlaces(usual), ["Today", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"]);
  assert.deepEqual(usualArrangement(), { order: fresh.order, hidden: fresh.hidden });
  assert.equal(isUsual(usual), false);
  assert.equal(isUsual(fresh), true);
  // Nothing saved yet reads as the usual menu too.
  assert.deepEqual(menuPlaces(undefined), menuPlaces(fresh));
  // An order is made whole: unknown and repeated names are dropped, the rest follow in the usual order.
  assert.deepEqual(placeOrder(["Wiki", "Nope", "Home", "Wiki"]).slice(0, 3), ["Wiki", "Home", "Today"]);
  assert.equal(placeOrder(["Wiki"]).length, PLACES.length);
});

test("a setting from before places could be taken off the menu keeps the places it names on it", () => {
  assert.deepEqual(menuPlaces({ order: ["Work", "Home", "Wiki"] }), ["Work", "Home", "Wiki"]);
  assert.deepEqual(hiddenPlaces({ order: ["Work", "Home", "Wiki"] }).includes("Market"), true);
});

test("a pin puts a place at the menu's end, or before the row it is dropped on", () => {
  const atEnd = pinned(usual, "Wiki");
  assert.deepEqual(menuPlaces(atEnd), ["Home", "Chats", "Work", "Wiki"]);
  assert.equal(atEnd.hidden.includes("Wiki"), false);
  assert.equal(isUsual(atEnd), false);
  const before = pinned(usual, "Market", "Chats");
  assert.deepEqual(menuPlaces(before), ["Home", "Market", "Chats", "Work"]);
  // Dropped on a place that is not on the menu, or on itself, it goes to the end.
  assert.deepEqual(menuPlaces(pinned(usual, "Market", "Usage")), ["Home", "Chats", "Work", "Market"]);
  assert.deepEqual(menuPlaces(pinned(usual, "Market", "Market")), ["Home", "Chats", "Work", "Market"]);
  // A place already on the menu moves, and nothing else changes.
  const moved = pinned(usual, "Work", "Home");
  assert.deepEqual(menuPlaces(moved), ["Work", "Home", "Chats"]);
  assert.deepEqual(moved.hidden, usual.hidden);
  // Every arrangement names every place once, so the computer has nothing to add.
  for (const next of [atEnd, before, moved]) assert.deepEqual([...next.order].sort(), [...PLACES].sort());
});

test("taking a place off the menu keeps the order, so it comes back where it was", () => {
  const off = unpinned(usual, "Chats");
  assert.deepEqual(menuPlaces(off), ["Home", "Work"]);
  assert.deepEqual(off.order, usual.order);
  assert.deepEqual(off.hidden, ["Today", "Chats", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"]);
  assert.deepEqual(unpinned(off, "Chats"), off, "twice is once");
});

test("a step moves a place past the next one this person sees, and stops at either end", () => {
  // The usual menu's rows: Main, Threads and Work.
  const rows = ["Home", "Chats", "Work"];
  assert.equal(stepped(usual, "Home", -1, rows), null);
  assert.equal(stepped(usual, "Work", 1, rows), null);
  assert.equal(stepped(usual, "Wiki", -1, rows), null, "a place that is not a row has no step");
  const down = stepped(usual, "Home", 1, rows);
  assert.deepEqual(menuPlaces(down).filter((place) => rows.includes(place)), ["Chats", "Home", "Work"]);
  const up = stepped(usual, "Work", -1, rows);
  assert.deepEqual(menuPlaces(up).filter((place) => rows.includes(place)), ["Home", "Work", "Chats"]);
  assert.deepEqual(up.hidden, usual.hidden);
});

test("a tile moved on All changes the one order and pins nothing", () => {
  const front = moved(usual, "Wiki", "Home");
  assert.deepEqual(front.order.slice(0, 2), ["Wiki", "Home"]);
  assert.deepEqual(front.hidden, usual.hidden, "Wiki stays off the menu");
  assert.deepEqual(menuPlaces(front), ["Home", "Chats", "Work"]);
  // A tile that is on the menu moves its row too.
  assert.deepEqual(menuPlaces(moved(usual, "Work", "Home")), ["Work", "Home", "Chats"]);
  assert.equal(moved(usual, "Home").order.at(-1), "Home", "with nothing after it, it goes last");
  assert.deepEqual(moved(usual, "Home", "Home"), { order: placeOrder(usual.order), hidden: usual.hidden });
  const tiles = ["Home", "Chats", "Work", "Wiki"];
  assert.equal(shifted(usual, "Home", -1, tiles), null);
  assert.equal(shifted(usual, "Wiki", 1, tiles), null);
  assert.deepEqual(shifted(usual, "Wiki", -1, tiles).order.filter((p) => tiles.includes(p)), ["Home", "Chats", "Wiki", "Work"]);
  assert.deepEqual(shifted(usual, "Home", 1, tiles).order.filter((p) => tiles.includes(p)), ["Chats", "Home", "Work", "Wiki"]);
});

test("what the window saves is what the computer keeps", () => {
  for (const next of [pinned(usual, "Wiki"), pinned(usual, "Market", "Chats"), unpinned(usual, "Home"), stepped(usual, "Home", 1, ["Home", "Chats", "Work"]), moved(usual, "Usage", "Home"), usualArrangement()]) {
    const kept = sidebarField(next, usual);
    assert.deepEqual({ order: kept.order, hidden: kept.hidden }, next);
  }
});
