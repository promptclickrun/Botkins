import test from "node:test";
import assert from "node:assert/strict";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
import { currentContext } from "../desktop/proactive-context.mjs";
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
  const open = (recommendationContext, overrides) => new Workspace(dir, client, () => {}, { ...options, recommendationContext, ...overrides });
  let ws = open(variant);
  t.after(() => ws.close());
  ws.proactive.setBot(bot, config);
  const audits = stubVerifier(ws);
  return { ws, p: ws.proactive, seen, audits, restart(mode, overrides) { ws.close(); ws = open(mode, overrides); return ws.proactive; } };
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
  Object.assign(ws.matters, { ownerWork: () => work, context(ctx, id) {
    assert.equal(ctx, work);
    assert.equal(id, bot);
    return { recent: records.map(d => ({ ...d, resolutionJournal: ["FORBIDDEN"] })) };
  } });
  const c = check();
  const prompt = p.prompt(bot, c);
  assert.doesNotMatch(prompt, /FORBIDDEN/);
  assert.deepEqual(recent(prompt), [{ at: now, matter: "matter-01", revision: "v1", fact: "Ready Friday", action: "Collect", result: "open",
    again: "Date changes", priorResolution: { result: "intentional", response: "" } }], "no earlier receipt to guard the summary");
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

function source(ws, handler) {
  ws.mac.tools = () => [{ name: "fixture_read", parameters: { type: "object" },
    sourceMeta: { connector: "fixture", operation: "read", readOnly: true }, handler }];
}

const packet = (candidate, output) => JSON.stringify({ candidates: [{ ...candidate,
  ...(output && { refs: [output.split(" ")[0]] }) }] });
const settle = (p, fields = {}) => p.recommendations.resolve(bot, "owner", {
  deliveryId: "send-1", matterId: order.factKey, sourceRevision: "v1", resolutionId: "receipt",
  at: now + 3, outcome: "handled", summary: "Already collected", ...fields,
});

test("dispatch and restart exclude embedded, normalized and nested source bodies from every compact field", async t => {
  const { p, ws, seen, restart } = setup(t, "compact8");
  const { chat, entry } = p.routine(bot);
  const body = "Return the blue parcel to the west desk by Friday.";
  const nested = "Please deliver\nthe green box.";
  const normalized = "RETURN the blue parcel TO THE WEST DESK by Friday";
  const strip = text => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const clean = data => {
    const text = strip(JSON.stringify(data));
    for (const value of [body, nested]) assert.equal(text.includes(strip(value)), false, "compact field copied the source");
  };
  source(ws, async () => ({ id: "order-17", body, more: [{ body: { content: nested } }] }));
  seen.answer = async (_, session) => packet({ ...order, title: "Reminder: " + normalized, keyFact: normalized,
    factKey: "shop:" + strip(body), revision: "id:" + strip(nested), next: "Instructions: " + body,
    offer: { label: "Please deliver the green BOX!", prompt: "Prepare" }, reAlertWhen: "If still open: " + body },
  await session.tool("fixture_read", {}));
  await dispatch(ws, chat, entry, "manual");
  const [row] = p.state.bots[bot].recommendations.owner;
  assert.ok(row.runId);
  clean(row);
  const live = restart("compact8");
  clean(live.state.bots[bot].recommendations);
  clean(live.prompt(bot, check()));
  assert.equal(recent(live.prompt(bot, check())).length, 1);
  joinDelivery(live.ws, { deliveryId: row.runId, at: row.at, sourceRevision: row.revision,
    fact: `Note: ${normalized}`, action: `Instructions: ${body}`, reAlertWhen: `Still open? ${body}`,
    resolution: { resolutionId: "responded", deliveryId: row.runId, sourceRevision: row.revision, matterId: "matter-01",
      at: row.at + 1, outcome: "handled", summary: `Reply: ${normalized}` } });
  clean(live.prompt(bot, check()));
});

