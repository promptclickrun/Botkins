// Run with node test/coding-turn-bench.mjs. Real SQLite store and tool bridge,
// synthetic history and I/O. No model, network, project or local account needed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LegacySessionProxy } from "../desktop/providers/botkins/legacy/session.mjs";
import { createDeferralBridge } from "../desktop/tool-defer.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

function medianMs(operation) {
  const samples = Array.from({ length: 31 }, (_, i) => {
    const start = performance.now();
    operation(i);
    return performance.now() - start;
  });
  return Number(samples.sort((a, b) => a - b)[15].toFixed(3));
}

const dir = mkdtempSync(join(tmpdir(), "botkins-turn-"));
const ws = new Workspace(dir, fakeClient().client, () => {});
try {
  const bot = ws.bot("patch");
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "active", botId: bot.id, chatId: chat.id, status: "Working", steps: [] };
  chat.spaceId = "space";
  for (let i = 0; i < 100; i++) ws.sqlite.setBotToolPolicy(bot.id, "tool", "custom_" + i, "deferred");
  const prepare = () => ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "botkins" } });
  const toolCount = prepare().allTurnTools.length;
  const prepareMs = medianMs(prepare);

  let active = 0, peak = 0;
  const tool = { name: "node_read_file", handler: async () => {
    peak = Math.max(peak, ++active);
    await delay(40);
    active--;
    return "ok";
  } };
  const bridge = createDeferralBridge({ ws, bot, chat, run, turnTools: [tool] });
  const batch = bridge.find(t => t.name === "tool_call");
  const calls = Array.from({ length: 8 }, () => ({ name: tool.name }));
  const start = performance.now();
  const { results } = await batch.handler({ calls });
  const batchMs = Math.round(performance.now() - start);
  assert.deepEqual(results.map(r => r.result), calls.map(() => "ok"));

  const session = new LegacySessionProxy({ gateFor: () => ({}) }, { scrubSecrets: ["eyJ" + "a".repeat(2000)] });
  let firstVisibleChunk = null;
  for (let i = 1; i <= 500; i++) {
    if (session.streamText("text ")) firstVisibleChunk ??= i;
  }

  for (let i = 0; i < 500; i++) {
    const other = { id: "chat-" + i, botId: bot.id, title: "Chat " + i, time: Date.now(), messages: [] };
    ws.state.chats.push(other);
    for (let j = 0; j < 10; j++) {
      const id = other.id + "-" + j;
      ws.state.runs.push({ id, botId: bot.id, chatId: other.id, status: "Completed", time: Date.now(), steps: [] });
      for (const role of ["user", "assistant"]) other.messages.push({ role, text: "test".repeat(25), time: Date.now(), runId: id });
    }
  }
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, { run });
  ws.save();
  const recoveryPairMs = medianMs(i => {
    run.recovery = { input: { prompt: "Review the diff" }, botId: bot.id };
    ws.saveRecovery(run);
    run.recovery.eventId = "event-" + i;
    ws.saveRecovery(run);
  });
  console.log({ toolCount, prepareMs, batchMs, peak, firstVisibleChunk, recoveryPairMs });
} finally {
  ws.active.clear();
  ws.close();
  rmSync(dir, { recursive: true, force: true });
}
