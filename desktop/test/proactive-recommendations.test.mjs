import test from "node:test";
import assert from "node:assert/strict";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { defaultTeam } from "../desktop/link/team.mjs";

const bot = "pip";
const order = { factKey: "shop:order-17", revision: "v1", title: "Collection closes Friday", next: "Reserve a slot", reAlertWhen: "Collection day changes" };
const now = Date.now() - 100_000;
const block = (text, start) => {
  const section = text.split("\n\n").find(s => s.startsWith(start));
  return section ? JSON.parse(section.split("\n").at(-1)) : [];
};
const recent = text => block(text, "You already told");
const lookup = text => block(text, "Latest matching");
const check = (person = "owner", at = Date.now()) => ({ person, reason: "check", evidence: [], keys: [], at, sweep: true });
const config = { enabled: true, setUp: true, sweepHours: 1, watch: ["runs"], people: { owner: { on: true } } };

function setup(t, variant, options = {}) {
  const dir = tempDir(t, "rolling-");
  const seen = { calls: 0, answer: () => "[SILENT]" };
  const { client } = fakeClient(async (_, { prompt }, session) => {
    seen.calls++;
    return { data: { content: await seen.answer(prompt, session) } };
  });
  const open = recommendationContext => new Workspace(dir, client, () => {}, { ...options, recommendationContext });
  let ws = open(variant);
  t.after(() => ws.close());
  ws.proactive.setBot(bot, config);
  const audits = stubVerifier(ws);
  return { ws, p: ws.proactive, seen, audits, restart(mode) { ws.close(); ws = open(mode); return ws.proactive; } };
}

// Exercise the production decision and receipt boundary, with only synthetic delivery targets.
async function deliver(p, candidate = order, { at = now, runId = "send-1", person = "owner", botId = bot, failed = false } = {}) {
  const { chat } = p.routine(botId, person);
  const c = check(person, at - 10);
  p.prompt(botId, c);
  const text = await p.decide(chat, c, { candidates: [candidate] });
  const run = { id: runId, status: "Completed", time: c.at, finished: at, chatId: chat.id, proactive: true };
  if (text === "[SILENT]") run.noOutput = true;
  else if (!failed) {
    const target = p.chatTarget(botId, person);
    target.messages.push({ role: "assistant", time: at, text, proactiveRunId: runId });
    chat.messages.push({ role: "assistant", text, time: at, runId });
    run.delivery = { to: "chat", chatId: target.id };
  }
  p.finished(run, c);
  return { run, text, c };
}

async function readTool(ws, c, get) {
  const { chat } = ws.proactive.routine(bot, c.person);
  const task = {};
  ws.active.set(chat.id, task);
  ws.policyFor = () => "always";
  ws.mcpApps.prepare = async () => ({});
  ws.mcpApps.tools = () => [];
  const localTools = [{ name: "fixture_read", sourceMeta: { connector: "test", operation: "orders" }, handler: get }];
  const tools = await ws.proactive.sourceTools(ws.bot(bot), chat, { id: "round" }, task, c, { localTools });
  return { read: tools.find(t => t.name === "fixture_read").handler, close: () => ws.active.delete(chat.id) };
}

test("no selector, lines8 and unknown selectors preserve baseline and write no operational records", async t => {
  for (const mode of [undefined, "lines8", "compact99"]) {
    const { p } = setup(t, mode);
    await deliver(p);
    assert.equal(p.state.bots[bot].recommendations, undefined);
    const prompt = p.prompt(bot, check());
    assert.deepEqual(recent(prompt), [order.title]);
    assert.match(prompt.split("\n\n")[0], /Current time:/);
    assert.doesNotMatch(prompt, /What changed since/);
  }
});