// Same public projection and exact answer identity as Matters.context. No
// storage access: these rows are replaced, not mutated by the adapter.
function joinDelivery(ws, overrides = {}) {
  const work = { hostId: "host", principal: { kind: "owner" }, privateContext: true, ownerBotIds: [bot] };
  const d = { version: 1, hostId: "host", person: "owner", botId: bot, status: "delivered", deliveryId: "send-1",
    matterId: "matter-01", sourceRevision: "v1", at: now, fact: "Pickup Friday", action: "Collect",
    reAlertWhen: "Day changes", resolution: null, priorResolution: null, ...overrides };
  const rows = [d];
  // Stub the projection, not the store: Workspace.save still calls persisted().
  Object.assign(ws.matters, { ownerWork: () => work, context: (ctx, id, limit, matterId) => {
    assert.equal(ctx, work);
    assert.equal(id, bot);
    return { recent: structuredClone(rows.slice(0, limit)), matching: structuredClone(rows.find(r => r.matterId === matterId) ?? null) };
  } });
  return { d, rows, cancel() {
    d.resolution = { deliveryId: d.deliveryId, sourceRevision: d.sourceRevision, matterId: d.matterId, resolutionId: "cancel",
      at: now + 7, outcome: "handled", summary: "Collected by courier" };
  } };
}

test("the joined delivery preserves scoped event lookup, exact local outcomes and the newest canonical revision", async t => {
  const { p, ws } = setup(t, "index");
  await deliver(p);
  const { d, rows, cancel } = joinDelivery(ws);
  assert.ok(settle(p));
  const c = check();
  p.prompt(bot, c);
  const tool = await readTool(ws, c, () => ({ eventKey: order.factKey }));
  const [first] = lookup(await tool.read());
  assert.equal(first?.matter, d.matterId);
  assert.equal(first.response, "Already collected");
  const decision = (...keys) => p.recommendations.decision(bot, c, keys.map(factKey => ({ factKey })));
  assert.deepEqual(decision(order.factKey, d.matterId), [first]);
  assert.deepEqual(decision("order-170"), []);
  cancel();
  assert.equal(lookup(await tool.read())[0]?.response, "Collected by courier");
  rows.unshift({ ...d, at: now + 8, deliveryId: "send-2", sourceRevision: "v2", resolution: null, priorResolution: d.resolution });
  const [latest] = decision(order.factKey);
  assert.equal(latest.revision, "v2");
  assert.equal(latest.result, "open");
  assert.equal(latest.priorResolution.result, "handled");
  assert.equal(settle(p, { at: now + 10, resolutionId: "late" }), false);
  tool.close();
});

test("canonical cancellation during citation invalidates a joined same-revision reminder before delivery", async t => {
  const { p, ws, seen, audits } = setup(t, "compact8");
  await deliver(p);
  const { cancel } = joinDelivery(ws);
  assert.ok(settle(p, { outcome: "remind", summary: "Repeat once", remindAt: now + 4 }));
  source(ws, async () => ({ eventKey: order.factKey, revision: "v1" }));
  seen.answer = async (_, session) => packet(order, await session.tool("fixture_read", {}));
  const audit = ws.upkeep.runPassModel;
  ws.upkeep.runPassModel = async (...args) => { cancel(); return audit(...args); };
  const { chat, entry } = p.routine(bot);
  await dispatch(ws, chat, entry, "manual");
  assert.equal(audits.length, 1);
  assert.equal(seen.calls, 1);
  assert.equal(p.gate(bot).alerts.length, 1);
  assert.equal(recent(p.prompt(bot, check()))[0].result, "handled");
  await dispatch(ws, chat, entry, "manual");
  assert.equal(p.gate(bot).alerts.length, 1, "a canceled occurrence cannot be resurrected by a proposal");
});

