// A held message's drawer (src/features/chat/messageMenu.ts): its reactions, its groups in order,
// and the same reactions as the computer's drawer.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { act, createElement as el, type ReactElement } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { MORE_REACTIONS, messageMenuGroups, QUICK_REACTIONS, sentLine, type MessageMenuActions } from "../src/features/chat/messageMenu";
import { buildMessageReminderInput, reminderPresets, validateReminderDateTime } from "../src/features/chat/messageReminder";

const nothing = () => {};
const ids = (actions: MessageMenuActions, extra: object = {}) => messageMenuGroups({ actions, ...extra }).map((group) => group.map((item) => item.id));
const label = (actions: MessageMenuActions, id: string, extra: object = {}) =>
  messageMenuGroups({ actions, ...extra }).flat().find((item) => item.id === id)?.label;

test("two rows of six: eleven reactions and the place that opens more", () => {
  assert.deepEqual([...QUICK_REACTIONS], ["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👏", "🙏", "🤔", "👀"]);
  assert.equal(new Set([...QUICK_REACTIONS, ...MORE_REACTIONS]).size, QUICK_REACTIONS.length + MORE_REACTIONS.length, "no emoji twice");
  for (const emoji of [...QUICK_REACTIONS, ...MORE_REACTIONS]) assert.match(emoji, /^\p{Extended_Pictographic}/u, emoji + " is one emoji");
});

test("a bot's reply: the chat's group, then the words' group", () => {
  const all: MessageMenuActions = { react: nothing, reply: nothing, fork: nothing, markUnread: nothing, pin: nothing, copy: nothing, read: nothing, stop: nothing, select: nothing, share: nothing };
  assert.deepEqual(ids(all), [["reply", "fork", "unread", "pin"], ["copy", "read", "select", "share"]]);
  assert.equal(label(all, "fork"), "Fork from here");
  assert.equal(label(all, "pin"), "Pin message");
  assert.equal(label(all, "pin", { pinned: true }), "Unpin message");
  // While it is read aloud, the item stops it.
  assert.deepEqual(ids(all, { reading: true })[1], ["copy", "stop", "select", "share"]);
});

test("a fork is one choice, a new chat, and a turn under way holds it", () => {
  const main: MessageMenuActions = { reply: nothing, fork: nothing, busy: true, copy: nothing };
  const items = messageMenuGroups({ actions: main }).flat();
  assert.deepEqual(items.map((item) => [item.label, !!item.disabled]), [["Reply", false], ["Fork from here", true], ["Copy message", false]]);
});

test("a hold on a link puts the link's choices first; one that can't be opened has no Open link", () => {
  const link = { title: "example.com", open: nothing, copy: nothing, share: nothing };
  assert.deepEqual(ids({ copy: nothing, reply: nothing, link })[0], ["link-open", "link-copy", "link-share"]);
  assert.deepEqual(ids({ copy: nothing, link: { ...link, open: undefined } })[0], ["link-copy", "link-share"]);
});

test("a hold on a card puts Save card as image prominently in its own group", () => {
  const groups = ids({ copy: nothing, reply: nothing, saveCardImage: nothing });
  assert.deepEqual(groups, [["save-card-image"], ["reply"], ["copy"]]);
  assert.equal(label({ copy: nothing, saveCardImage: nothing }, "save-card-image"), "Save card as image");
  // With both a link and a card, link choices stay first and card save follows immediately.
  const link = { title: "example.com", open: nothing, copy: nothing, share: nothing };
  assert.deepEqual(ids({ copy: nothing, link, saveCardImage: nothing }), [
    ["link-open", "link-copy", "link-share"],
    ["save-card-image"],
    ["copy"],
  ]);
});

test("Turn activity sits in its own group before chat actions and carries summary and danger tone", () => {
  const actions: MessageMenuActions = {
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
  const seen: string[] = [];
  const actions: MessageMenuActions = { copy: nothing, copyFormat: (fmt) => seen.push(fmt) };
  assert.deepEqual(ids(actions), [["copy"]]);
  actions.copyFormat?.("imessage");
  assert.deepEqual(seen, ["imessage"]);
});

test("Copy message is always there, and an empty group is left out", () => {
  assert.deepEqual(ids({ copy: nothing }), [["copy"]]);
});

test("when it was sent, as the drawer's foot says it", () => {
  const line = sentLine(new Date(2026, 10, 28, 11, 53).getTime());
  assert.match(line, /2026/);
  assert.match(line, / at /);
  assert.match(line, /11:53/);
});

test("the computer's drawer offers the same reactions", { skip: !existsSync(new URL("../../desktop/src/messageMenu.ts", import.meta.url)) }, () => {
  const desktop = readFileSync(new URL("../../desktop/src/messageMenu.ts", import.meta.url), "utf8");
  const list = (name: string) => {
    const found = new RegExp("export const " + name + " = (\\[[^\\]]*\\])").exec(desktop)?.[1] ?? "[]";
    return JSON.parse(found.replace(/,\s*\]$/, "]"));
  };
  assert.deepEqual(list("QUICK_REACTIONS"), [...QUICK_REACTIONS]);
  assert.deepEqual(list("MORE_REACTIONS"), [...MORE_REACTIONS]);
});

