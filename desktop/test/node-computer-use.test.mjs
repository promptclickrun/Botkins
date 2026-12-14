import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "./starter.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-cua-driver.mjs", import.meta.url));

function makeNodeWorkspace(t, { computerUse = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-node-cua-"));
  const logFile = join(dir, "node-cua.jsonl");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const client = async () => ({
    createSession: async () => ({ setTools: async () => {}, on: () => () => {}, disconnect: async () => {}, send: async () => "m1" }),
    resumeSession: async () => ({ setTools: async () => {}, on: () => () => {}, disconnect: async () => {}, send: async () => "m1" }),
    deleteSession: async () => {},
  });

  const ws = new Workspace(dir, client, () => {}, {
    computerUse: {
      command: process.execPath,
      args: [FIXTURE],
      env: { FAKE_CUA_LOG: logFile },
    },
  });
  t.after(() => ws.computerUse.close());

  ws.nodeHost.setup({ name: "Mac Studio" });
  ws.setPreferences({ computerUse });
  const peer = {
    profileId: "prof-1",
    serverId: "srv-caller",
    serverKey: "key-caller",
    targetId: "srv-node",
    targetKey: "key-node",
    name: "MacBook Pro",
    targetName: "Mac Studio",
    verify: async () => {},
  };
  const readLog = () => {
    try {
      return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { ws, peer, readLog };
}

async function runRelayedJob(ws, peer, { operation, params = {}, answer = "approve" }) {
  const id = randomUUID();
  let status = await ws.nodeHost.receive(peer, "job.submit", {
    id,
    sourceBotId: "pip",
    sourceBotName: "Pip",
    operation,
    params,
    createdAt: Date.now(),
    relayApproval: true,
  });
  for (let i = 0; i < 60 && !["completed", "failed", "denied", "cancelled"].includes(status.status); i++) {
    if (status.ask) {
      status = await ws.nodeHost.receive(peer, "job.answer", { id, askId: status.ask.id, action: answer });
    } else {
      await new Promise((r) => setTimeout(r, 15));
      status = await ws.nodeHost.receive(peer, "job.status", { id });
    }
  }
  return status;
}

test("node host advertises computer.* only when computerUse is enabled and relays approvals (#290)", async (t) => {
  const { ws, peer, readLog } = makeNodeWorkspace(t, { computerUse: false });

  // Off by default: capabilities omit computer.* and submit rejects.
  const offOps = ws.nodeHost.capabilities().operations.map((o) => o.id);
  for (const op of ["computer.apps", "computer.observe", "computer.act"]) {
    assert.ok(!offOps.includes(op), `${op} must not be advertised when computerUse is off`);
  }
  await assert.rejects(
    () =>
      ws.nodeHost.receive(peer, "job.submit", {
        id: randomUUID(),
        sourceBotId: "pip",
        sourceBotName: "Pip",
        operation: "computer.apps",
        params: {},
        createdAt: Date.now(),
        relayApproval: true,
      }),
    /off on this node/i,
  );

  // Enable computerUse on the node host: capabilities now advertise computer.*.
  ws.setPreferences({ computerUse: true });
  const onOps = ws.nodeHost.capabilities().operations.map((o) => o.id);
  for (const op of ["computer.apps", "computer.observe", "computer.act"]) {
    assert.ok(onOps.includes(op), `${op} must be advertised when computerUse is on`);
  }

  // Run computer.apps, computer.observe, computer.act through relayed approval.
  const appsJob = await runRelayedJob(ws, peer, { operation: "computer.apps", params: {} });
  assert.equal(appsJob.status, "completed");
  assert.equal(appsJob.result.apps.length, 2);
  assert.equal(appsJob.result.totalCount, 2);
  assert.equal(appsJob.result.omittedBackground, 5);
  assert.equal(appsJob.result.processes, undefined);

  const queryAppsJob = await runRelayedJob(ws, peer, {
    operation: "computer.apps",
    params: { query: "sign in", limit: 5 },
  });
  assert.equal(queryAppsJob.status, "completed");
  assert.equal(queryAppsJob.result.apps.length, 1);
  assert.equal(queryAppsJob.result.apps[0].name, "Safari");
  assert.equal(queryAppsJob.result.totalCount, 1);
  assert.equal(queryAppsJob.result.omittedBackground, 5);

  const bgAppsJob = await runRelayedJob(ws, peer, {
    operation: "computer.apps",
    params: { include_background: true, query: "helper" },
  });
  assert.equal(bgAppsJob.status, "completed");
  assert.equal(bgAppsJob.result.apps.length, 1);
  assert.equal(bgAppsJob.result.apps[0].name, "HelperDaemon");
  assert.equal(bgAppsJob.result.omittedBackground, 0);

  await assert.rejects(
    () =>
      ws.nodeHost.receive(peer, "job.submit", {
        id: randomUUID(),
        sourceBotId: "pip",
        sourceBotName: "Pip",
        operation: "computer.apps",
        params: { limit: 0 },
        createdAt: Date.now(),
        relayApproval: true,
      }),
    /limit must be an integer/i,
  );

  const obsJob = await runRelayedJob(ws, peer, { operation: "computer.observe", params: { pid: 4242 } });
  assert.equal(obsJob.status, "completed");
  assert.equal(obsJob.result.window_id, 1001);

  const actJob = await runRelayedJob(ws, peer, {
    operation: "computer.act",
    params: { action: "click", pid: 4242, element_token: "tok-submit" },
  });
  assert.equal(actJob.status, "completed");
  assert.equal(actJob.result.delivery_mode, "background");
  assert.equal(actJob.result.effect.delivered, true);
  assert.equal(readLog().filter((c) => c.name === "click").length, 1);

  // Secure-field refusal runs while building the job (BEFORE askSource / approval)!
  const recordsBefore = ws.nodeHost.records.length;
  await assert.rejects(
    () =>
      ws.nodeHost.receive(peer, "job.submit", {
        id: randomUUID(),
        sourceBotId: "pip",
        sourceBotName: "Pip",
        operation: "computer.act",
        params: { action: "type_text", pid: 4242, element_token: "tok-password", text: "secret" },
        createdAt: Date.now(),
        relayApproval: true,
      }),
    /secure\/password field/i,
  );
  assert.equal(ws.nodeHost.records.length, recordsBefore, "refused secure-field computer.act must not create a job or askSource");
  assert.equal(readLog().filter((c) => c.name === "type_text").length, 0);

  // Non-secure type_text on node host shows visible typed text (with control chars) in the relayed approval preview!
  const typeId = randomUUID();
  let typeStatus = await ws.nodeHost.receive(peer, "job.submit", {
    id: typeId,
    sourceBotId: "pip",
    sourceBotName: "Pip",
    operation: "computer.act",
    params: { action: "type_text", pid: 4242, element_token: "tok-search", text: "hello\nnode\t\x07" },
    createdAt: Date.now(),
    relayApproval: true,
  });
  for (let i = 0; i < 40 && !typeStatus.ask; i++) {
    await new Promise((r) => setTimeout(r, 15));
    typeStatus = await ws.nodeHost.receive(peer, "job.status", { id: typeId });
  }
  assert.ok(typeStatus.ask, "relayed approval ask was created");
  assert.match(typeStatus.ask.preview, /hello\\nnode\\t\\x07/, "node approval preview must show typed text with visible control characters");
  assert.match(typeStatus.ask.detail, /hello\\nnode\\t\\x07/, "node approval detail must show typed text with visible control characters");
  typeStatus = await ws.nodeHost.receive(peer, "job.answer", { id: typeId, askId: typeStatus.ask.id, action: "deny" });
  for (let i = 0; i < 40 && typeStatus.status === "pending"; i++) {
    await new Promise((r) => setTimeout(r, 15));
    typeStatus = await ws.nodeHost.receive(peer, "job.status", { id: typeId });
  }
  assert.equal(typeStatus.status, "denied");
});

test("Always allow on a node covers clicks but never typing: each type_text asks again", async (t) => {
  const { ws, peer, readLog } = makeNodeWorkspace(t, { computerUse: true });
  await runRelayedJob(ws, peer, { operation: "computer.observe", params: { pid: 4242 } });
  const click = await runRelayedJob(ws, peer, { operation: "computer.act", params: { action: "click", pid: 4242, element_token: "tok-submit" }, answer: "remember" });
  assert.equal(click.status, "completed");
  const grantsAfterClick = ws.nodeHost.grants.length;
  assert.ok(grantsAfterClick >= 1, "remember stores a grant for clicks");
  const typed = await runRelayedJob(ws, peer, { operation: "computer.act", params: { action: "type_text", pid: 4242, element_token: "tok-search", text: "one" }, answer: "remember" });
  assert.equal(typed.status, "completed");
  assert.equal(ws.nodeHost.grants.length, grantsAfterClick, "remember on type_text stores no grant");
  const id = randomUUID();
  let status = await ws.nodeHost.receive(peer, "job.submit", {
    id, sourceBotId: "pip", sourceBotName: "Pip", operation: "computer.act",
    params: { action: "type_text", pid: 4242, element_token: "tok-search", text: "two" }, createdAt: Date.now(), relayApproval: true,
  });
  for (let i = 0; i < 40 && !status.ask && status.status === "pending"; i++) {
    await new Promise((r) => setTimeout(r, 15));
    status = await ws.nodeHost.receive(peer, "job.status", { id });
  }
  assert.ok(status.ask, "a second type_text still asks even after Always allow");
  await ws.nodeHost.receive(peer, "job.answer", { id, askId: status.ask.id, action: "deny" });
  assert.equal(readLog().filter((c) => c.name === "type_text").length, 1);
});

test("remote sequence pins one peer, waits for verified results, and cancels an outstanding approval on takeover", async t => {
  const { ws: node, peer, readLog } = makeNodeWorkspace(t, { computerUse: true });
  const { ws } = makeNodeWorkspace(t);
  const requests = [];
  ws.teamworkPeers = {
    available: () => true,
    hosts: () => [{ serverId: "node-1", name: "Mac Studio", pin: "pair" }],
    call: (host, op, body, pin) => {
      assert.equal(host, "node-1");
      assert.equal(pin, "pair");
      requests.push({ op, body });
      return op === "capabilities" ? node.nodeHost.capabilities() : node.nodeHost.receive(peer, op, body);
    },
  };
  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "remote", chatId: chat.id, botId: "pip" };
  const task = { run };
  ws.active.set(chat.id, task);
  t.after(() => ws.active.delete(chat.id));
  const tools = new Map(ws.teamwork.tools(ws.bot("pip"), chat, run, task).map(tool => [tool.name, tool.handler]));
  const target = { host: "node-1", pid: 4242, window_id: "1001" };
  const invoke = async (name, args, count) => {
    let next = once(ws.events, "request");
    const pending = tools.get(name)(args);
    for (let i = 0; i < count; i++) {
      await Promise.race([next, pending.then(() => assert.fail("Expected approval"))]);
      const [card] = ws.interactions.snapshot();
      assert.ok(card.nodeAsk);
      if (i + 1 < count) next = once(ws.events, "request");
      ws.interactions.respond(card.id, { action: "approve" });
    }
    return JSON.parse(await pending);
  };
  await invoke("node_computer_observe", target, 1);
  const step = { action: "set_value", element_token: "tok-search", text: "sample-private" };
  const args = { ...target, steps: [step, { action: "click", element_token: "tok-submit", expect: "focused" }] };
  const result = await invoke("node_computer_sequence", args, 2);
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map(r => r.outcome), ["value_matches", "focused"]);
  assert.doesNotMatch(JSON.stringify([result, node.nodeHost.persisted(), run.teamwork]), /sample-private/);
  assert.equal(requests.filter(r => r.op === "capabilities").length, 2);
  assert.equal(requests.filter(r => r.op === "job.submit" && r.body.operation === "computer.step").length, 2);
  assert.ok(requests.some(r => r.op === "job.status" && r.body.waitMs === 2500));
  const request = once(ws.events, "request");
  const stopped = assert.rejects(tools.get("node_computer_sequence")(args), /paused|abort/i);
  await request;
  await ws.computerUse.pauseAndDrain();
  await stopped;
  assert.equal(ws.interactions.snapshot().length, 0);
  assert.equal(node.nodeHost.records.at(-1).status, "cancelled");
  assert.equal(readLog().filter(c => c.name === "set_value").length, 1);
});

test("teamwork exposes node_computer_apps, node_computer_observe, and node_computer_act tools", (t) => {
  const { ws } = makeNodeWorkspace(t, { computerUse: true });
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  const bot = ws.bot("pip");
  const run = { id: "run-1", chatId, botId: bot.id };
  const task = { stopped: false, run };
  ws.active.set(chatId, task);
  t.after(() => ws.active.delete(chatId));

  // Force remote host availability so teamwork tools are exposed.
  ws.teamworkPeers = {
    available: () => true,
    configured: () => true,
    hosts: () => [{ id: "node-1", name: "Mac Studio", online: true }],
  };
  const tools = new Map(ws.teamwork.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  for (const name of ["node_computer_apps", "node_computer_observe", "node_computer_act"]) {
    assert.ok(tools.has(name), `missing teamwork tool ${name}`);
  }
  const appsProps = tools.get("node_computer_apps").parameters.properties;
  assert.equal(appsProps.query.type, "string");
  assert.equal(appsProps.limit.type, "integer");
  assert.equal(appsProps.include_background.type, "boolean");
  assert.match(tools.get("node_computer_apps").description, /omittedBackground/);
  assert.match(tools.get("node_computer_act").description, /escalation\.suggested/);
});