test("the last unchanged reread invalidates a stale proposal; the next scheduled plan can still report a material change", async t => {
  const { p, ws, seen } = setup(t, "compact8");
  await deliver(p);
  const { chat, entry } = p.routine(bot);
  const gate = p.gate(bot);
  const before = gate.lastSweepAt;
  let reads = 0, updated;
  source(ws, async () => {
    if (++reads === 2) updated = settle(p);
    return { eventKey: order.factKey, revision: "v2", state: "charge" };
  });
  const planned = [];
  seen.answer = async (prompt, session) => {
    const [last] = recent(prompt);
    planned.push(last?.result);
    return packet({ ...order, revision: "v2", title: last?.result === "handled" ? "New fee after collection" : "Stale draft" },
      await session.tool("fixture_read", {}));
  };
  await dispatch(ws, chat, entry, "manual");
  assert.equal(updated, true);
  assert.equal(reads, 2);
  assert.equal(seen.calls, 1);
  assert.equal(gate.alerts.length, 1);
  assert.equal(gate.lastSweepAt, before);
  assert.match(gate.log[0].decision, /context or access changed/);
  await dispatch(ws, chat, entry, "manual");
  assert.deepEqual(planned, ["open", "handled"]);
  assert.equal(gate.alerts.length, 2);
  assert.equal(gate.log[0].said, "New fee after collection");
});

test("without citations an unseen matching delivery invalidates only the stale attempt, including outside the index", async t => {
  const { p, ws, seen, audits } = setup(t, "index");
  await deliver(p);
  const { chat, entry } = p.routine(bot);
  const { d, rows } = joinDelivery(ws);
  const plans = [];
  seen.answer = async prompt => {
    plans.push(lookup(prompt)[0]?.revision);
    if (seen.calls === 1) rows.unshift({ ...d, sourceRevision: "v2", at: now + 1, deliveryId: "concurrent" });
    return packet({ ...order, revision: "v3", title: "Another change" });
  };
  await dispatch(ws, chat, entry, "manual");
  assert.equal(seen.calls, 1);
  assert.equal(p.gate(bot).alerts.length, 1);
  await dispatch(ws, chat, entry, "manual");
  assert.equal(audits.length, 0);
  assert.deepEqual(plans, [undefined, "v2"]);
  assert.equal(p.gate(bot).alerts.length, 2);
});

test("an uncited late action defers once without consuming the sweep or waking an auditor", async t => {
  const { p, ws, seen, audits } = setup(t, "compact8");
  await deliver(p);
  const { chat, entry } = p.routine(bot);
  const before = p.gate(bot).lastSweepAt;
  seen.answer = prompt => {
    if (seen.calls === 1) settle(p);
    return recent(prompt)[0].result === "handled" ? "[SILENT]" : packet({ ...order, revision: "v2" });
  };
  await dispatch(ws, chat, entry, "manual");
  assert.equal(p.gate(bot).alerts.length, 1);
  assert.equal(p.gate(bot).lastSweepAt, before);
  await dispatch(ws, chat, entry, "manual");
  assert.equal(p.gate(bot).alerts.length, 1);
  assert.equal(seen.calls, 2);
  assert.equal(audits.length, 0);
  assert.ok(p.gate(bot).lastSweepAt > before);
});

test("a changed read already reaches the proposer, who can still choose the revised alert on that turn", async t => {
  const { p, ws, seen } = setup(t, "compact8");
  await deliver(p);
  const { chat, entry } = p.routine(bot);
  let reads = 0, reconciled = false;
  source(ws, async () => {
    if (++reads === 2) settle(p);
    return { eventKey: order.factKey, revision: `v${reads + 1}` };
  });
  seen.answer = async (prompt, session) => {
    if (seen.calls === 1) return packet({ ...order, revision: "v2" }, await session.tool("fixture_read", {}));
    reconciled = prompt.includes("Already collected");
    return packet({ ...order, revision: "v3", title: "Fee posted after collection" });
  };
  await dispatch(ws, chat, entry, "manual");
  assert.equal(reconciled, true);
  assert.equal(seen.calls, 2);
  assert.equal(p.gate(bot).log[0].said, "Fee posted after collection");
});

