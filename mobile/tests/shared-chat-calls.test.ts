// A group, a channel or a thread doesn't say who called whom; and a call names its bot on any computer.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Run } from "../src/link/types";
import { chatTimeline } from "../src/features/chat/turn";
import { scopeChatDetail, scopeId } from "../src/state/unified";

const bots = [{ id: "alfie", name: "Alfie" }, { id: "glory", name: "Glory" }, { id: "scout", name: "Scout" }];
const call = (botId: string, status: string) => ({ id: "c-" + botId, botId, via: "mention", status, started: 100, finished: 200 });
const run = { id: "r", chatId: "c", botId: "alfie", status: "Completed", time: 50, finished: 300, steps: [], reasoning: [], calls: [call("alfie", "done"), call("glory", "done"), call("scout", "failed")] } as unknown as Run;
const messages: Message[] = [
  { role: "user", text: "@everyone status?", time: 50, runId: "r" },
  { role: "assistant", text: "All green.", time: 150, runId: "r", botId: "alfie" } as Message,
  { role: "assistant", text: "Same here.", time: 160, runId: "r", botId: "glory" } as Message,
];
const lines = (shared?: string, turn: Run = run) => chatTimeline({ messages, from: 0, runs: { r: turn }, timeline: true, group: true, shared, bots, prefs: { activity: "compact", thinking: "hide", timestamps: true } } as never)
  .flatMap((item) => (item.kind === "call" ? [item.text] : []));

test("@everyone in a shared chat: only the bot that failed without a reply is named", () => {
  assert.deepEqual(lines("alfie"), ["Scout failed"]);
  assert.deepEqual(lines("alfie", { ...run, calls: [call("scout", "stopped")] } as Run), ["Scout stopped"]);
  assert.equal(lines(undefined).length, 6, "a one-bot chat keeps both lines for each call");
});

test("a second computer's calls and task handoffs carry the same scoped ids as its bots", () => {
  const detail = scopeChatDetail({ id: "c", botId: "alfie", messages: [], runs: [{ ...run, taskHandoffs: [{ id: "t", botId: "scout", fromBotId: "alfie" }] }] } as never, "host-b", "host-a");
  const scoped = detail.runs[0]!;
  const at = (id: string) => scopeId("host-b", id);
  assert.deepEqual([(scoped as { botId?: string }).botId, scoped.calls![1]!.botId, scoped.taskHandoffs![0]!.botId, scoped.taskHandoffs![0]!.fromBotId], [at("alfie"), at("glory"), at("scout"), at("alfie")]);
});