test("Remind me sits right after Reply and builds a self-destructing one-time reminder", () => {
  const actions: MessageMenuActions = { reply: nothing, remind: { schedule: nothing }, fork: nothing, copy: nothing };
  assert.deepEqual(ids(actions), [["reply", "remind", "fork"], ["copy"]]);
  assert.equal(label(actions, "remind"), "Remind me");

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
  assert.deepEqual(direct.deliver, { to: "chat", chatId: "c1" });
  assert.equal(direct.deleteAfterRun, true);
  assert.equal(direct.notify, true);

  const shared = buildMessageReminderInput({
    chat: { id: "g1", title: "Family chat", botId: "gordie", invited: ["destery"] },
    message: { role: "user", text: "Pick up groceries", time: now.getTime() },
    when: { date: "2026-12-02", time: "16:00" },
    timezone: "America/Chicago",
  });
  assert.deepEqual(shared.deliver, { to: "chat" });
  assert.equal(shared.deleteAfterRun, true);
});

test("Track this sits after Remind me, only where the chat offers it", () => {
  const actions: MessageMenuActions = { reply: nothing, remind: { schedule: nothing }, track: nothing, fork: nothing, copy: nothing };
  assert.deepEqual(ids(actions), [["reply", "remind", "track", "fork"], ["copy"]]);
  assert.equal(label(actions, "track"), "Track this");
  assert.deepEqual(ids({ reply: nothing, copy: nothing }), [["reply"], ["copy"]]);
});

/** The drawer itself, on native views that only keep their props. */
async function drawer(t: TestContext, actions: MessageMenuActions) {
  let closed = 0;
  const useMessageMenu = create(() => ({ target: { actions } }));
  const { default: Sheet } = phoneModule("../src/features/chat/MessageSheet", {
    expo: { requireNativeView: () => "Native", requireOptionalNativeModule: () => null },
    "expo-router": { router: { back: () => { closed++; } } },
    "lucide-react-native": new Proxy({}, { get: (_, name) => String(name) }),
    "react-native": { Alert: {}, Platform: { OS: "ios" }, ScrollView: "ScrollView", TextInput: "TextInput", View: "View" },
    "@/ui": { Button: "Button", Group: "Group", IconButton: "IconButton", Row: (props: { action?: ReactElement }) => el("Row" as never, props, props.action), T: "T", Tap: "Tap", haptic: { tap() {}, select() {} }, radius: {}, space: {}, useTheme: () => ({ colors: {} }) },
    "@/features/work/bits": { dateToDay: () => "2026-12-02", dateToTime: () => "09:00", dayLabel: (day: string) => day, dayToDate: () => new Date(), timeToDate: () => new Date(), InlinePicker: "InlinePicker", openAndroidPicker: () => false },
    "./messageExport": { COPY_FORMATS: [{ id: "markdown", label: "Markdown", description: "Keeps the formatting" }] },
    "./messageMenuOpen": { useMessageMenu },
  }) as { default: () => ReactElement };
  const { root, unmount } = await mount(el(Sheet));
  t.after(unmount);
  const all = (type: string) => root.root.findAll((node) => (node.type as unknown) === type);
  return { row: (title: string) => all("Row").find((node) => node.props.title === title)?.props, button: (title: string) => all("Button").find((node) => node.props.title === title)?.props,
    icon: () => all("IconButton")[0]!.props, said: () => all("T").map((node) => [node.props.children].flat().join("")), closed: () => closed };
}

test("the copy formats open from a button beside Copy message, and from a hold", async (t) => {
  const copied: string[] = [];
  const sheet = await drawer(t, { copy: nothing, copyFormat: (format) => void copied.push(format) });
  assert.equal(sheet.row("Copy message").subtitle, undefined);
  assert.deepEqual([sheet.icon().label, sheet.icon().size, sheet.icon().accessibilityState], ["Copy formats", 44, { expanded: false }]);
  await act(async () => sheet.icon().onPress());
  assert.ok(sheet.row("Markdown"));
  assert.equal(sheet.closed(), 0, "opening the formats leaves the drawer");
  await act(async () => sheet.icon().onPress());
  assert.equal(sheet.row("Markdown"), undefined);
  await act(async () => sheet.row("Copy message").onLongPress());
  assert.ok(sheet.row("Markdown"));
});

test("a reminder is one tap on a time, and Set reminder shows once a time of your own is picked", async (t) => {
  for (const autoDelete of [true, false]) {
    const set: unknown[] = [];
    const sheet = await drawer(t, { copy: nothing, remind: { autoDelete, schedule: (when) => void set.push(when) } });
    await act(async () => sheet.row("Remind me").onPress());
    assert.ok(sheet.said().includes("Pick a time"));
    assert.equal(sheet.said().includes("It stays in your flows."), !autoDelete, "said only where the reminder is not removed by itself");
    assert.equal(sheet.button("Set reminder"), undefined);
    await act(async () => sheet.row("Date").onPress());
    assert.ok(sheet.button("Set reminder"));
    await act(async () => sheet.row("1 hour").onPress());
    assert.equal(set.length, 1);
    assert.equal(sheet.closed(), 1);
  }
});