test("a host ID cannot bypass the original event's canceled reminder or replay a successful occurrence", async t => {
  const { p, ws, seen } = setup(t, "compact8");
  await deliver(p);
  const { d, cancel } = joinDelivery(ws);
  const { chat, entry } = p.routine(bot);
  seen.answer = () => packet({ ...order, factKey: d.matterId, remindAt: now, outcome: "remind" });
  cancel();
  await dispatch(ws, chat, entry, "manual");
  assert.equal(p.gate(bot).alerts.length, 1, "renaming an event is not a new revision");
  assert.ok(settle(p, { matterId: d.matterId, at: now + 10, outcome: "remind", remindAt: now + 11 }));
  await dispatch(ws, chat, entry, "manual");
  assert.equal(p.gate(bot).alerts.length, 2);
  await dispatch(ws, chat, entry, "manual");
  assert.equal(p.gate(bot).alerts.length, 2);
});

test("a stale attempt cannot deliver after an exact tie replacement during final routing", async t => {
  const { p } = setup(t, "compact12");
  await deliver(p);
  const c = check();
  p.prompt(bot, c);
  const next = { ...order, revision: "v2", title: "Pickup time changed" };
  assert.match(await p.decide(p.routine(bot).chat, c, { candidates: [next] }), /Pickup time changed/);
  await deliver(p, { ...order, factKey: "unrelated" }, { runId: "other" });
  assert.equal(p.deliveryAllowed(bot, c), true);
  p.recommendations.insert(bot, "owner", { ...p.state.bots[bot].recommendations.owner.find(r => r.runId === "send-1"), runId: "earlier-sort" });
  assert.equal(p.deliveryAllowed(bot, c), false);
  assert.equal(c.deferred, true);
  assert.equal(c.choice, undefined);
});

test("a scoped alias cannot carry a due occurrence across a different canonical delivery or source revision", async t => {
  const { p, ws } = setup(t, "compact8");
  await deliver(p);
  const { d, rows } = joinDelivery(ws);
  assert.ok(settle(p, { outcome: "remind", remindAt: now + 4 }));
  const c = check();
  p.prompt(bot, c);
  const occurrence = () => p.recommendations.occurrence(bot, c, order.factKey, order.revision, Date.now());
  assert.ok(occurrence());
  d.sourceRevision = "v2";
  assert.equal(occurrence(), undefined);
  d.sourceRevision = order.revision;
  rows.unshift({ ...d, deliveryId: "newest", at: now + 5 });
  assert.equal(occurrence(), undefined);
  assert.equal(settle(p, { resolutionId: "superseded", at: now + 10 }), false);
});

test("an unseen answer to the cited event cannot slip through a renamed proposal key", async t => {
  const { p, ws, seen } = setup(t, "compact8");
  await deliver(p);
  const { chat, entry } = p.routine(bot);
  let reads = 0;
  source(ws, async () => {
    if (++reads === 2) settle(p);
    return { eventKey: order.factKey, revision: "v2" };
  });
  seen.answer = async (_, session) => packet({ ...order, factKey: "changed-wording", revision: "v2" },
    await session.tool("fixture_read", {}));
  await dispatch(ws, chat, entry, "manual");
  assert.equal(reads, 2);
  assert.equal(p.gate(bot).alerts.length, 1);
  assert.match(p.gate(bot).log[0].decision, /context or access changed/);
});

