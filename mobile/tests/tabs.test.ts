import assert from "node:assert/strict";
import { test } from "node:test";
import { BAR_MAX, barLayoutOf, moveTab, barFromOrder, barFromSidebar, barOf, barTabs, botTabLabel, USUAL_BAR, withoutPin, withPin, withPinMoved } from "../src/state/tabs";

test("a phone-only Projects pin survives the desktop default and a full custom menu", () => {
  assert.deepEqual(barFromSidebar(USUAL_BAR, ["chats", "work"]), ["chats", "projects"]);
  assert.deepEqual(barFromSidebar(["chats", "projects", "market"], ["spaces", "market", "work"]), ["spaces", "projects", "market"]);
  assert.deepEqual(barFromSidebar(["chats"], ["work", "spaces"]), ["work", "spaces"]);
});

test("a saved bar is made whole: unknown names dropped, each tab once, three at most", () => {
  assert.deepEqual(barOf(undefined), USUAL_BAR);
  assert.deepEqual(barOf("spaces"), USUAL_BAR);
  assert.deepEqual(barOf([]), [], "an empty bar is a choice: the bot and All alone");
  assert.deepEqual(barOf(["spaces", "settings", "index", "spaces", 7, "all"]), ["spaces"]);
  assert.deepEqual(barOf(["market", "work", "spaces", "chats"]), ["market", "work", "spaces"]);
  // Home was a tab to pin once. It is the first tab's other look now (prefs.mainChat): a bar that
  // names it loses it, and the bar every phone started with then becomes the usual one.
  assert.deepEqual(barOf(["chats", "work"]), ["chats", "work"], "an existing phone keeps Work on its bar");
  assert.deepEqual(barOf(["home", "work"]), USUAL_BAR);
  assert.deepEqual(barOf(["market", "home", "spaces"]), ["market", "spaces"]);
  assert.deepEqual(barOf(["home"]), []);
});

test("Inbox is the default first tab, without overriding an explicit arrangement", () => {
  assert.deepEqual(barTabs([]), ["index", "all"]);
  assert.deepEqual(barTabs(USUAL_BAR, true), ["index", "chats", "projects", "all"]);
  assert.deepEqual(barTabs(USUAL_BAR, true, ["chats", "index", "projects", "all"]), ["chats", "index", "projects", "all"]);
  assert.deepEqual(barTabs(["market", "chats"], true), ["index", "market", "chats", "all"]);
  assert.deepEqual(barTabs(["chats", "work"]), ["index", "chats", "work", "all"]);
  assert.equal(barTabs(["spaces", "chats", "work"]).length, BAR_MAX + 2);
});

test("a phone that saved the old order of five tabs keeps the first three of an order it chose", () => {
  assert.deepEqual(barFromOrder(undefined), USUAL_BAR);
  assert.deepEqual(barFromOrder(["index", "chats", "spaces", "work", "market"]), USUAL_BAR, "the usual order was never a choice");
  assert.deepEqual(barFromOrder(["index", "chats"]), USUAL_BAR, "a short list is made whole first");
  assert.deepEqual(barFromOrder(["work", "chats", "index", "spaces", "market"]), ["work", "chats", "spaces"], "the old Home is the first tab's other look now, and no tab to pin");
  assert.deepEqual(barFromOrder(["market", "nope", "market", "spaces"]), ["market", "spaces", "chats"]);
});

test("a tab is pinned at a place, and a full bar gives up its last one", () => {
  assert.deepEqual(withPin(["spaces", "work"], "chats", 1), { bar: ["spaces", "chats", "work"], bumped: null });
  assert.deepEqual(withPin(["spaces", "work"], "work", 0), { bar: ["work", "spaces"], bumped: null }, "a tab already on the bar only moves");
  assert.deepEqual(withPin(["spaces", "chats", "work"], "market", 0), { bar: ["market", "spaces", "chats"], bumped: "work" });
  assert.deepEqual(withPin(["spaces", "chats", "work"], "market", 99), { bar: ["spaces", "chats", "market"], bumped: "work" }, "never the one just pinned");
  assert.deepEqual(withoutPin(["spaces", "chats", "work"], "chats"), ["spaces", "work"]);
});

test("a pinned tab moves one place along and stops at either end", () => {
  assert.deepEqual(withPinMoved(["spaces", "chats", "work"], "chats", -1), ["chats", "spaces", "work"]);
  assert.deepEqual(withPinMoved(["spaces", "chats", "work"], "chats", 1), ["spaces", "work", "chats"]);
  assert.equal(withPinMoved(["spaces", "chats", "work"], "spaces", -1), null);
  assert.equal(withPinMoved(["spaces", "chats", "work"], "work", 1), null);
  assert.equal(withPinMoved(["spaces"], "market", 1), null, "not on the bar");
});

test("the first tab is named for its bot when the name is one short word", () => {
  assert.equal(botTabLabel("Pip"), "Pip");
  assert.equal(botTabLabel("  Chief of Staff "), "Chief");
  assert.equal(botTabLabel("Coding partner"), "Coding");
  assert.equal(botTabLabel("Superintendent"), "Bot", "a long word would widen the tab");
  assert.equal(botTabLabel(""), "Bot");
  assert.equal(botTabLabel(undefined), "Bot");
});

test("every tab can move across either permanent tab and the arrangement survives reload and sidebar changes", () => {
  const tabs = barTabs(USUAL_BAR, true);
  const layout = moveTab(moveTab(tabs, "index", 3), "all", 0);
  assert.deepEqual(layout, ["all", "chats", "projects", "index"]);
  assert.deepEqual(barTabs(USUAL_BAR, true, barLayoutOf([...layout, "unknown", "index"])), layout);
  assert.deepEqual(barTabs(["projects", "chats"], false, layout), ["all", "projects", "chats", "index"]);
  assert.deepEqual(barTabs(["chats"], true, layout), ["all", "chats", "index"]);
  assert.deepEqual(moveTab(layout, "index", null), layout);
  assert.deepEqual(moveTab(layout, "all", null), layout);
  assert.deepEqual(moveTab(layout, "chats", null), ["all", "projects", "index"]);
  assert.deepEqual(moveTab([...layout, "work"], "market", 0), ["market", "all", "chats", "projects", "index"]);
  assert.deepEqual(barLayoutOf(["chats", "index"]), []);
});
