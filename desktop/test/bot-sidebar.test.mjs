import { test } from "node:test";
import assert from "node:assert/strict";
import { nextThreadExpiry, recentBotThreads, sidebarChannels, sidebarGroups } from "../src/shared/botSidebar.ts";
import { channelList } from "../src/shared/channel.ts";

const a = { id: "a" };
const b = { id: "b", pinned: true };
const hidden = { id: "hidden", pinned: true, hidden: true };
const c = { id: "other:c" };
const bots = [b, c, hidden, a];
const now = Date.UTC(2026, 11, 29);
const month = 30 * 86_400_000;
const chat = (id, overrides) => ({ id, botId: a.id, time: now, ...overrides });

test("only visible bots appear, in personal order after the actual primary, including when filtering", () => {
  const waiting = () => 1;
  assert.deepEqual(sidebarGroups(bots, "All bots", waiting, a.id), [
    { name: "Pinned", bots: [a, b] }, { name: "Bots", bots: [c] },
  ]);
  assert.deepEqual(sidebarGroups(bots, "Pinned", waiting, hidden.id), [{ name: "Pinned", bots: [b] }]);
  assert.deepEqual(sidebarGroups(bots, "Needs you", waiting, a.id), [{ name: "Needs you", bots: [b, c, a] }]);
  const restored = { ...hidden, hidden: false };
  assert.deepEqual(sidebarGroups([a, restored, b], "Pinned", waiting)[0].bots, [a, restored, b]);
});

test("ten most recently changed threads per visible bot, not the ten most recently pinned or created", () => {
  const chats = Array.from({ length: 12 }, (_, i) => chat(String(i), {
    time: now - 12 + i, pinned: i < 2, createdAt: now - i - 100,
  }));
  const first = chat("a-newest", { botIds: ["a", "b", "b", "hidden"] });
  const other = chat("c-only", { botId: c.id });
  const second = chat("b-next", { botId: b.id, time: now - 1 });
  const summaries = Object.freeze([other, first, ...chats, second]);
  const groups = recentBotThreads(summaries, bots, undefined, now);
  assert.deepEqual(groups.get(a.id), [first, ...chats.slice(-9).reverse()]);
  assert.deepEqual(groups.get(b.id), [first, second]);
  assert.deepEqual(groups.get(c.id), [other]);
  assert.equal(groups.has(hidden.id), false);
  assert.deepEqual([...recentBotThreads(summaries, [b], undefined, now)], [[b.id, [first, second]]]);
});

test("the interval includes exactly 30 days, expires without polling and excludes non-thread rows", () => {
  const oldest = chat("oldest", { time: now - month });
  const chats = [
    oldest, chat("old", { time: now - month - 1, pinned: true }), chat("bad", { time: NaN }),
    chat("archive", { archived: true }), chat("main", { main: true }), chat("panel", { panelId: "1" }),
    chat("topic", { topicChannel: {} }), chat("project", { projectChat: true }), chat("private", { hostDispatch: true }),
    chat("quiet", { quiet: true }),
  ];
  const quiet = chat => chat.quiet;
  const groups = recentBotThreads(chats, bots, quiet, now);
  assert.deepEqual(groups.get("a"), [oldest]);
  assert.equal(nextThreadExpiry(groups, now), 1);
  const later = recentBotThreads(chats, bots, quiet, now + 1);
  assert.equal(later.size, 0);
  assert.equal(nextThreadExpiry(later, now), undefined);
  assert.equal(nextThreadExpiry(recentBotThreads([chat("fresh")], bots, quiet, now), now), 2_147_483_647);
  assert.deepEqual(recentBotThreads(chats, bots, undefined, now + 1).get("a").map(row => row.id), ["quiet"]);
});

test("the channel section includes projects without chats, promotes pins and lists a linked topic once", () => {
  const topic = chat("topic", { topicChannel: {}, pinned: true, time: 1000 });
  const project = { id: "site", name: "Site", channel: { chatId: "topic" } };
  const chats = [chat("fresh", { topicChannel: {} }), topic, chat("closed", { topicChannel: {}, archived: true })];
  const list = channelList([project, { id: "without-chat", name: "Planning" }], chats, bots);
  assert.deepEqual(sidebarChannels(list, chats).map(({ channel, chat }) => [channel.id, chat?.id]), [
    ["site", "topic"], ["fresh", "fresh"], ["without-chat", undefined],
  ]);
});
