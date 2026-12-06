// Plain logic tests for the phone bot page: Activity rows (active, completed, chats, upcoming routines)
// and Settings group order and labels. Run with `node --import tsx --test tests/bot-page-groups.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatSummary, Panel, RunSummary } from "../src/link/types";
import {
  BOT_PAGE_TABS,
  BOT_SETTINGS_GROUPS,
  botPanelCount,
  buildBotActivity,
  type BotRoutineLike,
} from "../src/features/bots/botSettingsGroups";

const NOW = Date.UTC(2026, 11, 10, 15, 0, 0);

const makeChat = (id: string, botId: string, time: number, extra: Partial<ChatSummary> = {}): ChatSummary => ({
  id,
  botId,
  title: "Chat " + id,
  time,
  count: 2,
  ...extra,
});

const makeRun = (id: string, chatId: string, time: number, extra: Partial<RunSummary> = {}): RunSummary => ({
  id,
  chatId,
  title: "Run " + id,
  time,
  status: "Completed",
  ...extra,
});

test("bot page tabs default to Activity first, then Settings", () => {
  assert.deepEqual(
    BOT_PAGE_TABS.map((t) => [t.value, t.label]),
    [
      ["activity", "Activity"],
      ["settings", "Settings"],
    ],
  );
});

test("settings groups use exact order and labels, icon header for Brain, and never Knows/Does/Rules", () => {
  assert.deepEqual(
    BOT_SETTINGS_GROUPS.map((g) => ({ id: g.id, label: g.label, a11y: g.accessibilityLabel })),
    [
      { id: "brain", label: null, a11y: "Brain" },
      { id: "knowledge", label: "Knowledge", a11y: "Knowledge" },
      { id: "actions", label: "Actions", a11y: "Actions" },
      { id: "safety", label: "Safety", a11y: "Safety" },
      { id: "advanced", label: "Advanced", a11y: "Advanced" },
      { id: "manage", label: "Manage", a11y: "Manage" },
    ],
  );
  const banned = new Set(["Knows", "Does", "Rules"]);
  for (const group of BOT_SETTINGS_GROUPS) {
    assert.ok(!banned.has(group.label ?? ""), `banned label: ${group.label}`);
    assert.ok(!banned.has(group.accessibilityLabel), `banned accessibility label: ${group.accessibilityLabel}`);
  }
});

test("buildBotActivity puts active runs first, sorts recent runs and chats newest first, and filters other bots", () => {
  const chats: ChatSummary[] = [
    makeChat("c-active", "bot-1", NOW - 30_000, { title: "Deploy check" }),
    makeChat("c-old-run", "bot-1", NOW - 4 * 3_600_000, { title: "Older run chat" }),
    makeChat("c-new-run", "bot-1", NOW - 10 * 60_000, { title: "Newer run chat" }),
    makeChat("c-chat-only", "bot-1", NOW - 30 * 60_000, {
      title: "Architecture notes",
      last: { role: "assistant", text: "Here is the summary of options." },
    }),
    makeChat("c-archived", "bot-1", NOW - 5 * 60_000, { title: "Archived chat", archived: true }),
    makeChat("c-other", "bot-2", NOW - 1 * 60_000, { title: "Other bot chat" }),
  ];

  const runs: RunSummary[] = [
    makeRun("r-old", "c-old-run", NOW - 4 * 3_600_000, {
      title: "Morning brief",
      finished: NOW - 4 * 3_600_000 + 20_000,
      summary: "Sent 3 highlights",
    }),
    makeRun("r-active", "c-active", NOW - 30_000, {
      title: "Release check",
      status: "Working",
    }),
    makeRun("r-new", "c-new-run", NOW - 10 * 60_000, {
      title: "PR review",
      finished: NOW - 9 * 60_000,
      status: "Completed",
      summary: "Left 2 comments",
    }),
    makeRun("r-other", "c-other", NOW - 60_000, { title: "Other bot run" }),
  ];

  const out = buildBotActivity({
    botId: "bot-1",
    chats,
    runs,
    live: {
      streams: { "c-active": false },
      intents: { "c-active": "Checking build status" },
      requests: [],
      speakers: {},
    },
    now: NOW,
  });

  assert.deepEqual(
    out.active.map((row) => [row.id, row.title, row.subtitle, row.topic]),
    [["run:r-active", "Release check", "Checking build status", "active"]],
  );
  // Recent items are newest first: r-new (9m ago), c-chat-only (30m ago), r-old (4h ago).
  assert.deepEqual(
    out.recent.map((row) => row.id),
    ["run:r-new", "chat:c-chat-only", "run:r-old"],
  );
  assert.equal(out.recent[0].subtitle, "Left 2 comments");
  assert.equal(out.recent[0].timestamp, "9m");
  assert.equal(out.recent[1].subtitle, "Here is the summary of options.");
  assert.equal(out.recent[1].topic, "chat");
  assert.equal(out.recent[1].timestamp, "30m");
  assert.equal(out.recent[2].timestamp, "3h");
  // Other bot's runs/chats and archived chats never appear.
  assert.ok(!out.all.some((row) => row.chatId === "c-other" || row.chatId === "c-archived"));
});

