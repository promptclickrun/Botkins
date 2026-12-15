import assert from "node:assert/strict";
import test from "node:test";
import { findTrace } from "../desktop/proactive-traces.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { verdictFor } from "./fixtures/proactive-verdicts.mjs";
import { readPersistedWorkspace, Workspace } from "./starter.mjs";

test("a scheduled interest search reaches chat once and stays out of Feed after restart", async t => {
  const dir = tempDir(t);
  const story = { title: "A moonlit pottery trail opens", publisher: "Studio weekly", publishedAt: Date.now(),
    url: "https://example.org/trail", feedUrl: "https://example.org/news" };
  const calls = [];
  const { client } = fakeClient(async (_, { prompt }, session) => {
    assert.match(prompt, /authorized web search/);
    assert.match(prompt, /night photography/);
    const result = await session.tool("board_search_headlines", { query: "moonlit" });
    assert.match(result, /moonlit pottery trail/);
    calls.push(result);
    const idea = { method: "After-dark clay walks", factKey: story.url, refs: [result.split(" ")[0]],
      title: "A new place for a night shoot", why: story.title, next: "Pack a tripod and try a long exposure." };
    return { data: { content: JSON.stringify({ candidates: [idea] }) } };
  });
  const open = () => {
    const ws = new Workspace(dir, client, () => {}, { onBattery: () => false, fetchHeadlines: async args => {
      assert.deepEqual(Object.keys(args), ["signal"]);
      return [story];
    } });
    ws.memory.entries = () => ["I enjoy night photography"];
    ws.state.settings.notifications = {};
    ws.upkeep.resolveModel = async () => ({ model: "test" });
    ws.upkeep.runPassModel = async ({ pass }, { prompt }) => {
      if (pass.id === "feed-discovery") return { text: '{"stories":[0]}' };
      const { candidates: [c] } = JSON.parse(prompt);
      return { text: JSON.stringify({ verdicts: [{ id: c.id, notify: true, claims: [], sources: [] }] }) };
    };
    return ws;
  };
  const ws = open();
  ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, watch: ["context"], sweepHours: 3 });
  const { chat, entry } = ws.proactive.routine("pip");
  const gate = ws.proactive.gate("pip");
  gate.lastFeedAt = Date.now();
  await dispatch(ws, chat, entry, "scheduled");
  assert.equal(gate.log[0]?.outcome, "alerted", JSON.stringify([gate.log, ws.state.runs[0].detail]));
  assert.equal(gate.learning.history[0].method, "After-dark clay walks");
  await dispatch(ws, chat, entry, "scheduled");
  assert.equal(calls.length, 1);
  await ws.close();
  const reopened = open();
  t.after(() => reopened.close());
  await reopened.proactive.feed.refresh(reopened.proactive.routine("pip").chat, "brief");
  assert.equal(reopened.state.board.length, 0);
  assert.equal(reopened.state.chats.flatMap(c => c.messages).filter(m => m.alert).length, 1);
});

test("a fresh read replaces a changed event or drops a resolved one before delivery", async t => {
  for (const latest of ["Moved to Sunday", "Resolved"]) {
    let reads = 0;
    const { client } = fakeClient(async (_, { prompt }, session) => {
      const update = prompt.startsWith("The following reads changed");
      const result = update ? JSON.parse(prompt.split("\n").at(-1))[0].refreshed : await session.tool("studio_read", {});
      const [id] = result.split(" ");
      const title = result.split("\n").at(-1);
      return { data: { content: JSON.stringify({ candidates: title === "Resolved" ? [] : [{ title, refs: [id], why: title, next: "Adjust the route" }] }) } };
    });
    const ws = new Workspace(tempDir(t), client, () => {});
    t.after(() => ws.stop());
    ws.mac.tools = () => [{ name: "studio_read", parameters: { type: "object" }, sourceMeta: { connector: "studio", operation: "read", readOnly: true },
      handler: async () => ++reads === 1 ? "Saturday" : latest }];
    ws.upkeep.resolveModel = async () => ({ model: "test" });
    ws.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      return { text: JSON.stringify({ verdicts: [verdictFor(candidates[0], evidence)] }) };
    };
    ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 3 });
    const { chat, entry } = ws.proactive.routine("pip");
    await dispatch(ws, chat, entry, "scheduled");
    assert.equal(reads, 2);
    const log = ws.proactive.gate("pip").log[0];
    assert.equal(log.outcome, latest === "Resolved" ? "silent" : "alerted");
    assert.equal(log.said, latest === "Resolved" ? undefined : latest);
  }
});

