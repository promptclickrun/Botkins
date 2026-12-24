// A message's drawer on the computer (src/messageMenu.ts): its groups in order, and that it offers
// the phone's reactions (mobile/tests/message-menu.test.ts checks the same from the other side).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { firstEmoji, MORE_REACTIONS, messageMenuGroups, QUICK_REACTIONS } from "../src/messageMenu.ts";
import { buildMessageReminderInput, reminderPresets, validateReminderDateTime } from "../src/messageReminder.ts";

const nothing = () => {};
const ids = (actions, extra = {}) => messageMenuGroups({ actions, ...extra }).map((group) => group.map((item) => item.id));

test("a bot's reply: the chat's group, then the words' group", () => {
  const all = { react: nothing, reply: nothing, fork: nothing, markUnread: nothing, pin: nothing, copy: nothing, read: nothing, stop: nothing, select: nothing };
  assert.deepEqual(ids(all), [["reply", "fork", "unread", "pin"], ["copy", "read", "select"]]);
  assert.deepEqual(ids(all, { reading: true })[1], ["copy", "stop", "select"]);
  const pin = (pinned) => messageMenuGroups({ actions: all, pinned }).flat().find((item) => item.id === "pin").label;
  assert.equal(pin(false), "Pin chat");
  assert.equal(pin(true), "Unpin chat");
});

test("the person's own Main chat forks two ways, and a turn under way holds both", () => {
  const items = messageMenuGroups({ actions: { reply: nothing, fork: nothing, busy: true, copy: nothing } }).flat();
  assert.deepEqual(items.map((item) => [item.label, !!item.disabled]), [["Reply", false], ["Fork from here", true], ["Copy message", false]]);
});

test("a right-click on a card puts Save card as image first in its own group", () => {
  const groups = ids({ copy: nothing, reply: nothing, saveCardImage: nothing });
  assert.deepEqual(groups, [["save-card-image"], ["reply"], ["copy"]]);
  const saveItem = messageMenuGroups({ actions: { copy: nothing, saveCardImage: nothing } })
    .flat()
    .find((item) => item.id === "save-card-image");
  assert.equal(saveItem?.label, "Save card as image");
});

test("Turn activity sits in its own group before chat actions and carries summary and danger tone", () => {
  const actions = {
    copy: nothing,
    reply: nothing,
    saveCardImage: nothing,
    activity: { detail: "42s · 7 steps", run: nothing },
  };
  assert.deepEqual(ids(actions), [["save-card-image"], ["activity"], ["reply"], ["copy"]]);
  const item = messageMenuGroups({ actions }).flat().find((entry) => entry.id === "activity");
  assert.equal(item?.label, "Turn activity");
  assert.equal(item?.subtitle, "42s · 7 steps");
  assert.equal(item?.tone, undefined);

  const failedItem = messageMenuGroups({
    actions: { copy: nothing, activity: { detail: "1 step failed · 42s", failed: true, run: nothing } },
  }).flat().find((entry) => entry.id === "activity");
  assert.equal(failedItem?.subtitle, "1 step failed · 42s");
  assert.equal(failedItem?.tone, "danger");
});

test("copyFormat action is accepted alongside Copy message without altering groups", () => {
  const seen = [];
  const actions = { copy: nothing, copyFormat: (fmt) => seen.push(fmt) };
  assert.deepEqual(ids(actions), [["copy"]]);
  actions.copyFormat("pdf");
  assert.deepEqual(seen, ["pdf"]);
});

test("a typed emoji is sent as soon as there is one", () => {
  assert.equal(firstEmoji(""), null);
  assert.equal(firstEmoji("ab"), null);
  assert.equal(firstEmoji(" 🦊"), "🦊");
  assert.equal(firstEmoji("👍🏽x"), "👍🏽");
});

test("the phone offers the same quick reactions, and the emoji keyboard for the rest", { skip: !existsSync(new URL("../../mobile/src/features/chat/messageMenu.ts", import.meta.url)) }, () => {
  const phone = readFileSync(new URL("../../mobile/src/features/chat/messageMenu.ts", import.meta.url), "utf8");
  const list = (name) => JSON.parse((new RegExp("export const " + name + " = (\\[[^\\]]*\\])").exec(phone)?.[1] ?? "[]").replace(/,\s*\]$/, "]"));
  assert.deepEqual(list("QUICK_REACTIONS"), QUICK_REACTIONS);
  assert.doesNotMatch(phone, /MORE_REACTIONS/);
  assert.equal(QUICK_REACTIONS.length, 11, "two rows of six with the place that opens more");
});

test("Remind me sits right after Reply in the chat group and builds a self-destructing one-time routine", () => {
  const actions = { reply: nothing, remind: { schedule: nothing }, fork: nothing, copy: nothing };
  assert.deepEqual(ids(actions), [["reply", "remind", "fork"], ["copy"]]);
  const item = messageMenuGroups({ actions }).flat().find((entry) => entry.id === "remind");
  assert.equal(item?.label, "Remind me");

  const now = new Date(2026, 11, 1, 14, 30, 0, 0);
  const presets = reminderPresets(now);
  assert.deepEqual(
    presets.map((p) => [p.id, p.label, p.date, p.time]),
    [
      ["1h", "1 hour", "2026-12-01", "15:30"],
      ["4h", "4 hours", "2026-12-01", "18:30"],
      ["8h", "8 hours", "2026-12-01", "22:30"],
      ["tomorrow-9am", "Tomorrow at 9am", "2026-12-02", "09:00"],
      ["tomorrow-4pm", "Tomorrow at 4pm", "2026-12-02", "16:00"],
    ],
  );
  assert.equal(validateReminderDateTime("2026-12-01", "14:00", now).ok, false);
  assert.equal(validateReminderDateTime("2026-12-01", "15:00", now).ok, true);

  const direct = buildMessageReminderInput({
    chat: { id: "c1", title: "Release prep", botId: "alfie" },
    message: { role: "assistant", text: "Check TestFlight build 49 after upload.", time: now.getTime(), botId: "alfie" },
    when: { date: "2026-12-02", time: "09:00" },
    timezone: "America/Chicago",
  });
  assert.equal(direct.botId, "alfie");
  assert.deepEqual(direct.cadence, { kind: "once", date: "2026-12-02", time: "09:00" });
  assert.deepEqual(direct.deliver, { to: "chat", chatId: "c1" });
  assert.equal(direct.notify, true);
  assert.equal(direct.deleteAfterRun, true);
  assert.match(direct.prompt, /Release prep/);
  assert.match(direct.prompt, /Check TestFlight build 49/);

  // Shared/group chats route the private reminder to the person's 1:1 chat with the bot.
  const group = buildMessageReminderInput({
    chat: { id: "g1", title: "Team room", botId: "alfie", botIds: ["alfie", "glory"] },
    message: { role: "user", text: "Review PR #470", time: now.getTime() },
    when: { date: "2026-12-02", time: "16:00" },
    timezone: "America/Chicago",
  });
  assert.deepEqual(group.deliver, { to: "chat" });
  assert.equal(group.deleteAfterRun, true);
  const channel = buildMessageReminderInput({
    chat: { id: "c2", title: "Planning", botId: "alfie", botIds: ["alfie"], topicChannel: { purpose: "" } },
    message: { role: "user", text: "Check expenses", time: now.getTime() },
    when: { date: "2026-12-02", time: "16:00" },
    timezone: "America/Chicago",
  });
  assert.deepEqual(channel.deliver, { to: "chat" }, "a one-agent channel can gain members later");
});
