// What a chat holds across a remount of its screen (a layout change), and what is let go when the
// person really leaves it: the draft, a send that seemed to fail, and the archive of an empty chat.
import assert from "node:assert/strict";
import test from "node:test";
import { phoneModule } from "./render-phone";

function load() {
  const resets: (() => void)[] = [];
  const split = phoneModule("../src/features/chat/split", { "@/state/link": {}, "./navigate": {} });
  const keep = phoneModule("../src/features/chat/continuity", {
    "@/state/store": { onComputerChange: (reset: () => void) => void resets.push(reset) },
    "./split": split,
  });
  return { ...keep, ...split, changeComputer: () => resets.forEach((reset) => reset()) };
}

test("a remount within the grace keeps the chat: nothing is archived until the last screen is really gone", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const keep = load();
  const left: string[] = [];
  const release = keep.holdChat("c", () => left.push("first"));
  release();
  t.mock.timers.tick(keep.LEAVE_GRACE / 2);
  const again = keep.holdChat("c", () => left.push("second"));
  t.mock.timers.tick(keep.LEAVE_GRACE * 2);
  assert.deepEqual(left, [], "folding or unfolding is not leaving");
  again();
  again();
  t.mock.timers.tick(keep.LEAVE_GRACE);
  assert.deepEqual(left, ["second"], "left once, by the screen that was there last");
});

test("a chat written in is never archived on leaving", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const keep = load();
  const left: string[] = [];
  const release = keep.holdChat("c", () => left.push("c"));
  keep.markWrote("c");
  release();
  keep.holdChat("c", () => left.push("c"))();
  t.mock.timers.tick(keep.LEAVE_GRACE);
  assert.deepEqual(left, [], "what was written outlives the remount");
});

test("one draft per chat: a late failed send lands in the screen on show now, and survives a real departure", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const keep = load();
  const first = keep.holdChat("c", () => {});
  const before = keep.draftStore("c");
  first();
  const second = keep.holdChat("c", () => {});
  assert.equal(keep.draftStore("c"), before, "the remounted screen edits the same draft");
  keep.draftStore("c").setState("new words");
  keep.restoreDraft("c", "what failed");
  assert.equal(keep.draftStore("c").getState(), "what failed\nnew words");
  assert.equal(keep.drafts.get("c")?.text, "what failed\nnew words");

  keep.draftStore("c").setState("");
  second();
  t.mock.timers.tick(keep.LEAVE_GRACE);
  assert.notEqual(keep.draftStore("c"), before, "released on a genuine departure");
  keep.restoreDraft("other", "late");
  assert.equal(keep.drafts.get("other")?.text, "late", "a failure after leaving is still put back for next time");
});

test("a send that seemed to fail is remembered per chat until it lands or the draft changes", () => {
  const keep = load();
  const unsure = { text: "hi", message: "hi", before: { length: 2, waiting: 0 } };
  keep.setUnsure("c", unsure);
  assert.equal(keep.useUnsureSends.getState()["c"], unsure);
  assert.equal(keep.useUnsureSends.getState()["d"], undefined, "no leak into another chat");
  keep.setUnsure("c", null);
  assert.equal("c" in keep.useUnsureSends.getState(), false);
});

test("another computer starts clean: no pending leave runs, no draft store or unsure send carries over", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const keep = load();
  const left: string[] = [];
  const before = keep.draftStore("c");
  before.setState("computer one");
  const pending = keep.computerEpoch();
  keep.useChatSplit.setState({ id: "c", pin: "one", pushed: "old" });
  keep.acceptDraftAttachment("c", () => {});
  keep.holdChat("c", () => left.push("c"))();
  keep.setUnsure("c", { text: "x", message: "x", before: { length: 0, waiting: 0 } });
  keep.changeComputer();
  t.mock.timers.tick(keep.LEAVE_GRACE);
  assert.deepEqual(left, [], "never archives on the wrong computer");
  assert.deepEqual(keep.useUnsureSends.getState(), {});
  assert.notEqual(keep.computerEpoch(), pending);
  assert.equal(keep.draftAttachmentTarget("c"), undefined);
  assert.equal(keep.useChatSplit.getState().id, null);
  assert.equal(keep.useChatSplit.getState().pin, undefined);
  assert.equal(keep.draftStore("c").getState(), "");
  before.setState("late change");
  assert.equal(keep.drafts.has("c"), false);
});

test("a late failure returns the quote to the active composer without replacing a newer reply", t => {
  const chat = load();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  chat.holdChat("c", () => {})();
  t.mock.timers.tick(chat.LEAVE_GRACE + 1);
  const quote = chat.quoteStore("c");
  const changes: string[] = [];
  quote.subscribe((next: string) => changes.push(next));
  chat.restoreQuote("c", "replying to the first message");
  assert.deepEqual(changes, ["replying to the first message"]);
  quote.setState("newer quote");
  chat.restoreQuote("c", "older quote");
  assert.equal(quote.getState(), "newer quote");
  chat.changeComputer();
  assert.equal(chat.quoteStore("c").getState(), "");
});