test("only a delivered receipt enters planning, cache prefix is stable and outcomes do not repeat it", async t => {
  const { p, ws } = setup(t, "compact8");
  const { c } = await deliver(p, { ...order, offer: { label: "Pick time", prompt: "FORBIDDEN_ACTION" }, body: "FORBIDDEN_BODY" });
  await deliver(p, { ...order, factKey: "missed", title: "FAILED" }, { failed: true, runId: "miss" });
  const gate = p.gate(bot);
  delete gate.learning;
  gate.log.unshift({ at: now + 1, runId: "mute", outcome: "silent", said: "SILENT_COPY" },
    { at: now + 2, runId: "hold", outcome: "held", reason: "waiting" });
  const prompt = p.prompt(bot, check("owner", now + 50));
  assert.deepEqual(recent(prompt), [{ at: now, matter: order.factKey, revision: "v1", fact: order.title,
    action: order.next, result: "open", again: order.reAlertWhen }]);
  assert.deepEqual(block(prompt, "Recent outcomes."), [{ at: now + 2, outcome: "held", reason: "waiting" }]);
  assert.equal(prompt.split(order.title).length, 2);
  assert.match(prompt, /What changed since I last told them, and why does it matter now\?/);
  assert.doesNotMatch(prompt, /SILENT_COPY|FAILED|FORBIDDEN/);
  assert.ok(prompt.indexOf("Return only JSON") < prompt.indexOf("Current time:"));
  const prefix = prompt.split("Current time:")[0];
  gate.pings++;
  assert.equal(p.prompt(bot, check()).split("Current time:")[0], prefix);
  assert.doesNotMatch(JSON.stringify(ws.snapshot().proactive), /shop:order-17|Collection day changes/);
  assert.doesNotMatch(JSON.stringify(c.choice), /shop:order-17|Collection day changes/);
  assert.doesNotMatch(JSON.stringify(p.state.bots[bot].recommendations), /FORBIDDEN/);
});

test("variants select newest actual sends, digest collapses revisions and index expands only matches", async t => {
  const { p, restart } = setup(t, "compact8");
  await deliver(p);
  for (let i = 1; i <= 26; i++) await deliver(p, { ...order, factKey: `shop:other-${i % 10}`, revision: `r${i}` }, { runId: `other-${i}`, at: now + i });
  for (const [mode, n] of [["compact8", 8], ["compact12", 12], ["compact20", 20], ["digest", 11], ["index", 4]]) {
    const live = restart(mode);
    const rows = recent(live.prompt(bot, check()));
    assert.equal(rows.length, n, mode);
    assert.equal(rows[0].revision, "r26");
    assert.equal(rows[1].revision, "r25");
    if (mode === "digest") assert.equal(new Set(rows.map(r => r.matter)).size, n);
    if (mode === "index") assert.deepEqual(Object.keys(rows[0]), ["at", "matter", "revision"]);
  }
  const base = restart("lines8");
  assert.equal(typeof recent(base.prompt(bot, check()))[0], "string");
  assert.equal(recent(restart("digest").prompt(bot, check())).at(-1).matter, order.factKey);
});

test("fresh lookup rides the source result before the agent decides, including private mid-round replies and new deliveries", async t => {
  const { p, ws, audits } = setup(t, "compact8");
  const { run } = await deliver(p);
  const c = check();
  const initial = p.prompt(bot, c);
  const target = ws.chat(run.delivery.chatId);
  const source = { rows: [{ matter: order.factKey, revision: "v1", fact: "Friday is the pickup deadline" }] };
  const tool = await readTool(ws, c, async () => source);
  assert.equal(recent(initial)[0].result, "open");
  assert.deepEqual(lookup(await tool.read()), [], "no unchanged copy");
  await ws.send(target.id, "This was intentional.");
  const updated = lookup(await tool.read());
  assert.equal(updated[0].response, "This was intentional.");
  assert.equal(updated[0].result, "reply");
  assert.deepEqual(lookup(await tool.read()), []);
  await deliver(p, { ...order, revision: "v2", title: "Pickup cancelled" }, { runId: "concurrent", at: Date.now() + 1 });
  const [fresh] = lookup(await tool.read());
  assert.equal(fresh.revision, "v2");
  assert.equal(fresh.result, "open");
  assert.equal(fresh.priorResolution.response, "This was intentional.");
  tool.close();
  const output = await p.decide(p.routine(bot).chat, c, { candidates: [{ ...order, revision: "v3", title: "Pickup reinstated", refs: [c.live[0].id] }] });
  assert.match(output, /reinstated/);
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].packet.context.recent, [fresh]);
  assert.deepEqual(audits[0].packet.evidence[0].result, source, "comparison context cannot certify a claim");
  assert.doesNotMatch(JSON.stringify(c), /intentional/);
});

