// How the host's main thread, which answers the phone link, holds up as more replies stream at once.
// Run from desktop/: `node scripts/load-replies.mjs [counts] [seconds]`, e.g. `node scripts/load-replies.mjs 8,16,24,32 15`.
//
// Each reply is a stand-in model session in this process that streams a text delta every 50 ms and a
// tool step every 20 deltas, so the host does its real work per event (parsing, checkpoints, change
// notices, snapshots) without the cost of real agent processes. It reports, per count:
//  - timer lateness of a 50 ms probe (p50, p99, max): how long a phone request would wait to start;
//  - the time to build a snapshot (what the link sends a phone after a change);
//  - event-loop utilization, the host's memory, and what the replies limiter decided.
// Numbers are for comparing builds and settings on one machine, not absolute.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Workspace } from "../test/starter.mjs";
import { fakeClient, tick } from "../test/fake-copilot.mjs";

const counts = (process.argv[2] ?? "8,16,24,32").split(",").map(Number);
const seconds = Number(process.argv[3] ?? 15);
const pct = (values, p) => (values.length ? values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor((p / 100) * values.length))] : 0);
const ms = (n) => n.toFixed(1).padStart(7);

async function run(count) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-load-"));
  let stop = false;
  const fake = fakeClient(async (id, _input, session) => {
    for (let n = 0; !stop; n++) {
      session.emit({ type: "assistant.message_delta", data: { messageId: id + ":m", deltaContent: "word ".repeat(8) } });
      if (n % 20 === 0) {
        const toolCallId = id + ":t" + n;
        session.emit({ type: "tool.execution_start", data: { toolCallId, toolName: "read", arguments: { path: "a.txt" } } });
        session.emit({ type: "tool.execution_complete", data: { toolCallId, success: true, result: { content: "x".repeat(2000) } } });
      }
      await tick(50);
    }
    return { data: { content: "done" } };
  });
  const ws = new Workspace(dir, fake.client, () => {});
  ws.agentWork.configure(count);
  ws.agentWork.limit = count;
  const chats = Array.from({ length: count }, (_, i) => ws.createChat(["pip", "scout", "patch"][i % 3]));
  const turns = chats.map((id) => ws.send(id, "Work on this for a while"));
  await tick(1000);
  const late = [];
  const builds = [];
  const signals = new Set();
  let limitMin = Infinity;
  const elu0 = performance.eventLoopUtilization();
  const end = performance.now() + seconds * 1000;
  let next = performance.now() + 50;
  let lastBuild = 0;
  while (performance.now() < end) {
    await tick(Math.max(0, next - performance.now()));
    late.push(Math.max(0, performance.now() - next));
    next += 50;
    if (performance.now() - lastBuild > 1000) {
      const t0 = performance.now();
      ws.snapshot();
      builds.push(performance.now() - t0);
      lastBuild = performance.now();
      const status = ws.agentWork.status();
      if (status.signal) signals.add(status.signal);
      limitMin = Math.min(limitMin, status.limit);
    }
  }
  const elu = performance.eventLoopUtilization(elu0).utilization;
  const rss = process.memoryUsage().rss / 2 ** 20;
  const running = ws.agentWork.status().running;
  stop = true;
  await Promise.all(turns);
  ws.close();
  rmSync(dir, { recursive: true, force: true });
  console.log(
    String(count).padStart(6), String(running).padStart(8), ms(pct(late, 50)), ms(pct(late, 99)), ms(Math.max(...late)),
    ms(pct(builds, 50)), ms(pct(builds, 99)), (elu * 100).toFixed(0).padStart(5) + "%", rss.toFixed(0).padStart(6),
    "  " + String(limitMin).padStart(5), "  " + ([...signals].join(", ") || "none"),
  );
}

console.log("replies  running  late p50  late p99  late max  snap p50  snap p99   loop  rss MiB  limit≥  signals");
for (const count of counts) await run(count);
