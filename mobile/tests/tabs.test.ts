import assert from "node:assert/strict";
import { test } from "node:test";
import { BAR_VERSION, barLayoutOf, moveTab, barFromOrder, barOf, barTabs, readBar, USUAL_BAR, withoutPin, withPin, withPinMoved, appTab, visibleTabs } from "../src/state/tabs";

test("two Space tabs retain their exact slots after a restart and disappear without access", () => {
  const a = appTab("one:p1"), b = appTab("two:p1");
  const layout = moveTab(moveTab(barTabs(["chats"]), a, 0), b, 3);
  const saved = readBar({ barVersion: BAR_VERSION, barLayout: layout, bar: [a, b, a, "app:"] });
  assert.deepEqual(visibleTabs(saved.bar, saved.barLayout, ["spaces"], [a, b]), [a, "index", b, "inbox", "all"]);
  assert.deepEqual(visibleTabs(saved.bar, saved.barLayout, ["spaces"], [b]), ["index", b, "inbox", "all"]);
  assert.deepEqual(visibleTabs(saved.bar, saved.barLayout, [], [a, b]), ["index", "inbox", "all"]);
});

test("untouched defaults upgrade, deliberate pins and layouts survive", () => {
  for (const bar of [undefined, ["home", "work"], ["chats", "work"], ["chats", "projects"]]) {
    const saved = readBar({ bar });
    assert.deepEqual(barTabs(saved.bar, saved.barLayout), ["index", "chats", "inbox", "all"]);
  }
  const custom = readBar({ bar: ["chats", "projects"], barLayout: ["all", "chats", "index", "projects", "index"] });
  assert.deepEqual(barTabs(custom.bar, custom.barLayout), ["all", "chats", "index", "inbox", "projects"]);
  assert.deepEqual(readBar({ ...custom, barVersion: BAR_VERSION }), custom);
  assert.deepEqual(readBar({ bar: ["projects", "work", "spaces"] }).bar, ["projects", "work"]);
  assert.deepEqual(readBar({ bar: ["chats", "projects", "market"] }).bar, ["chats", "market"]);
  assert.deepEqual(readBar({ bar: ["chats", "projects"], barVersion: BAR_VERSION }).bar, ["chats", "projects"]);
});

test("only the default moves Threads ahead of Inbox, including after a restart", () => {
  const saved = readBar({ barVersion: BAR_VERSION, bar: ["chats"], barLayout: [] });
  assert.deepEqual(barTabs(saved.bar, saved.barLayout), ["index", "chats", "inbox", "all"]);
  const manual = ["index", "inbox", "chats", "all"] as const;
  assert.deepEqual(barTabs(USUAL_BAR, manual), manual);
  assert.deepEqual(barTabs(["chats", "projects"]), ["index", "inbox", "chats", "projects", "all"]);
});

test("a saved bar drops unknown and duplicate pins and respects an empty choice", () => {
  assert.deepEqual(barOf(undefined), USUAL_BAR);
  assert.deepEqual(barOf("spaces"), USUAL_BAR);
  assert.deepEqual(barTabs(readBar({ bar: [] }).bar), ["index", "inbox", "all"]);
  assert.deepEqual(barOf(["spaces", "settings", "index", "inbox", "spaces", 7, "all"]), ["spaces"]);
  assert.deepEqual(barOf(["market", "work", "spaces", "chats"]), ["market", "work"]);
  assert.deepEqual(barOf(["market", "home", "spaces"]), ["market", "spaces"]);
  assert.deepEqual(barOf(["home"]), []);
});

test("a phone that saved the old five-tab order keeps its first two optional tabs", () => {
  assert.deepEqual(barFromOrder(["index", "chats", "spaces", "work", "market"]), USUAL_BAR);
  assert.deepEqual(barFromOrder(["index", "chats"]), USUAL_BAR);
  assert.deepEqual(barFromOrder(["work", "chats", "index", "spaces", "market"]), ["work", "chats"]);
  assert.deepEqual(barFromOrder(["market", "nope", "market", "spaces"]), ["market", "spaces"]);
});

test("a full bar gives up its last optional tab, never the new pin", () => {
  assert.deepEqual(withPin(["spaces"], "chats", 1), { bar: ["spaces", "chats"], bumped: null });
  assert.deepEqual(withPin(["spaces", "work"], "work", 0), { bar: ["work", "spaces"], bumped: null });
  assert.deepEqual(withPin(["spaces", "work"], "market", 0), { bar: ["market", "spaces"], bumped: "work" });
  assert.deepEqual(withPin(["spaces", "work"], "market", 99), { bar: ["spaces", "market"], bumped: "work" });
  assert.deepEqual(withoutPin(["spaces", "chats"], "chats"), ["spaces"]);
});

test("a pinned tab moves one place along and stops at either end", () => {
  assert.deepEqual(withPinMoved(["spaces", "chats"], "chats", -1), ["chats", "spaces"]);
  assert.deepEqual(withPinMoved(["spaces", "chats"], "spaces", 1), ["chats", "spaces"]);
  assert.equal(withPinMoved(["spaces", "chats"], "spaces", -1), null);
  assert.equal(withPinMoved(["spaces", "work"], "work", 1), null);
  assert.equal(withPinMoved(["spaces"], "market", 1), null);
});

test("every tab can move, but only pins can leave the bar", () => {
  const layout = moveTab(moveTab(barTabs(USUAL_BAR), "index", 3), "all", 0);
  assert.deepEqual(layout, ["all", "chats", "inbox", "index"]);
  assert.deepEqual(barTabs(USUAL_BAR, barLayoutOf([...layout, "unknown", "index"])), layout);
  assert.deepEqual(barTabs(["projects", "chats"], layout), ["all", "projects", "chats", "inbox", "index"]);
  for (const id of ["index", "inbox", "all"] as const) assert.deepEqual(moveTab(layout, id, null), layout);
  assert.deepEqual(moveTab(layout, "chats", null), ["all", "inbox", "index"]);
  assert.deepEqual(moveTab([...layout, "work"], "market", 0), ["market", "all", "chats", "inbox", "index"]);
  assert.deepEqual(barLayoutOf(["chats", "index", "all"]), []);
});