test("rewordings inside and beyond both old log limits retrieve by matter, not sender; revisions and agreed repeats remain the agent's call", async t => {
  const { p, ws } = setup(t, "index");
  await deliver(p);
  const c = check();
  const initial = p.prompt(bot, c);
  assert.equal(recent(initial)[0].fact, undefined);
  let source = { sender: "Depot", matter: order.factKey, fact: "Friday is your last chance" };
  const tool = await readTool(ws, c, async () => source);
  assert.equal(lookup(await tool.read())[0].fact, order.title);
  tool.close();
  for (let i = 1; i <= 52; i++) await deliver(p, { ...order, factKey: `parcel:${i}`, title: `Incoming parcel ${i}` }, { runId: `n${i}`, at: now + i });
  assert.equal(p.gate(bot).log.some(l => l.runId === "send-1"), false);
  delete p.gate(bot).learning;
  const later = check();
  assert.doesNotMatch(p.prompt(bot, later), /shop:order-17/);
  const read = await readTool(ws, later, async () => source);
  source = { sender: "Depot", matter: "shop:order-170", fact: "Friday is your last chance" };
  assert.deepEqual(lookup(await read.read()), []);
  source = { sender: "Depot", matter: order.factKey, fact: "Friday is your last chance" };
  assert.equal(lookup(await read.read())[0].fact, order.title);
  read.close();
  assert.equal(await p.decide(p.routine(bot).chat, later, { candidates: [] }), "[SILENT]");
  assert.match((await deliver(p, { ...order, revision: "v2", title: "Unexpected charge" }, { runId: "v2", at: now + 60 })).text, /Unexpected charge/);
  const repeat = { ...order, title: "Unexpected charge", revision: "reminder-2032-04-12" };
  assert.match((await deliver(p, repeat, { runId: "repeat", at: now + 70 })).text, /Unexpected charge/);
  assert.equal((await deliver(p, repeat, { runId: "retry", at: now + 80 })).text, "[SILENT]");
});

test("host-reconciled external action binds to exact recipient, delivery and revision; replay cannot erase a later correction", async t => {
  const { p, restart } = setup(t, "compact12");
  await deliver(p);
  const response = { deliveryId: "send-1", matterId: order.factKey, sourceRevision: "v1", resolutionId: "act", at: now + 100, outcome: "handled", summary: "Collected elsewhere" };
  const resolve = (change = {}) => p.recommendations.resolve(bot, "owner", { ...response, ...change });
  assert.equal(resolve({ sourceRevision: "v2" }), false);
  assert.equal(resolve({ deliveryId: "other" }), false);
  assert.equal(p.recommendations.resolve(bot, "member", response), false);
  assert.equal(resolve(), true);
  assert.equal(resolve({ resolutionId: "correct", outcome: "corrected", summary: "Still waiting" }), true);
  const live = restart("compact12");
  live.recommendations.resolve(bot, "owner", response);
  assert.equal(recent(live.prompt(bot, check()))[0].response, "Still waiting");
  await deliver(live, { ...order, revision: "v2" }, { runId: "send-2", at: now + 120 });
  assert.equal(live.recommendations.resolve(bot, "owner", { ...response, resolutionId: "late", at: now + 121 }), false);
  const [latest] = recent(live.prompt(bot, check()));
  assert.equal(latest.result, "open");
  assert.equal(latest.priorResolution.result, "corrected");
});

test("independent private recipient/bot scopes; a revoked round cannot read or update another person's receipt", async t => {
  const team = defaultTeam();
  team.roles.push({ id: "role", name: "Fixture", perms: { agents: ["view", "chat"] }, bots: [bot] });
  team.groups.push({ id: "group", name: "Group", roleId: "role" });
  team.members.push({ id: "member", name: "Fixture", groupId: "group", joinedAt: 1, deviceIds: [] });
  const { p, ws } = setup(t, "compact20", { team: () => team });
  p.setBot(bot, { people: { ...config.people, member: { on: true } } });
  p.setBot("scout", config);
  await deliver(p, { ...order, title: "OWNER_ONLY" });
  await deliver(p, { ...order, title: "OTHER_BOT" }, { botId: "scout", runId: "other" });
  await deliver(p, { ...order, title: "MEMBER_ONLY" }, { person: "member", runId: "other-person" });
  assert.deepEqual(recent(p.prompt(bot, check("member"))).map(r => r.fact), ["MEMBER_ONLY"]);
  assert.doesNotMatch(p.prompt(bot, check()), /MEMBER_ONLY|OTHER_BOT/);
  assert.doesNotMatch(p.prompt("scout", check()), /MEMBER_ONLY|OWNER_ONLY/);
  const c = check();
  p.prompt(bot, c);
  const tool = await readTool(ws, c, () => ({ matter: order.factKey }));
  ws.peopleOf = () => ({ invited: ["member"] });
  await assert.rejects(tool.read(), /ended/);
  tool.close();
  team.members = [];
  assert.doesNotMatch(p.prompt(bot, check("member")), /MEMBER_ONLY|OWNER_ONLY/);
  p.setBot(bot, { people: { member: null } });
  assert.equal(p.state.bots[bot].recommendations.member, undefined);
});