test("a later private answer cannot first introduce the source body after a clean dispatch and restart", async t => {
  const { p, ws, seen, restart } = setup(t, "compact8");
  const { chat, entry } = p.routine(bot);
  source(ws, async () => ({ id: order.factKey, body: "Return the blue parcel to the west desk by Friday." }));
  seen.answer = async (_, session) => packet(order, await session.tool("fixture_read", {}));
  await dispatch(ws, chat, entry, "manual");
  const [row] = p.state.bots[bot].recommendations.owner;
  const live = restart("compact8");
  const summary = "Done: return the BLUE parcel to the WEST desk by FRIDAY";
  assert.ok(settle(live, { at: row.at + 1, deliveryId: row.runId, summary }));
  assert.doesNotMatch(JSON.stringify(live.state.bots[bot].recommendations), /blue parcel/i);
  joinDelivery(live.ws, { deliveryId: row.runId, at: row.at, fact: summary, action: summary,
    reAlertWhen: summary, resolution: { resolutionId: "answer", deliveryId: row.runId, sourceRevision: "v1",
      matterId: "matter-01", at: row.at + 2, outcome: "handled", summary } });
  const prompt = live.prompt(bot, check());
  assert.equal(recent(prompt)[0].result, "handled");
  assert.doesNotMatch(prompt, /blue parcel/i);
});

const parcelBody = "Return the blue parcel to the west desk by Friday.";
const copiedSummary = "Done: return the BLUE parcel, to the WEST desk by FRIDAY!";
const otherBody = "An unrelated batch record for the red suitcase.";
const parcel = { id: "order-17", body: parcelBody };

async function cleanReceipt(t, result, select) {
  const fixture = setup(t, "compact8");
  const { p, ws, seen } = fixture;
  if (select) stubVerifier(ws, select);
  source(ws, async () => result);
  seen.answer = async (_, session) => packet(order, await session.tool("fixture_read", {}));
  const { chat, entry } = p.routine(bot);
  await dispatch(ws, chat, entry, "manual");
  assert.equal(seen.calls, 1);
  const [row] = p.state.bots[bot].recommendations.owner;
  assert.equal(row.matter, order.factKey);
  assert.equal(row.fact, order.title);
  assert.doesNotMatch(JSON.stringify(row), /blue parcel|red suitcase|fixture_read|live-/i);
  seen.answer = () => "[SILENT]";
  return { ...fixture, row };
}

for (const [shape, result] of [
  ["different event ID", parcel],
  ["nested child ID", { id: order.factKey, message: { id: "child-id", body: parcelBody } }],
  ["unkeyed source", { body: parcelBody }],
  ["ambiguous batch", { rows: [{ id: order.factKey, body: otherBody }, parcel] }],
]) {
  test(`cited ${shape}: a real private reply cannot restore the body after two restarts`, async t => {
    const { restart, row } = await cleanReceipt(t, result);
    const live = restart("compact8");
    await live.ws.send(row.chatId, "Done: " + parcelBody, { clientMessageId: "owner-reply" });
    const prompt = restart("compact8").prompt(bot, check());
    assert.equal(recent(prompt)[0].result, "reply");
    assert.doesNotMatch(prompt, /blue parcel|red suitcase/i);
  });

  test(`cited ${shape}: a normalized action summary stays out of persisted and projected history`, async t => {
    const { restart, row } = await cleanReceipt(t, result);
    const live = restart("compact8");
    assert.ok(settle(live, { at: row.at + 1, deliveryId: row.runId, summary: copiedSummary }));
    const next = restart("compact8");
    assert.doesNotMatch(JSON.stringify(next.state.bots[bot].recommendations), /blue parcel|red suitcase/i);
    const prompt = next.prompt(bot, check());
    assert.equal(recent(prompt)[0].result, "handled");
    assert.doesNotMatch(prompt, /blue parcel|red suitcase/i);
    const c = check();
    next.prompt(bot, c);
    assert.deepEqual(next.recommendations.decision(bot, c, [{ factKey: parcel.id }]), [], "a citation is not an event alias");
    assert.doesNotMatch(JSON.stringify(next.recommendations.decision(bot, c, [order])), /blue parcel|red suitcase/i);
    if (shape !== "ambiguous batch") {
      assert.ok(settle(next, { at: row.at + 2, deliveryId: row.runId, resolutionId: "safe", summary: "Collected in person" }));
      assert.equal(recent(next.prompt(bot, check()))[0].response, "Collected in person");
    }
  });
}