function setup(t) {
  const { client } = fakeClient(async () => ({ data: { content: "[SILENT]" } }));
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.stop());
  for (const id of ["pip", "scout"]) {
    ws.proactive.setBot(id, { enabled: true, setUp: true, watch: ["runs"], sweepHours: 0, people: { owner: { on: true } } });
  }
  ws.state.runs.unshift({ id: "pending", chatId: ws.createChat("patch"), scheduleId: 1, status: "Needs you", title: "Backups", time: Date.now() });
  const { chat, entry } = ws.proactive.routine("pip");
  return { ws, tick: () => dispatch(ws, chat, entry, "scheduled") };
}

test("a signal stays reserved through the decision, including a save before the verdict", async (t) => {
  const { ws, tick } = setup(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  ws.proactive.decide = async (_chat, check) => {
    check.offer = { prompt: "unverified draft" };
    started.resolve();
    await finish.promise;
    return "[SILENT]";
  };
  const pending = tick();
  await started.promise;
  try {
    const now = Date.now();
    ws.checkWatchdog(now);
    ws.checkWatchdog(now + ws.orphanGraceMs + 1);
    assert.equal(ws.proactive.wake("scout", "scheduled"), null);
    ws.save();
    const run = readPersistedWorkspace(ws.dir).runs.find((r) => r.proactive);
    assert.equal(run.status, "Working");
    assert.deepEqual(run.recovery.proactiveCheck.keys, ["run:pending"]);
    assert.doesNotMatch(JSON.stringify(run), /unverified draft/);
  } finally {
    finish.resolve();
    await pending;
  }
  assert.equal(ws.proactive.wake("scout", "scheduled"), null);
});

test("a resolved or retimed run cannot deliver a verdict for the old observation", async (t) => {
  for (const change of [{ status: "Completed" }, { finished: Date.now() - 60_000 }]) {
    const { ws } = setup(t);
    const { chat } = ws.proactive.routine("pip");
    const check = ws.proactive.wake("pip", "scheduled");
    ws.proactive.prompt("pip", check);
    let verified = false;
    ws.upkeep.resolveModel = async () => ({ model: "probe" });
    ws.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      Object.assign(ws.state.runs.find((r) => r.id === "pending"), change);
      verified = true;
      return { text: JSON.stringify({ verdicts: [verdictFor(candidates[0], evidence)] }) };
    };
    const result = await ws.proactive.decide(chat, check, { candidates: [{ method: "alert", title: "Backups",
      why: "Backups need attention.", next: "Check the run.", refs: [check.evidence[0].id] }] });
    assert.ok(verified);
    assert.equal(result, "[SILENT]");
    assert.equal(check.choice, undefined);
    assert.equal(check.deferred, true);
  }
});

test("an unexpected decision error is visible without leaking provider text or losing the signal", async (t) => {
  const { ws, tick } = setup(t);
  ws.proactive.decide = async () => { throw new Error("private provider text"); };
  await tick();
  const log = ws.proactive.view("pip").log[0];
  const run = ws.state.runs.find((r) => r.id === log.runId);
  const trace = findTrace(ws, "pip", run.id);
  assert.equal(log.outcome, "failed");
  assert.equal(trace.outcome, "failed");
  assert.equal(run.status, "Needs you");
  assert.equal(run.ending, "failed");
  assert.equal(run.delivery, undefined);
  assert.doesNotMatch(JSON.stringify([run, log, trace]), /private provider text/);
  assert.deepEqual(ws.proactive.wake("pip", "scheduled")?.keys, ["run:pending"]);
});