test("real dispatch persists one compact row, Feed action and Not now refresh without optional learning or another model pass", async t => {
  const { p, seen, ws } = setup(t, "compact8");
  p.setBot(bot, { deliver: "feed" });
  const { chat, entry } = p.routine(bot);
  seen.answer = () => JSON.stringify({ candidates: [order] });
  await dispatch(ws, chat, entry, "manual");
  assert.equal(seen.calls, 1);
  const [item] = ws.state.board;
  delete p.gate(bot).learning;
  ws.board.act(item.id, "done", undefined, "owner");
  assert.equal(recent(p.prompt(bot, check()))[0].result, "done");
  ws.board.act(item.id, "reopen", undefined, "owner");
  p.act(bot, item.proactiveRunId, "later");
  const [row] = recent(p.prompt(bot, check()));
  assert.equal(row.result, "later");
  assert.ok(row.again > Date.now());
  assert.equal(seen.calls, 1);
});

test("migration joins actual legacy receipts by run, never timestamp; updates survive a restart without adopting raw offer prompts", async t => {
  const { p, restart } = setup(t, "lines8");
  const { run } = await deliver(p, { ...order, offer: { label: "Check", prompt: "PRIVATE_REQUEST" } });
  const gate = p.gate(bot);
  gate.log.unshift({ ...gate.log[0], runId: "missing", said: "NO_RECEIPT" }, { ...gate.log[0], runId: "held", outcome: "held", said: "NOT_SENT", reason: "waiting" });
  p.ws.save();
  const live = restart("compact8");
  const prompt = live.prompt(bot, check());
  assert.doesNotMatch(prompt, /PRIVATE_REQUEST|NO_RECEIPT|NOT_SENT/);
  assert.deepEqual(recent(prompt).map(r => r.fact), [order.title]);
  await live.ws.send(run.delivery.chatId, "Already collected.");
  assert.equal(recent(restart("compact8").prompt(bot, check()))[0].response, "Already collected.");
});

test("private replies are rebound on read; ambiguous quotes, shared targets and superseded sends supply no answer", async t => {
  const { ws, p } = setup(t, "compact8");
  const { run, text } = await deliver(p);
  await deliver(p, { ...order, revision: "v2" }, { runId: "send-2", at: now + 1 });
  await ws.send(run.delivery.chatId, "Ambiguous reply", { quote: text });
  assert.doesNotMatch(p.prompt(bot, check()), /Ambiguous reply/);
  const newest = await deliver(p, { ...order, revision: "v3", title: "Pickup Friday at noon" }, { runId: "send-3", at: now + 2 });
  await ws.send(run.delivery.chatId, "Only for this alert", { quote: newest.text });
  assert.equal(recent(p.prompt(bot, check()))[0].response, "Only for this alert");
  assert.doesNotMatch(JSON.stringify(p.state.bots[bot].recommendations), /Only for this alert/);
  ws.peopleOf = id => ({ invited: id === run.delivery.chatId ? ["someone"] : [] });
  assert.doesNotMatch(p.prompt(bot, check()), /Only for this alert/);
});

test("a read during dispatch observes a concurrent correction; decision stays with the proposer and no extra pass is scheduled", async t => {
  const { p, ws, seen, audits } = setup(t, "compact8");
  await deliver(p);
  const { chat, entry } = p.routine(bot);
  let observed, planned;
  ws.mac.tools = () => [{ name: "fixture_read", parameters: { type: "object" }, sourceMeta: { connector: "fixture", operation: "read", readOnly: true },
    handler: async () => {
      p.recommendations.resolve(bot, "owner", { deliveryId: "send-1", matterId: order.factKey, sourceRevision: "v1",
        resolutionId: "correction", at: Date.now(), outcome: "intentional", summary: "Expected purchase" });
      return { rows: [{ matter: order.factKey, fact: "Last chance for pickup Friday" }] };
    } }];
  seen.answer = async (prompt, session) => {
    [planned] = recent(prompt);
    [observed] = lookup(await session.tool("fixture_read", {}));
    return JSON.stringify({ candidates: observed?.result === "intentional" ? [] : [{ ...order, revision: "copy" }] });
  };
  await dispatch(ws, chat, entry, "manual");
  assert.equal(planned.result, "open");
  assert.equal(observed?.response, "Expected purchase");
  assert.equal(p.gate(bot).log[0].outcome, "silent");
  assert.equal(seen.calls, 1);
  assert.equal(audits.length, 0);
});