test("a validated batch citation keeps the selected row's guard but not a sibling with a matching proposal key", async t => {
  const result = { items: [{ id: order.factKey, body: otherBody }, parcel] };
  const { restart, row } = await cleanReceipt(t, result, () => ({ record: ["items", 1], quote: parcelBody }));
  const next = restart("compact8");
  assert.equal(row.blocked?.length, 1);
  const respond = (summary, i) => {
    assert.ok(settle(next, { at: row.at + i, deliveryId: row.runId, resolutionId: `r${i}`, summary }));
    return recent(next.prompt(bot, check()))[0];
  };
  const copy = respond(copiedSummary, 1);
  assert.equal(copy.result, "handled");
  assert.doesNotMatch(JSON.stringify(copy), /blue parcel/i);
  assert.equal(respond("Collected in person", 2).response, "Collected in person");
});

test("an ambiguous source retains the outcome, not batch fingerprints, raw records or a summary", async t => {
  const batch = { items: [parcel, { id: "another-order", body: otherBody }] };
  const { row, restart } = await cleanReceipt(t, batch);
  assert.equal(row.blocked?.length ?? 0, 0);
  const next = restart("compact8");
  assert.ok(settle(next, { at: row.at + 1, deliveryId: row.runId, summary: copiedSummary }));
  const [answer] = recent(next.prompt(bot, check()));
  assert.equal(answer.result, "handled");
  assert.ok(!answer.response);
  joinDelivery(next.ws, { deliveryId: row.runId, at: row.at, resolution: { outcome: "corrected", at: row.at + 2,
    resolutionId: "fix", sourceRevision: "v1", deliveryId: row.runId, summary: otherBody, matterId: "matter-01" } });
  const [correction] = recent(next.prompt(bot, check()));
  assert.equal(correction.result, "corrected");
  assert.ok(!correction.response);
});

test("the same private reply cannot re-enter planning through the conversation evidence path", async t => {
  const { row, restart } = await cleanReceipt(t, parcel);
  const p = restart("compact8");
  p.setBot(bot, { watch: ["context"] });
  await p.ws.send(row.chatId, "Done: " + parcelBody, { clientMessageId: "owner-reply" });
  const live = restart("compact8");
  const c = check();
  c.evidence = currentContext(live.ws, bot, "owner");
  const prompt = live.prompt(bot, c);
  assert.equal(recent(prompt)[0].result, "reply");
  assert.doesNotMatch(prompt, /blue parcel/i);
});

test("a body-bearing read without any usable citation cannot supply unchecked free text", async t => {
  const { ws, p, seen, restart } = setup(t, "compact8");
  source(ws, async () => parcel);
  seen.answer = async (_, session) => {
    await session.tool("fixture_read", {});
    return packet(order);
  };
  const { chat, entry } = p.routine(bot);
  await dispatch(ws, chat, entry, "manual");
  const [row] = p.state.bots[bot].recommendations.owner;
  const next = restart("compact8");
  assert.ok(settle(next, { at: row.at + 1, deliveryId: row.runId, summary: copiedSummary }));
  assert.doesNotMatch(JSON.stringify(next.state.bots[bot].recommendations), /blue parcel/i);
  assert.equal(recent(next.prompt(bot, check()))[0].result, "handled");
});

