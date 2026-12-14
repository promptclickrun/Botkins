import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { listenExternal } from "../desktop/external-agents/transport.mjs";
import { peerTransport, ProtocolError } from "../desktop/external-agents/a2a-peer.mjs";
import { ownerActor } from "../desktop/external-agents/principals.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { until } from "./quiet-turns.mjs";
import { Workspace } from "./starter.mjs";

const owner = ownerActor();
const pip = { mode: "selected", ids: ["pip"] };
const grants = { bots: { view: pip, send: pip, receive: pip }, resources: { attachments: { mode: "all", actions: ["read", "write"] } } };
const send = (text, extra) => ({ message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text }], ...extra } });
const cardPath = "/.well-known/agent-card.json";

async function setup(t, run, endpoint) {
  const dir = tempDir(t), fake = fakeClient(run);
  let ws, server, token, principalId, base;
  const enroll = (overrides = grants) => {
    const p = ws.inbox.principals;
    return p.enroll(p.createInvitation({ overrides }, owner).code, { name: "Gus" });
  };
  async function start() {
    ws = new Workspace(dir, fake.client, () => {});
    ws.state.settings.toolLoading = "always";
    if (!token) ({ token, principalId } = enroll());
    server = await listenExternal(ws, 0, undefined, endpoint ? [{ token, botId: "pip", endpoint }] : []);
    base = `http://127.0.0.1:${server.port}`;
    ws.resumeActive();
  }
  async function close() { await server.close(); ws.close(); }
  await start();
  t.after(close);
  const auth = (url, init = {}, key = token) => fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${key}` } });
  const post = (method, params, key, headers) => auth(base + "/a2a", { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) }, key);
  const rpc = async (...args) => (await post(...args)).json();
  const events = threadId => {
    const { principals, service } = ws.inbox;
    return service.external.read(principals.authenticate(token).caller, "pip", { threadId }).events;
  };
  return { auth, post, rpc, fake, enroll, principalId, events, get ws() { return ws; }, get base() { return base; },
    async restart() { await close(); await start(); } };
}

test("only callable bots appear on the authenticated card; retries and follow-ups retain the exact thread", async t => {
  const host = await setup(t, async () => ({ data: { content: "done" } }));
  const card = await (await host.auth(host.base + cardPath)).json();
  assert.equal(card.protocolVersion, "0.3.0");
  assert.equal(card.url, host.base + "/a2a");
  assert.deepEqual(card.skills.map(s => s.id), ["pip"]);
  assert.equal((await fetch(host.base + cardPath)).status, 401);
  const limited = host.enroll({ bots: { view: pip, send: pip } });
  assert.equal((await host.auth(host.base + cardPath, {}, limited.token)).status, 403);
  const a = send("first"), b = send("second");
  assert.equal((await host.rpc("message/send", a, undefined, { "A2A-Version": "1.0" })).error.code, -32004);
  assert.equal((await host.rpc("tasks/pushNotificationConfig/set", {})).error.code, -32003);
  const [one, two] = await Promise.all([a, b].map(async p => (await host.rpc("message/send", p)).result));
  assert.notEqual(one.contextId, two.contextId);
  await until(() => host.fake.log.sent.length === 2 && !host.ws.active.size);
  await host.restart();
  const retry = (await host.rpc("message/send", a)).result;
  assert.equal(retry.id, one.id);
  assert.equal(retry.history[0].messageId, a.message.messageId);
  assert.equal(retry.status.state, "completed");
  assert.equal((await host.rpc("tasks/get", { id: one.id }, host.enroll().token)).error.code, -32001);
  assert.ok((await host.rpc("message/send", send("wrong", { taskId: one.id, contextId: two.contextId }))).error);
  const next = (await host.rpc("message/send", send("more", { contextId: one.contextId }))).result;
  assert.equal(next.contextId, one.contextId);
  assert.notEqual(next.id, one.id);
  await until(() => host.fake.log.sent.length === 3 && !host.ws.active.size);
  assert.equal(host.ws.state.chats.filter(c => c.inboxConversation).length, 2);
});

test("SSE replays progress and artifacts in order; an input prompt resumes the same task", async t => {
  let calls = 0;
  const host = await setup(t, async (_id, _options, session) => {
    if (++calls === 1) {
      for (const [type, text] of [["progress", "A"], ["progress", "B"], ["reply", "file"], ["input-required", "which?"]]) {
        await session.tool("inbox_reply", { type, text: "@Gus " + text, idempotencyKey: randomUUID(),
          ...(type === "reply" && { attachments: [{ name: "a.txt", mediaType: "text/plain", base64: "YQ==" }] }) });
      }
      return { data: { content: "[SILENT]" } };
    }
    return { data: { content: "finished" } };
  });
  const res = await host.post("message/stream", send("start"));
  assert.match(res.headers.get("content-type"), /event-stream/);
  const items = (await res.text()).split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)).result);
  const { id, contextId } = items[0];
  assert.deepEqual(items.filter(i => i.status?.message).map(i => i.status.message.parts[0].text).slice(0, 2), ["@Gus A", "@Gus B"]);
  assert.equal(items.find(i => i.artifact).artifact.parts[0].file.bytes, "YQ==");
  assert.equal(items.at(-1).status.state, "input-required");
  assert.equal(items.at(-1).status.message.parts[0].text, "@Gus which?");
  await until(() => !host.ws.active.size);
  await host.restart();
  const answer = send("blue", { taskId: id, contextId });
  assert.equal((await host.rpc("message/send", answer)).result.id, id);
  await until(() => calls === 2 && !host.ws.active.size);
  assert.equal((await host.rpc("message/send", answer)).result.status.state, "completed");
  assert.equal(host.ws.state.chats.filter(c => c.inboxConversation).length, 1);
});

test("cancellation survives restart and revoked credentials cannot read it", async t => {
  const held = Promise.withResolvers();
  const host = await setup(t, async () => { await held.promise; return { data: { content: "late" } }; });
  t.after(held.resolve);
  const a = send("wait");
  const { id, contextId } = (await host.rpc("message/send", a)).result;
  await until(() => host.fake.log.sent.length === 1);
  assert.equal((await host.rpc("tasks/cancel", { id })).result.status.state, "canceled");
  held.resolve();
  await until(() => !host.ws.active.size);
  await host.restart();
  assert.equal((await host.rpc("message/send", a)).result.status.state, "canceled");
  assert.ok((await host.rpc("message/send", send("late", { taskId: id, contextId }))).error);
  assert.ok((await host.rpc("message/send", send("late", { contextId }))).error);
  assert.equal(host.fake.log.sent.length, 1);
  host.ws.inbox.principals.revokePrincipal(host.principalId, owner);
  assert.equal((await host.post("tasks/get", { id })).status, 401);
});

async function peer(t, handle, streaming = true) {
  const server = createServer(async (req, res) => {
    if (req.url === cardPath) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ name: "Gus", version: "1", protocolVersion: "0.3.0", preferredTransport: "JSONRPC", url: endpoint,
        defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], capabilities: { streaming }, skills: [{ id: "test" }] }));
      return;
    }
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const result = await handle(body, res);
    if (result === undefined) return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}/agent`;
  t.after(() => { server.close(); server.closeAllConnections(); });
  return endpoint;
}