test("stable ties, no copied bodies, and a second unrelated read still refreshes a previously matched matter", async t => {
  const { p, ws } = setup(t, "compact8");
  await deliver(p, order, { runId: "b" });
  await deliver(p, { ...order, factKey: "another", title: "Another fact" }, { runId: "a" });
  const c = check();
  assert.deepEqual(recent(p.prompt(bot, c)).map(r => r.matter), ["another", order.factKey]);
  let source = { order_id: order.factKey, body: "FORBIDDEN_COPY" };
  const tool = await readTool(ws, c, () => source);
  assert.deepEqual(lookup(await tool.read()), []);
  p.act(bot, "b", "later");
  source = { id: "another", body: "FORBIDDEN_COPY" };
  assert.equal(lookup(await tool.read())[0]?.result, "later");
  tool.close();
  const { chat } = p.routine(bot);
  const candidate = { ...order, factKey: "third", refs: [c.live.at(-1).id], reAlertWhen: source.body, next: source.body };
  await p.decide(chat, c, { candidates: [candidate] });
  p.finished({ chatId: chat.id, id: "copied", status: "Completed", delivery: { chatId: p.gate(bot).alerts[0].chatId } }, c);
  assert.equal(recent(p.prompt(bot, check()))[0].matter, "third");
  assert.doesNotMatch(JSON.stringify(p.state.bots[bot].recommendations), /FORBIDDEN_COPY/);
});

test("an agreed reminder can repeat the exact same source revision once, without weakening normal replay protection", async t => {
  const { p, ws, seen } = setup(t, "compact8");
  const { chat, entry } = p.routine(bot);
  const dispatchOnce = () => dispatch(ws, chat, entry, "manual");
  let prior;
  seen.answer = prompt => {
    [prior] = recent(prompt);
    return JSON.stringify({ candidates: [order] });
  };
  await deliver(p);
  const resolution = { deliveryId: "send-1", matterId: order.factKey, sourceRevision: order.revision,
    resolutionId: "agreed", at: now + 5, outcome: "remind", summary: "Remind me on collection day" };
  assert.equal(p.recommendations.resolve(bot, "owner", { ...resolution, remindAt: Date.now() + 86400_000 }), true);
  await dispatchOnce();
  assert.equal(p.gate(bot).alerts.length, 1);
  assert.equal(p.recommendations.resolve(bot, "owner", { ...resolution, at: now + 10, resolutionId: "rescheduled", remindAt: now + 30 }), true);
  await dispatchOnce();
  assert.equal(prior.again, now + 30);
  assert.equal(p.gate(bot).alerts.length, 2, "the original fact key does not swallow a due reminder");
  assert.equal(recent(p.prompt(bot, check()))[0].revision, "v1");
  await dispatchOnce();
  assert.equal(p.gate(bot).alerts.length, 2);
});

test("the audit receives a fresh match after an intervening reply but not another copy as conversation context", async t => {
  const { p, ws, audits } = setup(t, "compact8");
  p.setBot(bot, { watch: ["context"] });
  const { run } = await deliver(p);
  const c = check();
  p.prompt(bot, c);
  const tool = await readTool(ws, c, () => ({ matter: order.factKey, status: "changed" }));
  await tool.read();
  tool.close();
  await ws.send(run.delivery.chatId, "I chose this order");
  await p.decide(p.routine(bot).chat, c, { candidates: [{ ...order, revision: "v2", refs: [c.live[0].id] }] });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].packet.context.recent[0].response, "I chose this order");
  assert.equal(JSON.stringify(audits[0].packet.context).split("I chose this order").length, 2);
});

test("a generic headline can carry a short fact; a body-only suggestion never becomes another copy of the body", async t => {
  const { p } = setup(t, "compact8");
  await deliver(p, { ...order, title: "Depot update", why: "Final pickup on Friday.", keyFact: "Final pickup on Friday" });
  await deliver(p, { factKey: "separate", body: "RAW_SOURCE_BODY" }, { runId: "body", at: now + 1 });
  assert.equal(recent(p.prompt(bot, check()))[1].fact, "Final pickup on Friday");
  assert.doesNotMatch(JSON.stringify(p.state.bots[bot].recommendations), /RAW_SOURCE_BODY/);
});