test("only cited evidence contributes durable fingerprints even when another source uses the proposal key", async t => {
  const { ws, p, seen, restart } = setup(t, "compact8");
  source(ws, async ({ selected }) => selected ? parcel : { id: order.factKey, body: otherBody });
  seen.answer = async (_, session) => {
    await session.tool("fixture_read", { selected: false });
    return packet(order, await session.tool("fixture_read", { selected: true }));
  };
  const { chat, entry } = p.routine(bot);
  await dispatch(ws, chat, entry, "manual");
  const [row] = p.state.bots[bot].recommendations.owner;
  assert.equal(row.blocked.length, 1);
  const next = restart("compact8");
  assert.ok(settle(next, { at: row.at + 1, deliveryId: row.runId, summary: copiedSummary }));
  assert.doesNotMatch(JSON.stringify(next.state.bots[bot].recommendations), /blue parcel/i);
  assert.ok(settle(next, { at: row.at + 2, deliveryId: row.runId, resolutionId: "safe", summary: "Already handled" }));
  assert.equal(recent(next.prompt(bot, check()))[0].response, "Already handled");
});

test("a v2 prior answer uses the v1 delivery guard across restart and preserves a safe correction", async t => {
  const { restart, row } = await cleanReceipt(t, { id: order.factKey, body: parcelBody });
  const live = restart("compact8");
  const { d, rows } = joinDelivery(live.ws, { deliveryId: row.runId, at: row.at });
  d.resolution = { deliveryId: row.runId, matterId: d.matterId, sourceRevision: "v1", resolutionId: "first",
    at: row.at + 1, outcome: "handled", summary: "Done: " + parcelBody };
  assert.doesNotMatch(live.prompt(bot, check()), /blue parcel/i);
  rows.unshift({ ...d, deliveryId: "v2-delivery", at: row.at + 2, sourceRevision: "v2", resolution: null, priorResolution: d.resolution });
  const next = restart("compact8");
  const store = joinDelivery(next.ws);
  store.rows.splice(0, 1, ...structuredClone(rows));
  const prompt = next.prompt(bot, check());
  const [latest, earlier] = recent(prompt);
  assert.equal(latest.result, "open");
  assert.equal(earlier.result, "handled");
  assert.equal(latest.priorResolution.result, "handled");
  assert.doesNotMatch(JSON.stringify(earlier), /blue parcel/i);
  assert.doesNotMatch(prompt, /blue parcel/i);
  const answer = store.rows[0].priorResolution;
  answer.summary = "Collected in person";
  assert.equal(recent(next.prompt(bot, check()))[0].priorResolution.response, answer.summary);
  answer.sourceRevision = "wrong-revision";
  const mismatched = recent(next.prompt(bot, check()))[0];
  assert.equal(mismatched.priorResolution.result, "handled");
  assert.ok(!mismatched.priorResolution.response, "a revision mismatch cannot supply free text");
  answer.sourceRevision = "v1";
  answer.deliveryId = "unbound";
  answer.summary = copiedSummary;
  assert.doesNotMatch(next.prompt(bot, check()), /blue parcel/i, "missing receipt cannot supply unchecked text");
});

// Exercise the actual host store, including the journal and chat evidence path.
// The connector ID, model key and canonical matter ID are deliberately distinct.
function record(store, row) {
  const work = store.ownerWork();
  const { matterId } = store.observe(work, { botId: bot, sourceId: parcel.id,
    evidenceKey: "fixture", eventKey: parcel.id, sourceRevision: row.revision });
  const d = { version: 1, hostId: work.hostId, botId: bot, person: "owner", status: "delivered",
    deliveryId: row.runId, matterId, sourceRevision: row.revision, at: row.at,
    fact: row.fact, action: row.action, reAlertWhen: row.again };
  assert.ok(store.recordDelivery(work, d).recorded);
  assert.equal(store.recordDelivery(work, d).recorded, false);
  return matterId;
}