test("buildBotActivity includes upcoming enabled routines soonest first and excludes paused or unscheduled ones", () => {
  const routines: BotRoutineLike[] = [
    {
      id: "rt-later",
      chat: { id: "rt-later", botId: "bot-1", title: "Weekly recap" },
      entry: { name: "Weekly recap", enabled: true, nextAt: NOW + 3 * 3_600_000, cadence: { kind: "daily", time: "18:00" } },
    },
    {
      id: "rt-soon",
      chat: { id: "rt-soon", botId: "bot-1", title: "Inbox sweep" },
      entry: { name: "Inbox sweep", enabled: true, nextAt: NOW + 30 * 60_000, cadence: { kind: "weekdays", time: "09:00" } },
    },
    {
      id: "rt-paused",
      chat: { id: "rt-paused", botId: "bot-1", title: "Paused routine" },
      entry: { name: "Paused routine", enabled: false, nextAt: NOW + 10 * 60_000, cadence: { kind: "daily", time: "10:00" } },
    },
    {
      id: "rt-other-bot",
      chat: { id: "rt-other-bot", botId: "bot-2", title: "Other bot routine" },
      entry: { name: "Other bot routine", enabled: true, nextAt: NOW + 5 * 60_000, cadence: { kind: "daily", time: "10:00" } },
    },
    {
      id: "rt-no-next",
      chat: { id: "rt-no-next", botId: "bot-1", title: "Finished once" },
      entry: { name: "Finished once", enabled: true, nextAt: null, cadence: { kind: "once", date: "2026-12-01", time: "09:00" } },
    },
  ];

  const out = buildBotActivity({ botId: "bot-1", routines, now: NOW });
  assert.deepEqual(
    out.upcoming.map((row) => [row.id, row.title, row.topic, row.routineId]),
    [
      ["routine:rt-soon", "Inbox sweep", "schedule", "rt-soon"],
      ["routine:rt-later", "Weekly recap", "schedule", "rt-later"],
    ],
  );
  assert.match(out.upcoming[0].subtitle, /^Weekdays at /);
  assert.ok(out.upcoming[0].timestamp.length > 0);
});

test("buildBotActivity returns empty lists when a bot has no runs, chats, or routines", () => {
  const out = buildBotActivity({ botId: "bot-empty", runs: [], chats: [], routines: [], now: NOW });
  assert.deepEqual(out, { active: [], recent: [], upcoming: [], all: [] });
});

test("botPanelCount counts only non-hidden panels owned by the bot", () => {
  const panels: Pick<Panel, "botId" | "hidden">[] = [
    { botId: "bot-1", hidden: false },
    { botId: "bot-1", hidden: true },
    { botId: "bot-1", hidden: false },
    { botId: "bot-2", hidden: false },
  ];
  assert.equal(botPanelCount(panels, "bot-1"), 2);
  assert.equal(botPanelCount(panels, "bot-2"), 1);
  assert.equal(botPanelCount(undefined, "bot-1"), 0);
});
