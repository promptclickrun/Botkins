import assert from "node:assert/strict";
import test from "node:test";
import { findTrace } from "../desktop/proactive-traces.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { reviewFrom } from "../desktop/proactive-learning.mjs";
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

test("review pointers accept the same future time for transient and durable sources", () => {
  const now = Date.now();
  for (const kind of ["chat", "goal", "signal", "live"]) {
    for (const delay of [60000, 2 * 3600000, 45 * 86400000]) {
      const follow = reviewFrom({ at: new Date(now + delay).toISOString(), intent: "Look up SECRET RECORD", refs: ["ref"] }, [{ kind, id: "ref", text: "SECRET RECORD" }], now);
      assert.equal(follow.at, now + delay);
      assert.doesNotMatch(JSON.stringify(follow), /SECRET RECORD/);
    }
  }
});

test("a live commitment survives restart as intent, then gets a new read or loses access", async t => {
  for (const latest of ["Moved to Sunday", "Resolved", "Disabled"]) {
    const dir = tempDir(t);
    const due = Date.now() + 4 * 60000;
    let reads = 0;
    const { client } = fakeClient(async (_, { prompt }, session) => {
      const result = await session.tool("studio_read", {});
      const refs = [result.split(" ")[0]];
      const title = result.split("\n").at(-1);
      const revisit = { at: new Date(due).toISOString(), refs, intent: "Check rehearsal availability" };
      if (title === "Private studio note") return { data: { content: JSON.stringify({ candidates: [], revisit }) } };
      assert.match(prompt, /Check rehearsal availability/);
      assert.doesNotMatch(prompt, /Private studio note/);
      const candidates = title === "Resolved" ? [] : [{ title, refs, why: "The rehearsal time changed", next: "Adjust the route" }];
      return { data: { content: JSON.stringify({ candidates }) } };
    });
    const open = () => {
      const ws = new Workspace(dir, client, () => {});
      ws.mac.tools = () => [{ name: "studio_read", parameters: { type: "object" }, sourceMeta: { connector: "studio", operation: "read", readOnly: true },
        handler: async () => ++reads === 1 ? "Private studio note" : latest }];
      ws.upkeep.resolveModel = async () => ({ model: "test" });
      ws.upkeep.runPassModel = async (_, { prompt }) => {
        const { candidates, evidence } = JSON.parse(prompt);
        return { text: JSON.stringify({ verdicts: [verdictFor(candidates[0], evidence)] }) };
      };
      return ws;
    };
    const first = open();
    first.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 3, watch: ["tasks"] });
    const { chat, entry } = first.proactive.routine("pip");
    await dispatch(first, chat, entry, "scheduled");
    assert.equal(first.proactive.view("pip").nextReviewAt, due);
    assert.doesNotMatch(JSON.stringify(first.proactive.gate("pip").review), /Private studio note/);
    await first.close();
    const ws = open();
    assert.equal(ws.proactive.wake("pip", "scheduled", due - 1), null);
    if (latest === "Disabled") ws.proactive.setBot("pip", { sweepHours: 0 });
    const check = ws.proactive.wake("pip", "scheduled", due);
    if (latest === "Disabled") {
      assert.equal(check, null);
      assert.equal(reads, 1);
    } else {
      assert.equal(check.reason, "review");
      const routine = ws.proactive.routine("pip");
      await ws.send(routine.chat.id, "Check", { proactive: true, proactiveCheck: check, scheduleId: routine.entry.id });
      assert.equal(ws.proactive.gate("pip").log[0].outcome, latest === "Resolved" ? "silent" : "alerted");
      assert.equal(reads, latest === "Resolved" ? 2 : 3);
    }
    assert.equal(ws.proactive.view("pip").nextReviewAt, undefined);
    await ws.close();
  }
});