test("a verifier outage leaves local signals eligible without repeating the connected-source sweep early", async (t) => {
  const { ws, tick } = setup(t);
  ws.proactive.setBot("pip", { sweepHours: 3 });
  ws.proactive.decide = async (_chat, check) => {
    check.held = { reason: "verifier_unavailable", count: 1 };
    return "[SILENT]";
  };
  await tick();
  const view = ws.proactive.view("pip");
  assert.equal(view.log[0].outcome, "held");
  assert.equal(view.pings, 0);
  const next = ws.proactive.wake("pip", "scheduled", Date.now() + 30 * 60_000);
  assert.deepEqual(next?.keys, ["run:pending"]);
  assert.equal(next.sweep, false);
});

test("a changed preference triggers a targeted lookup, recovering a personal-only lead on the chosen upkeep model", async (t) => {
  const calls = [];
  const { client } = fakeClient(async (id, { prompt }, session) => {
    calls.push([id.split("-")[0], session.config().model]);
    if (id.startsWith("silence-")) return { data: { content: "no" } };
    if (id.startsWith("upkeep-")) {
      const { candidates, evidence } = JSON.parse(prompt);
      const verdict = verdictFor(candidates[0], evidence, { quote: "Kiln ready" });
      return { data: { content: JSON.stringify({ verdicts: [verdict] }) } };
    }
    const idea = { method: "alert", title: "Kiln ready", why: "The studio says the kiln is ready.", next: "Collect the pots." };
    if (calls.length === 1) {
      assert.match(prompt, /kiln availability/);
      const memory = JSON.parse(prompt.split("\n\n").at(-2)).find((e) => e.kind === "memory");
      idea.refs = [memory.id];
      idea.verification = { status: "secondary_lead", pending: true };
    } else {
      const [ref] = (await session.tool("Studio__status", {})).split(" ");
      idea.refs = [ref];
    }
    return { data: { content: JSON.stringify({ candidates: [idea] }) } };
  });
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.stop());
  ws.state.settings.upkeepModel = { provider: "copilot", model: "chosen-mini" };
  ws.memory.entries = () => ["I enjoy pottery"];
  ws.mac.tools = () => [{ name: "Studio__status", parameters: { type: "object" },
    sourceMeta: { connector: "studio", operation: "status" }, handler: async () => "Kiln ready" }];
  ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, watch: ["context"], sweepHours: 3 });
  const gate = ws.proactive.gate("pip");
  const last = gate.lastSweepAt = Date.now();
  gate.contextKey = ws.proactive.wake("pip", "scheduled").contextKey;
  assert.equal(ws.proactive.wake("pip", "scheduled"), null);
  ws.proactive.learn("pip", "always", "kiln availability");
  ws.proactive.learn("pip", "never", "shoe sales");
  const { chat, entry } = ws.proactive.routine("pip");
  await dispatch(ws, chat, entry, "scheduled");
  assert.equal(gate.log[0]?.outcome, "alerted", JSON.stringify(gate.log));
  assert.equal(gate.lastSweepAt, last);
  assert.deepEqual(calls, ["proactive", "proactive", "upkeep", "silence"].map((name) => [name, "chosen-mini"]));
  assert.equal(ws.proactive.wake("pip", "scheduled"), null);
});