for (const [label, read, summary, expected] of [
  ["copied body", parcel, copiedSummary, ""],
  ["safe summary", parcel, "Collected in person", "Collected in person"],
  ["unresolved batch", { rows: [parcel, { id: order.factKey, body: otherBody }] }, "Collected in person", ""],
]) test(`Matters restart: ${label} stays bound to its original alert in planning and audit`, async t => {
  const { row, ws, restart } = await cleanReceipt(t, read);
  const id = record(ws.matters, row);
  const p = restart("compact8");
  p.setBot(bot, { watch: ["context"] });
  const chat = p.ws.chat(row.chatId);
  await p.ws.send(chat.id, copiedSummary, { clientMessageId: "reply1" });
  const runId = chat.messages.find(m => m.clientMessageId === "reply1").runId;
  const store = p.ws.matters;
  const answer = () => store.answerTurn(store.ownerWork(), chat, runId, { outcome: "handled", summary });
  assert.equal(answer().replay, false);
  assert.equal(answer().replay, true);
  const v2 = await deliver(p, { ...order, revision: "v2", title: "Collection fee changed" },
    { runId: "second", at: Date.now() + 1 });
  assert.ok(v2.run.delivery);
  assert.equal(record(store, p.recommendations.receipts(bot, "owner")[0]), id);
  const live = restart("compact8");
  const restored = live.ws.matters;
  const work = restored.ownerWork();
  assert.equal(restored.answerTurn(work, live.ws.chat(row.chatId), runId, { outcome: "handled", summary }).replay, true);
  assert.equal(restored.matter(id).resolutionJournal.length, 1);
  const [current] = restored.context(work, bot, 2).recent;
  assert.equal(current.resolution, null);
  assert.equal(current.priorResolution.deliveryId, row.runId);
  const c = { ...check(), evidence: currentContext(live.ws, bot, "owner") };
  const prompt = live.prompt(bot, c);
  const [head, prior] = recent(prompt);
  assert.equal(head.result, "open");
  assert.equal(head.revision, "v2");
  assert.deepEqual(head.priorResolution, { result: "handled", response: expected });
  assert.equal(prior.result, "handled");
  assert.equal(prior.response ?? "", expected);
  const audits = stubVerifier(live.ws);
  const tool = await readTool(live.ws, c, () => ({ id: parcel.id, fact: "Fee increased" }));
  const output = await tool.read();
  tool.close();
  await live.decide(live.routine(bot).chat, c, { candidates: [{ ...order, title: "Fee increased", revision: "v3", refs: [output.split(" ")[0]] }] });
  assert.equal(audits.length, 1);
  const context = audits[0].packet.context;
  assert.deepEqual(context.recent, [head]);
  assert.doesNotMatch(JSON.stringify([live.recommendations.receipts(bot, "owner"), prompt, context]), /blue parcel|red suitcase/i);
});

test("host rollback overrides an experimental selector without erasing history, watches or preferences", async t => {
  const { ws, row, restart } = await cleanReceipt(t, parcel);
  record(ws.matters, row);
  const work = ws.matters.ownerWork();
  ws.matters.track(work, { botId: bot, sourceId: parcel.id, title: "Watch collection", next: "Check fee", nextCheckAt: row.at + 5000 });
  ws.matters.resolve(work, row.runId, { outcome: "handled", summary: "Collected" });
  const before = structuredClone([ws.proactive.config(bot), ws.matters.persisted(), ws.proactive.state.bots[bot].recommendations]);
  const rolled = restart("compact8", { recommendationContextRollback: true });
  assert.ok(!rolled.recommendations);
  assert.deepEqual(recent(rolled.prompt(bot, check())), [order.title]);
  await deliver(rolled, { ...order, factKey: "other" }, { runId: "baseline", at: Date.now() });
  const resumed = restart("compact8");
  assert.deepEqual([resumed.config(bot), resumed.ws.matters.persisted(), resumed.state.bots[bot].recommendations], before);
  assert.equal(recent(resumed.prompt(bot, check())).find(r => r.revision === "v1").result, "handled");
});
