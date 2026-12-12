// Run from desktop with "node test/linux-host-bench.mjs [report count]".
// Add --scheduled to measure the host loop during a scheduled scan with 32k inputs.
// Temporary, synthetic workspace. Includes no provider calls, pruning or real user data.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { CacheWindowTracker } from "../desktop/cache-windows.mjs";
import { createSentinel } from "../desktop/sentinel.mjs";
import { usageReport } from "../desktop/usage.mjs";
import { Workspace } from "../desktop/workspace.mjs";
import { SqliteWorkspaceStore } from "../desktop/workspace-sqlite.mjs";

function measure(label, work) {
  const start = performance.now();
  const rss = process.memoryUsage.rss();
  const cpu = process.cpuUsage();
  work();
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  const end = process.memoryUsage.rss();
  console.log(label, { ms: Math.round(elapsed), cpuMs: Math.round((user + system) / 1000),
    rssMB: Math.round(end / 1e6), changeMB: Math.round((end - rss) / 1e6) });
}

async function scheduledScan(dataDir) {
  // Drive the production interval once without waiting five minutes.
  let fire;
  const timers = {
    setInterval(fn) { fire = fn; },
    setTimeout() {},
  };
  const sentinel = createSentinel({ dataDir, timers }).start();
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  try {
    await delay(80);
    const start = performance.now();
    fire();
    while (!sentinel.status().passes && !sentinel.status().lastError) await delay(5);
    const elapsed = performance.now() - start;
    await delay(80);
    if (sentinel.status().lastError) throw new Error(sentinel.status().lastError);
    console.log("Scheduled scan, 18 failed steps", { ms: Math.round(elapsed), maxDelayMs: histogram.max / 1e6, alerts: sentinel.status().alerts });
  } finally {
    histogram.disable();
    sentinel.stop();
  }
}

const scheduled = process.argv.includes("--scheduled");
const count = Number(process.argv.slice(2).find((arg) => arg !== "--scheduled") ?? 2);
const dir = mkdtempSync(join(tmpdir(), "botkins-host-bench-"));
const store = new SqliteWorkspaceStore(dir);
try {
  const now = Date.now();
  const cacheWindows = new CacheWindowTracker({ sqlite: store });
  const chat = { id: "routine", botId: "bot", messages: [], context: {} };
  const model = { provider: "claude", model: "claude-sonnet-4-6" };
  const steps = Array.from({ length: 18 }, (_, i) => ({
    id: "step" + i, name: "bash", status: "Failed", input: "A".repeat(scheduled ? 32_000 : 11_998) + i, output: "failed", started: now - 10, finished: now,
  }));
  store.save({ bots: [], chats: [chat], runs: [{ id: "failed", chatId: chat.id, time: now - 20, finished: now, status: "Completed", steps }] });
  if (scheduled) await scheduledScan(dir);
  else {
    const sentinel = createSentinel({ dataDir: dir });
    measure("Idle scan, 18 failed steps", () => sentinel.scan());
  }

  store.db.exec("BEGIN");
  for (let i = 0; i < 5000; i++) {
    store.insertCacheWindow({ chat_id: chat.id, session_id: chat.id, run_id: "r" + i, at: now - 6000 + i, ...model, read_tokens: 1200 });
  }
  store.db.exec("COMMIT");
  const requests = Array.from({ length: 500 }, (_, i) => ({ at: now - 500 + i, cacheReadTokens: 5000, inputTokens: 12, model: model.model }));
  measure("Routine, 500 requests", () => {
    Workspace.prototype.recordCacheUsage.call({ cacheWindows, state: { settings: {} } }, chat, { id: "new", model }, {},
      { type: "assistant.usage", data: { requests } });
  });

  const chats = Array.from({ length: 600 }, (_, i) => ({ id: "c" + i, title: "Thread " + i, botId: "bot", messages: [] }));
  const runs = [];
  store.db.exec("BEGIN");
  for (let i = 0; i < 16_000; i++) {
    const chatId = chats[i % chats.length].id;
    const time = now - 1000 - i * 10_000;
    const id = "r" + i;
    runs.push({ id, chatId, time, finished: time + 250, status: "Completed", model, scheduleId: "schedule",
      usage: { input: 20_000, output: 500, cacheRead: 1200, billing: "plan" } });
    for (let j = 0; j < 6; j++) {
      store.insertCacheWindow({ chat_id: chatId, session_id: chatId, run_id: id, at: time + j, ...model, read_tokens: 1200 });
    }
  }
  store.db.exec("COMMIT");
  const state = { chats, runs, bots: [{ id: "bot", name: "Bot" }] };
  for (let i = 0; i < count; i++) {
    measure("Usage report " + (i + 1), () => usageReport(state, { now, timeZone: "UTC", cacheWindows }));
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
