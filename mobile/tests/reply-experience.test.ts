import test from "node:test";
import assert from "node:assert/strict";
import type { Run } from "../src/link/types";
import { chatTimeline, inlineFinishedFolds, type Item, type TimelineInput } from "../src/features/chat/turn";
import { replyParts } from "../src/features/chat/replyParts";
import { inkRuns } from "../src/features/chat/replyStream";
import { toolLine } from "../src/features/chat/chatActivity";
import { holdsCard } from "../src/features/chat/feedModel";

test("the work line remains above the first words and belongs to the saved reply on completion", () => {
  const run = { id: "r1", title: "Search", chatId: "c", status: "Working", time: 100, steps: [{ id: "s", name: "web_search", status: "Done", started: 100, finished: 1200 }] } as Run;
  const input: TimelineInput = { messages: [{ role: "user", runId: run.id, text: "Help", time: 100 }], from: 0, runs: {}, group: false, timeline: true, prefs: { work: "lines" } };
  const live = inlineFinishedFolds(chatTimeline({ ...input, running: run, live: {stream: "Try"}, writing: true }));
  assert.deepEqual(live.map(row => row.kind), ["message", "fold", "live"]);
  const done = inlineFinishedFolds(chatTimeline({ ...input, runs: { r1: { ...run, status: "Completed", finished: 1800 } }, messages: [...input.messages, { role: "assistant", runId: run.id, text: "Try this", time: 1800 }] }));
  assert.ok(done.some(row => row.kind === "message" && row.end && row.fold?.run.id === run.id));
});

test("a phone paints complete words and recognizes the same activity and recommendations", () => {
  const step = { name: "find_places", started: 0, status: "Running", source: "Maps", label: "dinner" };
  assert.equal(toolLine(step, "").label, "Searching places for dinner");
  const text = "Try **this**.\n\n### [Dinner](https://restaurant.example)\n★ 4.5 · $$\nBy the lake.";
  assert.deepEqual(inkRuns("My pick is Dinner", 1), ["My pick ", "is ", "Dinner"]);
  assert.equal(replyParts(text).parts[1]?.kind, "place");
  assert.equal(replyParts("Try [their menu](https://restaurant.example/menu)").preview, "https://restaurant.example/menu");
});

test("an MCP app arrives even ahead of the first word and has just one owner at completion", () => {
  const run = { id: "r1", chatId: "c", title: "Search", time: 20, status: "Working", mcpApps: [{ id: "v1" }] } as Run;
  const input: TimelineInput = {
    messages: [{ role: "user", text: "Help", runId: run.id, time: 20 }], from: 0, runs: {}, group: false, timeline: true,
    prefs: { work: "lines" },
  };
  const views = (rows: Item[]) => rows.filter(row => row.kind === "mcp-app");
  const live = chatTimeline({ ...input, running: run });
  assert.equal(views(live).length, 1);
  assert.ok(holdsCard(views(live)[0]));
  const runs = { r1: { ...run, status: "Completed" as const, finished: 30 } };
  assert.equal(views(chatTimeline({ ...input, runs })).length, 1);
  const messages = [...input.messages, { role: "assistant" as const, text: "Here", runId: run.id, time: 29 }];
  const saved = chatTimeline({ ...input, runs, messages });
  for (const rows of [saved, chatTimeline({ ...input, group: true, running: run, messages }), chatTimeline({ ...input, group: true, runs, messages })]) {
    assert.deepEqual(views(rows).map(row => row.key), [views(live)[0].key]);
    assert.deepEqual(rows.filter(holdsCard), views(rows));
    assert.equal(views(rows)[0].reply?.index, 1, "the same app picks up the reply's hold menu");
  }
});