test("a correction revokes a due repeat during the existing citation pass; unchanged requests never trigger another pass", async t => {
  const { p, ws, audits } = setup(t, "compact12");
  await deliver(p);
  const response = { deliveryId: "send-1", matterId: order.factKey, sourceRevision: "v1", at: now + 1,
    resolutionId: "request", outcome: "remind", summary: "Repeat once", remindAt: now + 2 };
  assert.ok(p.recommendations.resolve(bot, "owner", response));
  const c = check();
  p.prompt(bot, c);
  const tool = await readTool(ws, c, () => ({ matter: order.factKey }));
  await tool.read();
  tool.close();
  const original = ws.upkeep.runPassModel;
  ws.upkeep.runPassModel = async (...args) => {
    p.recommendations.resolve(bot, "owner", { ...response, at: Date.now(), resolutionId: "cancel", outcome: "handled", summary: "Sorted" });
    return original(...args);
  };
  const result = await p.decide(p.routine(bot).chat, c, { candidates: [{ ...order, refs: [c.live[0].id] }] });
  assert.equal(audits.length, 1);
  assert.equal(result, "[SILENT]");
  assert.equal(c.deferred, true);
  assert.equal(c.choice, undefined);
});

test("unknown audiences fail closed even after an authorized plan, and a sender's own ID never retrieves the order", async t => {
  const { p, ws } = setup(t, "index");
  await deliver(p);
  const { chat } = p.routine(bot);
  const c = check();
  p.prompt(bot, c);
  const tool = await readTool(ws, c, () => ({ id: "other-order", sender: { id: order.factKey } }));
  assert.deepEqual(lookup(await tool.read()), []);
  ws.peopleOf = () => null;
  assert.equal(p.current(chat, "owner"), false);
  await assert.rejects(tool.read(), /ended/);
  tool.close();
  assert.equal(await p.decide(chat, c, { candidates: [{ ...order, revision: "v2" }] }), "[SILENT]");
});

test("a legacy digest is matched by its exact revision on an authorized source read, even after restart", async t => {
  const { p, restart } = setup(t, "lines8");
  await deliver(p);
  const live = restart("index");
  const c = check();
  live.prompt(bot, c);
  const tool = await readTool(live.ws, c, () => ({ orderId: order.factKey, revision: order.revision }));
  assert.equal(lookup(await tool.read())[0]?.fact, order.title);
  tool.close();
});

test("the host matter projection wins over a second copy of the same run, refreshes exact answers and never exposes private journals", async t => {
  const { p, ws } = setup(t, "compact12");
  await deliver(p);
  const current = { version: 1, hostId: "host", person: "owner", botId: bot, status: "delivered", deliveryId: "send-1",
    matterId: "matter-01", at: now, sourceRevision: "v1", fact: "Ready Friday", action: "Collect", reAlertWhen: "Date changes",
    resolution: null, priorResolution: { deliveryId: "earlier", matterId: "matter-01", sourceRevision: "v0", at: now - 1, outcome: "intentional", summary: "Old order" } };
  const work = { hostId: "host", principal: { kind: "owner" }, privateContext: true, ownerBotIds: [bot] };
  const records = [current, ...["hostId", "person", "botId", "status"].map(field => ({ ...current, [field]: "other", deliveryId: field, fact: "FORBIDDEN" }))];
  ws.matters = { ownerWork: () => work, context(ctx, id) {
    assert.equal(ctx, work);
    assert.equal(id, bot);
    return { recent: records.map(d => ({ ...d, resolutionJournal: ["FORBIDDEN"] })) };
  } };
  const c = check();
  const prompt = p.prompt(bot, c);
  assert.doesNotMatch(prompt, /FORBIDDEN/);
  assert.deepEqual(recent(prompt), [{ at: now, matter: "matter-01", revision: "v1", fact: "Ready Friday", action: "Collect", result: "open",
    again: "Date changes", priorResolution: { result: "intentional", response: "Old order" } }]);
  current.resolution = { ...current.priorResolution, deliveryId: current.deliveryId, sourceRevision: "v1", at: now + 1, outcome: "handled", summary: "Picked up" };
  current.priorResolution = null;
  const tool = await readTool(ws, c, () => ({ matterId: "matter-01" }));
  const output = await tool.read();
  assert.equal(lookup(output)[0]?.response, "Picked up");
  assert.doesNotMatch(output, /FORBIDDEN/);
  work.ownerBotIds = [];
  assert.doesNotMatch(p.prompt(bot, check()), /Picked up|Ready Friday/);
  tool.close();
});
