// Run the same contract against the phone host and the desktop mirror.
import assert from "node:assert/strict";
import test from "node:test";

export function messagePinTests(MessagePins, { OWNER, messagePinsOf, withMessagePins }) {
  function setup(chat, members = []) {
    let team = { views: {}, chats: {}, members };
    const pins = new MessagePins({ team: () => team, setTeam: next => { team = next; }, chats: () => [chat] });
    return { pins, saved: () => messagePinsOf(team, OWNER, chat.id) };
  }

  const mainChat = () => ({
    id: "c1", main: true, activeFork: "original",
    forks: [{ id: "original", name: "Original" }, { id: "old", name: "Old" }],
    messages: [
      { role: "user", text: "Keep this", time: 11 },
      { role: "assistant", content: "Fallback content", time: 12 },
    ],
    savedForks: { old: { messages: [{ role: "user", text: "Old message", time: 21 }] } },
    createdBy: OWNER,
  });

  test("message pins are private, keyed by fork and index, and remove without rereading a message", () => {
    const chat = mainChat();
    const { pins, saved } = setup(chat);
    assert.equal(pins.set(OWNER, "c1", 0, true, 11, "original"), null);
    assert.equal(pins.set(OWNER, "c1", 0, true, 11, "original"), null, "adding twice is idempotent");
    assert.equal(pins.set(OWNER, "c1", 0, true, null, null), null, "wire null optionals use the active main fork");
    assert.equal(saved()[0].fork, "original");
    assert.equal(pins.set(OWNER, "c1", 1, true, 12, "original"), null);
    assert.equal(saved()[1].preview, "Fallback content");
    assert.equal(pins.set(OWNER, "c1", 0, true, 21, "old"), null);
    assert.deepEqual(saved().map((pin) => [pin.fork, pin.index]), [["original", 0], ["original", 1], ["old", 0]]);
    chat.messages.length = 0;
    chat.forks = [{ id: "original", name: "Original" }];
    delete chat.savedForks.old;
    assert.equal(pins.set(OWNER, "c1", 0, false, 21, "old"), null, "a deleted message can be removed by its saved identity");
    assert.deepEqual(saved().map((pin) => [pin.fork, pin.index]), [["original", 0], ["original", 1]]);
    assert.deepEqual(withMessagePins([{ id: "c1" }, { id: "c2" }], { c1: saved() }), [
      { id: "c1", messagePins: saved() }, { id: "c2", messagePins: [] },
    ]);
  });

  test("adding a pin checks access, source index, time and fork", () => {
    const source = { ...mainChat(), messages: [{ role: "user", text: "One", time: 1 }] };
    const { pins } = setup(source, [{ id: "m1" }]);
    assert.throws(() => pins.set(OWNER, "c1", 1, true, undefined, "original"), /message.*available/i);
    assert.throws(() => pins.set(OWNER, "c1", 0, true, 2, "original"), /message changed/i);
    assert.throws(() => pins.set(OWNER, "c1", 0, true, 1, "gone"), /fork/i);
    assert.throws(() => pins.set("m1", "c1", 0, true, 1), /chat no longer exists/i);
  });

  test("an omitted fork on a fresh main chat uses its active fork", () => {
    const main = { id: "fresh-main", main: true, activeFork: "active/fork", forks: [{ id: "active/fork", name: "Current" }], messages: [{ role: "user", text: "Current", time: 4 }], createdBy: OWNER };
    const { pins, saved } = setup(main);
    pins.set(OWNER, "fresh-main", 0, true, null, null);
    assert.equal(saved()[0].fork, "active/fork");
  });

  test("non-main wire null optionals keep a forkless pin and media gets a readable preview", () => {
    const ordinary = { id: "ordinary", messages: [
      { role: "user", text: "", attachments: [{ name: "photo.png", path: "/photo.png" }] },
      { role: "assistant", text: "", actionCard: { title: "Approve deployment" } },
      { role: "assistant", text: "" },
    ], createdBy: OWNER };
    const { pins, saved } = setup(ordinary);
    assert.equal(pins.set(OWNER, "ordinary", 0, true, null, null), null);
    assert.equal(pins.set(OWNER, "ordinary", 1, true, null, null), null);
    assert.equal(pins.set(OWNER, "ordinary", 2, true, null, null), null);
    assert.deepEqual(saved().map((pin) => pin.preview), ["photo.png", "Approve deployment", "Message"]);
    assert.ok(!saved()[0].fork);
  });

  test("a changed message timestamp replaces a stale pin and protects replacement removal", () => {
    const source = { id: "rewrite", messages: [{ role: "user", text: "Before", time: 1 }], createdBy: OWNER };
    const { pins, saved } = setup(source);
    pins.set(OWNER, "rewrite", 0, true, 1, null);
    const before = saved()[0];
    source.messages[0] = { role: "user", text: "After", time: 2 };
    pins.set(OWNER, "rewrite", 0, true, 2, null);
    const after = saved()[0];
    assert.equal(after.preview, "After");
    assert.equal(after.time, 2);
    assert.ok(after.pinnedAt >= before.pinnedAt);
    pins.set(OWNER, "rewrite", 0, false, 1, null);
    assert.equal(saved().length, 1);
    pins.set(OWNER, "rewrite", 0, false, 2, null);
    assert.equal(saved().length, 0);
  });
}
