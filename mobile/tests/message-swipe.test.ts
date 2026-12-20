// Swiping a message: right replies, left peeks at its time (src/features/chat/messageSwipe.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { MESSAGE_SWIPE, peekOpacity, swipeDrawn, swipeRelease, swipeStartsAt } from "../src/features/chat/messageSwipe";

test("a swipe never starts on the back-swipe edge, the drawer's edge or the scroll timeline", () => {
  const width = 390;
  assert.equal(swipeStartsAt(10, width), false, "left edge: back swipe and drawer pan");
  assert.equal(swipeStartsAt(MESSAGE_SWIPE.EDGE_GUARD, width), true);
  assert.equal(swipeStartsAt(200, width), true);
  assert.equal(swipeStartsAt(width - 20, width), false, "right edge: the scroll timeline's bar");
  assert.equal(swipeStartsAt(width - MESSAGE_SWIPE.TIMELINE_GUARD, width), true);
});

test("beside iPhone Duo's side rail the back-swipe edge is the page's own, and a swipe starts past it", () => {
  const width = 951;
  const rail = { leading: 84, trailing: 0 };
  assert.equal(swipeStartsAt(84 + 10, width, false, rail), false, "the first points past the rail are Back's");
  assert.equal(swipeStartsAt(84 + MESSAGE_SWIPE.EDGE_GUARD, width, false, rail), true);
  assert.equal(swipeStartsAt(width - MESSAGE_SWIPE.TIMELINE_GUARD, width, false, rail), true, "no rail on the other side");
  assert.equal(swipeStartsAt(width - 84 - 10, width, true, rail), false, "RTL: the rail and Back are on the right");
});

test("the bubble follows the finger to the trigger, then gives less, and stops", () => {
  assert.equal(swipeDrawn(30), 30);
  assert.equal(swipeDrawn(MESSAGE_SWIPE.REPLY_X), MESSAGE_SWIPE.REPLY_X);
  assert.ok(swipeDrawn(90) < 90 && swipeDrawn(90) > MESSAGE_SWIPE.REPLY_X);
  assert.equal(swipeDrawn(1000), MESSAGE_SWIPE.MAX_X);
  assert.equal(swipeDrawn(-1000), -MESSAGE_SWIPE.MAX_X);
  assert.equal(swipeDrawn(-40), -40);
});

test("letting go past the trigger to the right replies; the time peek springs back", () => {
  assert.equal(swipeRelease(MESSAGE_SWIPE.REPLY_X, true), "reply");
  assert.equal(swipeRelease(MESSAGE_SWIPE.REPLY_X - 1, true), null);
  assert.equal(swipeRelease(200, false), null, "no reply where the chat takes no messages");
  assert.equal(swipeRelease(-200, true), null);
  assert.equal(peekOpacity(10), 0);
  assert.equal(peekOpacity(-MESSAGE_SWIPE.PEEK_X / 2), 0.5);
  assert.equal(peekOpacity(-500), 1);
});