for (const audit of ["empty", "partial", "complete"]) {
  test(`${audit} audit: preserve the first decision on Jo's request and the contradicted venue claim`, async t => {
    const request = { title: "Jo asks for a reply", why: "Jo wants your answer today" };
    const venue = { title: "Go to the original venue", why: "Jo heard the venue was unchanged" };
    const { client } = fakeClient(async (_, _input, session) => {
      const notice = await session.tool("mail_read", {});
      const status = await session.tool("check_event", {});
      const refs = [notice, status].map(result => result.split(" ")[0]);
      return { data: { content: JSON.stringify({ candidates: [request, venue].map(fields => ({ ...fields, refs })) }) } };
    });
    const ws = new Workspace(tempDir(t), client, () => {});
    t.after(() => ws.stop());
    const records = { mail_read: "Please reply today. I heard the concert is still there.", check_event: "Venue changed" };
    ws.mac.tools = () => Object.entries(records).map(([name, value]) => ({ name, parameters: { type: "object" },
      sourceMeta: { connector: "events", operation: name, readOnly: true }, handler: async () => value }));
    const reviews = [];
    ws.upkeep.resolveModel = async () => ({ model: "test" });
    ws.upkeep.runPassModel = async (_, { prompt }) => {
      const { candidates, evidence } = JSON.parse(prompt);
      reviews.push({ candidates, evidence });
      const verdicts = candidates.map(c => {
        const direct = c.fields.title === request.title;
        // A second editorial pass would reverse both decisions without any new facts.
        const v = verdictFor(c, evidence, { notify: reviews.length === 1 ? direct : !direct });
        if (audit === "empty") return { ...v, sources: [], claims: [] };
        if (audit === "partial") v.claims = [{ ...v.claims[0], text: "$field" }];
        return v;
      });
      return { text: JSON.stringify({ verdicts }) };
    };
    ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 3 });
    const { chat, entry } = ws.proactive.routine("pip");
    await dispatch(ws, chat, entry, "scheduled");
    assert.equal(reviews.length, 1);
    const { candidates, evidence } = reviews[0];
    assert.deepEqual(candidates.map(c => c.fields), [request, venue]);
    assert.deepEqual(evidence.map(e => e.result), Object.values(records));
    for (const candidate of candidates) assert.deepEqual(candidate.refs, evidence.map(e => e.id));
    const log = ws.proactive.gate("pip").log[0];
    assert.equal(log.outcome, "alerted");
    const messages = ws.state.chats.flatMap(c => c.messages).filter(m => m.alert);
    assert.deepEqual(messages.map(m => m.text), [`${request.title}\n\n${request.why}`]);
    const trace = findTrace(ws, "pip", log.runId);
    assert.deepEqual(trace.candidates.map(c => c.status), ["selected", "rejected"]);
    if (audit === "complete") {
      assert.equal(trace.candidates[0].verification.status, "verified");
      assert.equal(trace.candidates[0].verification.evidenceId, evidence[0].id);
    } else assert.equal(trace.candidates[0].verification, undefined);
    assert.equal(trace.candidates[1].verification, undefined);
  });
}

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

test("a delayed signal can outlive the ordinary run scan window, but not a newer resolution", t => {
  const { ws } = setup(t);
  const now = Date.now();
  const at = now + 3 * 86400000;
  const first = ws.proactive.wake("pip", "scheduled", now);
  const gate = ws.proactive.gate("pip");
  gate.review = reviewFrom({ at: new Date(at).toISOString(), refs: [first.evidence[0].id] }, first.evidence, now);
  assert.equal(ws.proactive.wake("pip", "scheduled", at - 1), null);
  assert.equal(ws.proactive.wake("pip", "scheduled", at).reason, "review");
  ws.state.runs.unshift({ id: "finished", chatId: ws.state.runs[0].chatId, status: "Completed", time: at });
  assert.equal(ws.proactive.wake("pip", "scheduled", at), null);
  assert.equal(gate.review, undefined);
});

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
    if (id.startsWith("upkeep-")) {
      if (prompt.startsWith("The person asked never")) {
        assert.match(prompt, /shoe sales/);
        return { data: { content: "no" } };
      }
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
  assert.deepEqual(calls, ["proactive", "proactive", "upkeep", "upkeep"].map((name) => [name, "chosen-mini"]));
  assert.equal(ws.state.runs.filter(r => r.upkeep === "proactive-verification").length, 2);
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