function bot(host, text, prior) {
  const ws = host.ws, chatId = prior?.chatId ?? ws.createChat("pip");
  const who = { principalId: host.principalId, botId: "pip", origin: { chatId, turnId: randomUUID(), unattended: false } };
  const receipt = ws.inbox.service.host.send(who, { type: "request", version: 1, text: "@Gus " + text, idempotencyKey: randomUUID(), threadId: prior?.threadId });
  return { ...receipt, chatId, state: () => host.ws.inbox.service.host.wait(host.principalId, "pip", receipt.requestId).state };
}

test("concurrent remote streams persist each task before restart, recover by ID and cancel only the intended peer task", async t => {
  const calls = [], canceled = [], recovered = [];
  let online = false;
  const endpoint = await peer(t, ({ method, id, params }, res) => {
    if (method === "message/stream") {
      const key = params.message.messageId;
      calls.push(key);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = result => res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\r\n\r\n`);
      emit({ kind: "task", id: key, contextId: `ctx-${key}`, status: { state: "working" } });
      for (const text of ["one", "two"]) emit({ kind: "status-update", taskId: key, contextId: `ctx-${key}`, final: false,
        status: { state: "working", message: { ...send(text).message, role: "agent" } } });
      return;
    }
    if (method === "tasks/cancel") canceled.push(params.id);
    else if (online) recovered.push(params.id);
    return { kind: "task", id: params.id, contextId: `ctx-${params.id}`, status: { state: method === "tasks/cancel" ? "canceled" : online ? "completed" : "working" } };
  });
  const host = await setup(t, undefined, endpoint);
  const a = bot(host, "A"), b = bot(host, "B");
  await until(() => a.state() === "in_progress" && b.state() === "in_progress");
  host.ws.inbox.service.host.cancel({ principalId: host.principalId, botId: "pip", chatId: a.chatId },
    { version: 1, type: "cancel", requestId: a.requestId, idempotencyKey: randomUUID() });
  await until(() => canceled.length > 0);
  online = true;
  await host.restart();
  await until(() => b.state() === "completed");
  assert.equal(a.state(), "cancelled");
  assert.deepEqual(new Set(calls), new Set([a.requestMessageId, b.requestMessageId]));
  assert.equal(calls.length, 2);
  assert.ok(canceled.every(id => id === a.requestMessageId));
  assert.deepEqual(recovered, [b.requestMessageId]);
  assert.deepEqual(host.events(b.threadId).filter(e => e.type === "progress").map(e => e.message.text), ["@Pip one", "@Pip two"]);
});

test("remote input resumes its task after restart without redelivering earlier artifacts", async t => {
  const messages = [];
  const file = name => ({ artifactId: name, parts: [{ kind: "file", file: { name, mimeType: "text/plain", bytes: "YQ==" } }] });
  const endpoint = await peer(t, ({ params }) => {
    messages.push(params.message);
    const other = messages.length === 3;
    return { kind: "task", id: other ? "another" : "question", contextId: other ? "another-context" : "context",
      artifacts: messages.length === 2 ? [file("report.txt"), file("answer.txt")] : [file("report.txt")],
      status: { state: messages.length === 1 ? "input-required" : "completed",
      message: { ...send("answer").message, role: "agent" } } };
  }, false);
  const host = await setup(t, undefined, endpoint);
  const first = bot(host, "start");
  await until(() => first.state() === "completed");
  await host.restart();
  const second = bot(host, "blue", first);
  await until(() => second.state() === "completed");
  assert.equal(messages.length, 2);
  assert.equal(messages[1].contextId, "context");
  assert.equal(messages[1].taskId, "question");
  const files = job => host.events(job.threadId).flatMap(e => e.message?.attachments.map(a => [e.requestId, a.name]) ?? []);
  assert.deepEqual(files(first), [[first.requestId, "report.txt"], [second.requestId, "answer.txt"]]);
  const other = bot(host, "separate task");
  await until(() => other.state() === "completed");
  assert.deepEqual(files(other), [[other.requestId, "report.txt"]]);
});

test("revocation closes a subscribed stream without waiting for a result", async t => {
  const hold = Promise.withResolvers();
  const host = await setup(t, async () => { await hold.promise; return { data: { content: "late" } }; });
  t.after(hold.resolve);
  const stream = await host.post("message/stream", send("start"));
  const body = stream.text();
  host.ws.inbox.principals.setPrincipalOverrides(host.principalId, { bots: { view: pip, send: pip } }, owner);
  await assert.rejects(body);
  hold.resolve();
});

const sdk = process.env.A2A_REFERENCE_DIR;
if (sdk) test("reference @a2a-js/sdk client and server exchange real JSON-RPC and SSE with Botkins", async t => {
  const load = createRequire(join(sdk, "package.json"));
  const { JsonRpcTransport, DefaultAgentCardResolver } = load("@a2a-js/sdk/client");
  const { JsonRpcTransportHandler, DefaultRequestHandler, InMemoryTaskStore } = load("@a2a-js/sdk/server");
  const input = [];
  const handler = new JsonRpcTransportHandler(new DefaultRequestHandler({ capabilities: { streaming: true } }, new InMemoryTaskStore(), {
    async execute({ userMessage, contextId, taskId }, bus) {
      input.push(userMessage);
      bus.publish({ kind: "task", id: taskId, contextId, status: { state: "submitted" }, history: [userMessage] });
      for (const text of ["one", "two"]) bus.publish({ kind: "status-update", taskId, contextId, final: false,
        status: { state: "working", message: { ...send(text).message, role: "agent", taskId, contextId } } });
      const artifact = { artifactId: randomUUID(), parts: [{ kind: "text", text: userMessage.parts[0].text }] };
      bus.publish({ kind: "artifact-update", taskId, contextId, artifact, lastChunk: true });
      bus.publish({ kind: "status-update", taskId, contextId, final: true, status: { state: "completed" } });
      bus.finished();
    },
  }));
  const endpoint = await peer(t, async (body, res) => {
    const result = await handler.handle(body);
    if (!result[Symbol.asyncIterator]) return result.result;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for await (const item of result) res.write(`data: ${JSON.stringify(item)}\n\n`);
    res.end();
  });
  const jobs = [];
  const host = await setup(t, async (_id, _options, session) => {
    const task = [...host.ws.active.values()].find(item => !item.run.inbox);
    if (task && session.toolNames().includes("inbox_send")) {
      const receipt = JSON.parse(await session.tool("inbox_send", { text: "@Gus " + task.run.id, idempotencyKey: task.run.id }));
      jobs.push({ ...receipt, parent: task.run.id });
    }
    return { data: { content: "done" } };
  }, endpoint);
  const fetchImpl = (url, init) => host.auth(url, init);
  const card = await new DefaultAgentCardResolver({ fetchImpl }).resolve(host.base);
  const client = new JsonRpcTransport({ endpoint: card.url, fetchImpl });
  const stream = [];
  for await (const event of client.sendMessageStream(send("hello"))) stream.push(event);
  assert.equal(stream.at(-1).status.state, "completed");
  assert.equal((await client.getTask({ id: stream[0].id })).status.message.parts[0].text, "@Gus done");
  for (const name of ["first", "second"]) await host.ws.send(host.ws.createChat("pip"), name);
  await until(() => host.ws.state.runs.filter(r => r.childOf && r.inbox).length === 4 && !host.ws.active.size);
  assert.equal(input.length, 2);
  for (const job of jobs) {
    const events = host.events(job.threadId);
    assert.equal(events.filter(e => e.type === "progress").length, 2);
    assert.equal(events.find(e => e.type === "reply").message.text, "@Pip @Gus " + job.parent);
    const resumes = host.ws.state.runs.filter(r => r.childOf === job.parent);
    assert.deepEqual(new Set(resumes.map(r => r.inbox.eventId)), new Set(events.filter(e => ["reply", "complete"].includes(e.type)).map(e => e.eventId)));
  }
});

test("nonstreaming peer outcomes preserve rejection and failure", async t => {
  const endpoint = await peer(t, ({ params }) => ({ kind: "task", id: randomUUID(), contextId: randomUUID(),
    status: { state: params.message.parts[0].text.endsWith("no") ? "rejected" : "failed" } }), false);
  const host = await setup(t, undefined, endpoint);
  const a = bot(host, "no"), b = bot(host, "failed");
  await until(() => a.state() === "declined" && b.state() === "failed");
});

test("polling backs off, replays a missing reply once and stops after completion", async t => {
  const methods = [];
  const reply = { ...send("partial").message, role: "agent", taskId: "job", contextId: "remote", metadata: { "botkins.type": "reply" } };
  const endpoint = await peer(t, ({ method }) => {
    methods.push(method);
    return { kind: "task", id: "job", contextId: "remote", history: [reply], status: { state: methods.length === 1 ? "working" : "completed" } };
  }, false);
  const host = await setup(t, undefined, endpoint);
  const job = bot(host, "start");
  await until(() => methods.length === 1);
  await delay(100);
  assert.deepEqual(methods, ["message/send"]);
  await until(() => job.state() === "completed");
  assert.deepEqual(methods, ["message/send", "tasks/get"]);
  assert.deepEqual(host.events(job.threadId).filter(e => e.type === "reply").map(e => e.message.text), ["@Pip partial"]);
});

test("the same remote task cannot supply results to another local thread", async t => {
  const endpoint = await peer(t, () => ({ kind: "task", id: "shared", contextId: "same", status: { state: "completed" } }), false);
  const host = await setup(t, undefined, endpoint);
  const first = bot(host, "one");
  await until(() => first.state() === "completed");
  const second = bot(host, "two");
  await until(() => second.state() === "failed");
});

test("a remote terminal event after progress retains its exact outcome", async t => {
  const endpoint = await peer(t, ({ id, params }, res) => {
    const key = params.message.messageId;
    const state = params.message.parts[0].text.split(" ").at(-1);
    const event = result => `data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(event({ kind: "task", id: key, contextId: key, status: { state: "working" } }));
    res.end(event({ kind: "status-update", taskId: key, contextId: key, status: { state }, final: true }));
  });
  const host = await setup(t, undefined, endpoint);
  const a = bot(host, "canceled"), b = bot(host, "rejected");
  await until(() => a.state() === "cancelled" && b.state() === "declined");
  assert.equal(host.events(a.threadId).at(-1).type, "cancel");
  assert.equal(host.events(b.threadId).at(-1).type, "decline");
});

test("an ambiguous send to a peer without a replay guarantee never repeats work", async t => {
  let sends = 0;
  const endpoint = await peer(t, (_body, res) => { sends++; res.destroy(); });
  const host = await setup(t, undefined, endpoint);
  const request = bot(host, "once");
  await until(() => sends === 1);
  await host.restart();
  await until(() => request.state() === "failed");
  assert.equal(sends, 1);
});

test("discovery refuses an incompatible binding or a card that changes the pinned destination", async t => {
  let card;
  const server = createServer((_req, res) => res.end(JSON.stringify(card))).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/agent`;
  const peer = peerTransport({ endpoint, skill: "test" });
  for (const changes of [{ protocolVersion: "1.0" }, { preferredTransport: "GRPC" }, { url: endpoint + "2" }, { skills: [{ id: "other" }] }]) {
    card = { url: endpoint, protocolVersion: "0.3.0", skills: [{ id: "test" }], defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"], capabilities: {}, ...changes };
    await assert.rejects(peer.discover(new AbortController().signal), ProtocolError);
  }
});

test("write-only files never echo their bytes, and withdrawal blocks new uploads", async t => {
  const host = await setup(t, async () => ({ data: { content: "ok" } }));
  const p = host.ws.inbox.principals;
  p.setPrincipalOverrides(host.principalId, { ...grants, resources: { attachments: { mode: "all", actions: ["write"] } } }, owner);
  const file = { kind: "file", file: { name: "a.txt", mimeType: "text/plain", bytes: "YQ==" } };
  const params = { ...send("", { parts: [file] }), configuration: { blocking: true } };
  const { result } = await host.rpc("message/send", params);
  assert.equal(result.status.state, "completed");
  assert.ok(!JSON.stringify(result).includes("YQ=="));
  p.setPrincipalOverrides(host.principalId, { bots: grants.bots }, owner);
  assert.ok((await host.rpc("message/send", send("", { parts: [file] }))).error);
  assert.equal(host.fake.log.sent.length, 1);
});