test("#916: an upcoming calendar record survives a stale hint and one path repair through scheduled delivery", async (t) => {
  const event = { summary: "Costume fitting", start: new Date(Date.now() + 3600000).toISOString(), room: "Studio B" };
  const packets = [];
  const { client } = fakeClient(async (id, { prompt }, session) => {
    if (id.startsWith("upkeep-")) {
      const packet = JSON.parse(prompt);
      packets.push(packet);
      const v = verdictFor(packet.candidates[0], packet.evidence, { domain: "calendar", quote: event.summary,
        record: packets.length === 1 ? ["items", 0] : ["results", 0, "data", "items", 0],
        quotes: { why: event.room, next: event.start, deadline: event.start } });
      return { data: { content: JSON.stringify({ verdicts: [v] }) } };
    }
    const [ref] = (await session.tool("Atlas__window", {})).split(" ");
    return { data: { content: JSON.stringify({ candidates: [{ method: "prepare", title: event.summary, why: event.room,
      next: "Leave time to get there.", deadlineAt: event.start, refs: [ref], verification: { status: "verified", evidenceId: "private-old-ref" } }] }) } };
  });
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.stop());
  ws.state.settings.upkeepModel = { model: "auto" };
  ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 1 });
  ws.upkeep.recordSpend("pip", 0.15);
  ws.mac.tools = () => [{ name: "Atlas__window", parameters: { type: "object", properties: {} },
    sourceMeta: { ownerConfigured: true, readOnly: true, serverId: "atlas", operation: "window" },
    handler: async () => ({ structuredContent: { results: [{ data: { items: [event] } }] } }) }];
  const { chat, entry } = ws.proactive.routine("pip");
  await dispatch(ws, chat, entry, "scheduled");
  const trace = ws.proactiveTraces("pip", { limit: 1 })[0];
  assert.equal(trace.outcome, "alerted");
  assert.equal(packets.length, 2);
  assert.equal(trace.candidates[0].repair, "record_path");
  assert.equal(trace.candidates[0].refIssue, "uncited_evidence_id");
  assert.equal(trace.candidates[0].verification.evidenceId, packets[0].evidence[0].id);
  assert.doesNotMatch(JSON.stringify(trace), /Costume fitting|Studio B|private-old-ref/);
  const alerts = ws.state.chats.flatMap((c) => c.messages.filter((m) => m.alert));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /Costume fitting.*Studio B/s);
});

test("two bots checking the same record deliver one personalized alert through upkeep", async (t) => {
  const together = Promise.withResolvers();
  let calls = 0;
  const { client } = fakeClient(async (id, { prompt }, session) => {
    if (id.startsWith("upkeep-")) {
      if (++calls === 2) together.resolve();
      await together.promise;
      assert.deepEqual(session.toolNames(), []);
      const { candidates: [candidate], evidence } = JSON.parse(prompt);
      const verdict = verdictFor(candidate, evidence, { domain: "task", quote: "Cut fabric" });
      const goal = evidence.find((e) => e.kind === "goal");
      Object.assign(verdict.claims.find((claim) => claim.field === "next"), { evidenceId: goal.id, quote: "red trim" });
      Object.assign(verdict.claims.find((claim) => claim.field === "rationale"), { evidenceId: goal.id, quote: "Finish the costume" });
      return { data: { content: JSON.stringify({ verdicts: [verdict] }) } };
    }
    const goal = JSON.parse(prompt.split("\n\n").at(-2)).find((e) => e.id.startsWith("goal-"));
    const [ref] = (await session.tool("Citrine__qzr", {})).split(" ");
    const idea = { method: "alert", title: "Cut fabric", why: "Cut fabric is still open.", next: "Set aside the red trim.",
      rationale: "You want to finish the costume.", refs: [ref, goal.id] };
    return { data: { content: JSON.stringify({ candidates: [idea] }) } };
  });
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.stop());
  ws.state.settings.upkeepModel = { model: "auto" };
  const bots = ["pip", "scout"];
  for (const bot of bots) {
    ws.proactive.setBot(bot, { enabled: true, setUp: true, people: { owner: { on: true } } });
    ws.board.post(bot, { kind: "goal", title: "Finish the costume with red trim" });
  }
  ws.mcpApps.background = ws.mcpApps.discover = () => {};
  const name = "Citrine";
  const sid = ws.integrations.saveServer({ name, type: "http", url: "https://citrine.example/mcp", enabled: true });
  const server = ws.integrations.servers.find((s) => s.id === sid);
  const list = [{ name: "qzr", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), list);
  ws.mcpApps.connected = async () => ({ list, call: async () => ({ content: [{ type: "text", text: "Cut fabric: open" }] }) });
  await Promise.all(bots.map((bot) => {
    const { chat, entry } = ws.proactive.routine(bot);
    return dispatch(ws, chat, entry, "scheduled");
  }));
  assert.equal(calls, 2);
  for (const bot of bots) assert.ok(!ws.proactive.view(bot).coverageGaps?.length);
  const alerts = ws.state.chats.flatMap((chat) => chat.messages.filter((m) => m.alert));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /Cut fabric.*Set aside the red trim/s);
  const outcomes = bots.map((bot) => ws.proactiveTraces(bot, { limit: 1 })[0].candidates[0].status);
  assert.deepEqual(outcomes.sort(), ["deduped", "selected"]);
});
