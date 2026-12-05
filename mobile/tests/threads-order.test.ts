// The Threads list's order on the phone (shared with the desktop app, desktop/src/shared/threadsOrder.ts):
// chats with a turn under way first, newest made first; the rest by when they last finished; `time`
// stands in on a computer that sends neither. And the chip order, synced with the computer.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatSummary } from "../src/link/types";
import { arrangeChats, arrangeChatsFlat, chatChips, withChipAt, withChipMoved } from "../src/features/chat/sections";
import { orderThreads } from "../src/features/chat/threadsOrder";
import { chatChipOrderField, cleanChatChipOrder } from "../link-host/settings-sync.mjs";
import { MEMBER_VIEW_PREFERENCE_FIELDS } from "../link-host/team.mjs";

const now = new Date(2026, 11, 5, 18).getTime();
const hour = 3600000;
const chat = (id: string, more: Partial<ChatSummary> = {}): ChatSummary => ({ id, botId: "pip", title: id, time: now - hour, count: 1, ...more });
const ids = (list: { id: string }[]) => list.map((one) => one.id);

test("working chats first, newest made first; then the rest by latest completion", () => {
  const chats = [
    chat("early-finished-late", { createdAt: now - 6 * hour, completedAt: now - hour, time: now - hour }),
    chat("late-finished-early", { createdAt: now - 3 * hour, completedAt: now - 2 * hour, time: now - 2 * hour }),
    chat("working-old", { createdAt: now - 9 * hour, completedAt: now - 8 * hour, time: now }),
    chat("working-new", { createdAt: now - 30 * 60000, time: now - 30 * 60000 }),
  ];
  const active = new Set(["working-old", "working-new"]);
  assert.deepEqual(ids(orderThreads(chats, active)), ["working-new", "working-old", "early-finished-late", "late-finished-early"]);
  const [recent] = arrangeChatsFlat(chats, undefined, { active });
  assert.deepEqual(ids(recent!.chats), ["working-new", "working-old", "early-finished-late", "late-finished-early"]);
});

test("a computer without createdAt and completedAt orders by time", () => {
  const older = [chat("a", { time: now - 3 * hour }), chat("b", { time: now - hour }), chat("c", { time: now - 2 * hour })];
  assert.deepEqual(ids(arrangeChatsFlat(older, undefined)[0]!.chats), ["b", "c", "a"]);
  assert.deepEqual(ids(arrangeChatsFlat(older, undefined, { active: new Set(["a"]) })[0]!.chats), ["a", "b", "c"]);
});

test("the grouped list keeps a working chat in Today and active first inside its section", () => {
  const sections = [{ id: "cs_w", name: "Work" }];
  const chats = [
    chat("done", { sectionId: "cs_w", completedAt: now - hour, time: now - hour }),
    chat("busy", { sectionId: "cs_w", createdAt: now - 5 * 86400000, completedAt: now - 5 * 86400000, time: now }),
    chat("stale-working", { createdAt: now - 4 * 86400000, completedAt: now - 4 * 86400000, time: now - 4 * 86400000 }),
  ];
  const active = new Set(["busy", "stale-working"]);
  const groups = arrangeChats(chats, sections, now, { active });
  assert.deepEqual(groups.map((group) => [group.title, ids(group.chats)]), [
    ["Work", ["busy", "done"]],
    ["Today", ["stale-working"]],
  ]);
});

test("the chip order keeps chips the phone doesn't show (the desktop's Archived), so both apps share it", () => {
  const sections = [{ id: "cs_1", name: "Work" }];
  const chips = chatChips(sections, 0, true, 0, ["archived", "section:cs_1"]);
  assert.deepEqual(chips.map((chip) => chip.value), ["section:cs_1", "all", "unread", "running"], "the leftmost the phone has opens first");
  const saved = ["archived", "section:cs_1"];
  assert.deepEqual(withChipAt(chips, "running", 0, saved), ["running", "section:cs_1", "all", "unread", "archived"]);
  assert.deepEqual(withChipMoved(chips, "all", -1, saved), ["all", "section:cs_1", "unread", "running", "archived"]);
  assert.equal(withChipMoved(chips, "section:cs_1", -1, saved), null);
  // A deleted section's id in the saved order is skipped; the next chip becomes the default view.
  assert.deepEqual(chatChips([], 0, true, 0, ["section:cs_1", "running"]).map((chip) => chip.value)[0], "running");
});

test("chatChipOrder is checked on the computer and kept per person", () => {
  assert.deepEqual(chatChipOrderField(["all", "all", "section:x"]), ["all", "section:x"]);
  assert.deepEqual(chatChipOrderField(undefined), []);
  assert.throws(() => chatChipOrderField("all"));
  assert.deepEqual(cleanChatChipOrder(["a", 1, "a"]), ["a"]);
  assert.ok(MEMBER_VIEW_PREFERENCE_FIELDS.includes("chatChipOrder"));
});

test("the host's own window calls pass section rules and a chat to file, and read rule matches", async () => {
  const { LinkHost } = await import("../link-host/index.mjs");
  const calls: unknown[][] = [];
  const fake = {
    chatSections: {
      add: (...a: unknown[]) => (calls.push(["add", ...a]), "cs_1"),
      rename: (...a: unknown[]) => (calls.push(["rename", ...a]), null),
      matches: () => ({ owner: { c1: ["cs_1"] }, m1: { c2: ["cs_2"] } }),
    },
  };
  const filters = { keywords: ["deploy"], botIds: ["pip"] };
  assert.equal(LinkHost.prototype.addChatSection.call(fake, "owner", "Ops", filters, "c1"), "cs_1");
  LinkHost.prototype.renameChatSection.call(fake, "owner", "cs_1", "Ops", filters);
  assert.deepEqual(calls, [["add", "owner", "Ops", filters, "c1"], ["rename", "owner", "cs_1", "Ops", filters]]);
  assert.deepEqual(LinkHost.prototype.chatSectionMatchesFor.call(fake, "owner", []), { c1: ["cs_1"] });
  assert.deepEqual(LinkHost.prototype.chatSectionMatchesFor.call(fake, "nobody", []), {});
});
