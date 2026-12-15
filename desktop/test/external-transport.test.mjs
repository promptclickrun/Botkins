import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import https from "node:https";
import { createServer } from "node:net";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ownerActor } from "../desktop/external-agents/principals.mjs";
import { listenExternal } from "../desktop/external-agents/transport.mjs";
import { externalAgentHandlers } from "../desktop/external-agents-ipc.mjs";
import { headlessHost } from "../desktop/host/headless.mjs";
import { createRuntime } from "../desktop/runtime.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { settle, until } from "./quiet-turns.mjs";
import { Workspace } from "./starter.mjs";

const owner = ownerActor();
const pip = { mode: "selected", ids: ["pip"] };
const grants = { bots: { view: pip, send: pip, receive: pip }, resources: { attachments: { mode: "all", actions: ["read", "write"] } } };
const command = fields => ({ botId: "pip", version: 1, idempotencyKey: randomUUID(), ...fields });
const post = (url, body, token, headers) => fetch(url, { method: "POST", body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...headers } });

async function setup(t, fake = fakeClient(), register) {
  const env = process.env;
  process.env = { ...env, BOTKINS_EXTERNAL_WEBHOOKS: "" };
  t.after(() => { process.env = env; });
  const dir = tempDir(t);
  let ws, server;
  const close = async () => { await server.close(); ws.close(); };
  async function start(port = 0) {
    ws = new Workspace(dir, fake.client, () => {});
    ws.state.settings.toolLoading = "always";
    server = await listenExternal(ws, port, register, []);
    ws.resumeActive();
  }
  await start();
  t.after(close);
  const base = `http://127.0.0.1:${server.port}`;
  const discovery = await (await fetch(base + "/.well-known/botkins-external")).json();
  async function enroll(name, overrides = grants) {
    const { code } = ws.inbox.principals.createInvitation({ overrides }, owner);
    const body = { code, profile: { name } };
    const result = await (await post(base + discovery.enroll, body)).json();
    assert.equal(result.ok, true);
    assert.equal((await post(base + discovery.enroll, body)).status, 403);
    return result;
  }
  async function connect(token) {
    const client = new Client({ name: "independent-client", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.mcp, base), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    const call = async (name, args, error) => {
      const response = await client.callTool({ name: `inbox_${name}`, arguments: args });
      const value = JSON.parse(response.content[0].text);
      assert.equal(!!response.isError, !!error, name + ": " + value.error?.code);
      if (error) assert.equal(value.error.code, error);
      return value;
    };
    return { client, call };
  }
  async function restart() {
    await close();
    await assert.rejects(fetch(base + "/.well-known/botkins-external"));
    await start(server.port);
  }
  return { base, discovery, enroll, connect, get ws() { return ws; }, restart,
    get settings() { return externalAgentHandlers({ workspace: ws, getExternal: () => server }); } };
}

function notifyClient(host, { token, principalId }) {
  const call = (name, fields) => post(host.base + "/v1/inbox/" + name, { botId: "pip", ...fields }, token);
  const send = (key = randomUUID(), threadId, chatId = "chat") => host.ws.inbox.service.host.send({
    principalId, botId: "pip", origin: { chatId, turnId: key, unattended: true },
  }, { version: 1, type: "request", text: "@Gus review", idempotencyKey: key, threadId });
  async function stream(fields) {
    const res = await call("subscribe", { modes: ["stream", "poll"], ...fields });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/event-stream/);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    return {
      close: () => reader.cancel(),
      async next() {
        while (!buffer.includes("\n\n")) {
          const { value, done } = await reader.read();
          if (done) return null;
          buffer += value;
        }
        const end = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const data = JSON.parse(frame.find(line => line.startsWith("data: ")).slice(6));
        assert.ok(frame.includes(`id: ${data.cursor}`));
        return data;
      },
    };
  }
  return { call, send, stream };
}

test("live events and polling share committed IDs and cursors across disconnect and restart", { timeout: 10000 }, async t => {
  const fake = fakeClient();
  const host = await setup(t, fake, () => ({ other: "/extra" }));
  const { call, send, stream } = notifyClient(host, await host.enroll("Gus"));
  const live = await stream();
  const { notifications, other } = host.discovery.extensions;
  assert.equal(other, "/extra");
  assert.equal(notifications.subscribe, "/v1/inbox/subscribe");
  assert.equal(notifications.poll, "/v1/inbox/read");
  assert.deepEqual(notifications.modes, ["stream", "poll"]);
  const a = send("first");
  assert.deepEqual(send("first"), a);
  const b = send("second");
  const first = await live.next();
  assert.equal(first.events[0].eventId, a.eventId);
  const second = await live.next();
  assert.equal(second.events[0].eventId, b.eventId);
  assert.notEqual(a.threadId, b.threadId);
  assert.deepEqual(await (await call("read", { cursor: first.cursor })).json(), second);
  await live.close();
  const c = send("third", a.threadId);
  await host.restart();
  const poll = await (await call("subscribe", { modes: ["unknown", "webhook", "poll"], cursor: second.cursor })).json();
  assert.equal(poll.mode, "poll");
  assert.deepEqual(poll.events.map(e => e.eventId), [c.eventId]);
  const d = send("fourth", b.threadId);
  const again = await stream({ cursor: poll.cursor });
  const last = await again.next();
  assert.deepEqual(last.events.map(e => e.eventId), [d.eventId]);
  assert.deepEqual((await (await call("read", { cursor: last.cursor })).json()).events, []);
  const pickup = command({ type: "claim", requestId: d.requestId, idempotencyKey: d.eventId });
  const lease = await (await call("mutate", pickup)).json();
  assert.ok(lease.leaseId);
  const duplicate = await (await call("read", { cursor: poll.cursor })).json();
  assert.deepEqual(duplicate.events.map(e => e.eventId), [d.eventId, lease.eventId]);
  assert.deepEqual(await (await call("mutate", pickup)).json(), lease);
  assert.deepEqual((await again.next()).events, [duplicate.events[1]]);
  await again.close();
  await settle();
  assert.equal(fake.log.sent.length, 0);
  assert.equal(host.ws.active.size, 0);
});

test("thread subscriptions reject other scopes and close on cancellation followed by chat removal", { timeout: 10000 }, async t => {
  const fake = fakeClient();
  const host = await setup(t, fake);
  const gus = await host.enroll("Gus");
  const { call, send, stream } = notifyClient(host, gus);
  const other = notifyClient(host, await host.enroll("Other"));
  const chatId = host.ws.createChat("pip");
  const a = send("a", undefined, chatId);
  const b = send("b");
  const sub = { modes: ["stream"], threadId: a.threadId };
  assert.equal((await other.call("subscribe", sub)).status, 404);
  assert.equal((await call("subscribe", { ...sub, botId: "scout" })).status, 403);
  assert.equal((await call("subscribe", { ...sub, modes: ["unknown"] })).status, 400);
  const live = await stream(sub);
  const { cursor } = await live.next();
  assert.equal((await call("subscribe", { ...sub, threadId: b.threadId, cursor })).status, 409);
  send("more", b.threadId);
  const cancel = host.ws.inbox.service.host.cancel({ principalId: gus.principalId, botId: "pip", chatId },
    { type: "cancel", version: 1, idempotencyKey: "cancel", requestId: a.requestId });
  assert.deepEqual((await live.next()).events.map(e => e.eventId), [cancel.eventId]);
  await host.ws.agents.deleteChat(chatId);
  assert.equal(await live.next(), null);
  await host.restart();
  assert.equal((await call("subscribe", sub)).status, 404);
  assert.deepEqual((await (await call("available")).json()).requests.map(row => row.threadId), [b.threadId, b.threadId]);
  assert.equal(fake.log.sent.length, 0);
});

test("a committed revocation closes idle streams even when the grant is restored immediately", { timeout: 10000 }, async t => {
  const host = await setup(t);
  const agent = await host.enroll("Gus");
  const { call, stream, send } = notifyClient(host, agent);
  const p = host.ws.inbox.principals;
  const live = await stream();
  p.setPrincipalOverrides(agent.principalId, { bots: { view: pip, send: pip } }, owner);
  p.setPrincipalOverrides(agent.principalId, grants, owner);
  send();
  assert.equal(await live.next(), null);
  const again = await stream();
  const { cursor } = await again.next();
  p.revokeCredential(agent.credentialId, owner);
  assert.equal(await again.next(), null);
  assert.equal((await call("subscribe", { modes: ["stream"], cursor })).status, 401);
});

async function webhookFixture(t, statuses) {
  const fake = fakeClient();
  const host = await setup(t, fake);
  const agent = await host.enroll("Gus");
  const target = "https://hooks.example.org/notify";
  process.env.BOTKINS_EXTERNAL_WEBHOOKS = JSON.stringify({ [agent.principalId]: target });
  const posts = [];
  t.mock.method(https, "request", (url, options, callback) => {
    const req = new EventEmitter();
    req.end = body => {
      posts.push({ url: url.href, options, body: JSON.parse(body) });
      const statusCode = statuses.shift() ?? 204;
      if (statusCode) callback({ statusCode, destroy() {} });
      else options.signal.addEventListener("abort", () => req.emit("error", options.signal.reason), { once: true });
    };
    return req;
  });
  await host.restart();
  const { notifications } = (await (await fetch(host.base + "/.well-known/botkins-external")).json()).extensions;
  assert.ok(notifications.modes.includes("webhook"));
  assert.ok(!JSON.stringify(notifications).includes(target));
  const client = notifyClient(host, agent);
  const register = async fields => {
    const response = await client.call("subscribe", { modes: ["webhook", "poll"], ...fields });
    const receipt = await response.json();
    assert.equal(receipt.mode, "webhook");
    return receipt.subscriptionId;
  };
  const remove = (subscriptionId, token = agent.token) => post(host.base + notifications.unsubscribe, { subscriptionId }, token);
  return { ...client, host, agent, fake, posts, register, remove, target };
}

test("external choices alone reach the owner's decision queue and survive a restart without a model wake", async t => {
  const host = await setup(t);
  const agent = await host.enroll("Juniper");
  const ask = command({ type: "request", text: "@Pip Which cover?", choices: ["Blue", "Green"] });
  const submit = async body => (await post(host.base + "/v1/inbox/mutate", body, agent.token)).json();
  const request = await submit(ask);
  assert.ok(request.requestId, request.error?.code);
  const waiting = () => host.ws.interactions.snapshot();
  await until(() => waiting().length === 1);
  const [view] = waiting();
  assert.match(view.title, /Juniper.*Which cover/);
  assert.deepEqual(view.choices, ask.choices);
  assert.equal(view.freeform, false);
  assert.equal(host.ws.state.runs.length, 0);
  await host.restart();
  await until(() => waiting().length === 1);
  assert.equal(waiting()[0].id, view.id);
  const answer = { action: "answer", value: "Blue" };
  assert.throws(() => host.ws.interactions.respond(view.id, answer, true, "member"), /owner/);
  assert.throws(() => host.ws.interactions.respond(view.id, { ...answer, value: "red" }), /Choose/);
  host.ws.interactions.respond(view.id, answer);
  assert.throws(() => host.ws.interactions.respond(view.id, answer), /closed/);
  await submit(ask);
  const read = await (await post(host.base + "/v1/inbox/read", { botId: "pip" }, agent.token)).json();
  const results = read.events.filter(e => e.type === "complete");
  assert.equal(results.length, 1);
  assert.equal(results[0].requestId, request.requestId);
  assert.equal(results[0].message.text, "@Juniper Blue");
  assert.deepEqual(waiting(), []);
  assert.equal(host.ws.state.runs.length, 0);
  await submit({ ...ask, idempotencyKey: randomUUID() });
  await until(() => waiting().length === 1);
  const [second] = waiting();
  host.ws.inbox.principals.revokePrincipal(agent.principalId, owner);
  assert.throws(() => host.ws.interactions.respond(second.id, answer));
  await until(() => !waiting().length);
});

test("Settings only counts open authenticated Inbox streams, independently of preferences and webhook registration", async t => {
  const { host, agent, register, stream } = await webhookFixture(t, []);
  const status = () => host.settings.externalAgentDetail(agent.principalId).principal.delivery;
  host.settings.externalAgentSetSetup(agent.principalId, { client: "json", pickup: "live" });
  assert.equal(status().observed, "unverified");
  await register({});
  assert.equal(status().webhooks, 1);
  assert.equal(status().observed, "unverified");
  const a = await stream(), b = await stream();
  assert.equal(status().observed, "live");
  const other = await host.enroll("Other");
  assert.equal(host.settings.externalAgentDetail(other.principalId).principal.delivery.observed, "unverified");
  await a.close();
  await until(() => status().streams === 1);
  assert.equal(status().observed, "live");
  await b.close();
  await until(() => status().observed === "disconnected");
  assert.equal(status().webhooks, 1);
  await host.restart();
  assert.equal(status().observed, "unverified");
  assert.equal(status().pickup, "live");
});

test("webhook replay checkpoints only accepted wakes and keeps retries on one event across restart", async t => {
  const { host, send, call, posts, register, target, fake } = await webhookFixture(t, [503, 204]);
  send("seen");
  const { cursor } = await (await call("read")).json();
  const a = send("unseen");
  const subscriptionId = await register({ cursor });
  assert.ok(subscriptionId);
  assert.equal(await register({ cursor }), subscriptionId);
  await until(() => posts.length > 0);
  const b = send("next", a.threadId);
  assert.equal(posts.length, 1);
  await host.restart();
  await until(() => posts.length === 3, "retry and next wake");
  assert.deepEqual(posts.map(p => p.body.eventId), [a.eventId, a.eventId, b.eventId]);
  assert.deepEqual(posts[0].body, { version: 1, subscriptionId, eventId: a.eventId });
  assert.ok(posts.every(p => p.url === target && !p.options.headers.authorization && p.options.method === "POST"));
  await host.restart();
  const c = send("last");
  await until(() => posts.length === 4);
  assert.equal(posts[3].body.eventId, c.eventId);
  const replay = await (await call("read", { cursor })).json();
  assert.deepEqual(replay.events.map(e => e.eventId), [a.eventId, b.eventId, c.eventId]);
  assert.equal(fake.log.sent.length, 0);
});

test("a webhook times out and backs off without holding a worker or consuming the poll queue", async t => {
  const { send, call, posts, register, fake, host } = await webhookFixture(t, [0, 503, 302, 429]);
  const subscriptionId = await register();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const job = send();
  await settle();
  assert.equal(posts.length, 1);
  const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  await tick(4999);
  assert.equal(posts[0].options.signal.aborted, false);
  await tick(1);
  assert.equal(posts[0].options.signal.aborted, true);
  const warn = t.mock.method(console, "warn", () => {});
  for (const [i, delay] of [1000, 5000, 30000].entries()) {
    await tick(delay - 1);
    assert.equal(posts.length, i + 1);
    await tick(1);
    assert.equal(posts.length, i + 2);
  }
  await tick(10 * 60_000);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(posts.length, 4);
  assert.ok(posts.every(p => p.body.subscriptionId === subscriptionId && p.body.eventId === job.eventId));
  assert.equal(fake.log.sent.length, 0);
  assert.equal(host.ws.active.size, 0);
  t.mock.timers.reset();
  const { events, cursor } = await (await call("read")).json();
  assert.deepEqual(events.map(e => e.eventId), [job.eventId]);
  assert.deepEqual((await (await call("read", { cursor })).json()).events, []);
  assert.equal((await (await call("available")).json()).requests[0].requestId, job.requestId);
});

test("only the configured principal can use or stop its webhook, and revocation aborts pending delivery", async t => {
  const { host, agent, register, remove, send, call, posts } = await webhookFixture(t, [0, 0, 0]);
  const other = await host.enroll("Other");
  const alternate = notifyClient(host, other);
  const modes = ["webhook", "poll"];
  assert.equal((await (await alternate.call("subscribe", { modes })).json()).mode, "poll");
  assert.equal((await call("subscribe", { modes, url: "https://other.example.org" })).status, 400);
  const id = await register();
  assert.equal((await remove(id, other.token)).status, 404);
  send();
  await until(() => posts.length === 1);
  assert.equal((await remove(id)).status, 200);
  assert.equal(posts[0].options.signal.aborted, true);
  const next = await register();
  await until(() => posts.length === 2);
  const p = host.ws.inbox.principals;
  p.setPrincipalOverrides(agent.principalId, { ...grants, deny: { bots: { pip: ["view"] } } }, owner);
  p.setPrincipalOverrides(agent.principalId, grants, owner);
  assert.equal(posts[1].options.signal.aborted, true);
  assert.equal((await remove(next)).status, 404);
  await host.restart();
  send();
  await settle();
  assert.equal(posts.length, 2);
  await register();
  await until(() => posts.length === 3);
  host.ws.inbox.principals.revokePrincipal(agent.principalId, owner);
  assert.equal(posts[2].options.signal.aborted, true);
  assert.equal((await call("read")).status, 401);
});

test("deleting a chat during a bot-wide webhook stops that POST without replaying accepted events", async t => {
  const { host, send, posts, register } = await webhookFixture(t, [204, 0, 204]);
  await register();
  const kept = send("kept");
  await until(() => posts.length === 1);
  const chatId = host.ws.createChat("pip");
  const removed = send("removed", undefined, chatId);
  await until(() => posts.length === 2);
  await host.ws.agents.deleteChat(chatId);
  assert.equal(posts[1].options.signal.aborted, true);
  const next = send("next");
  await until(() => posts.length >= 3);
  assert.deepEqual(posts.map(p => p.body.eventId), [kept.eventId, removed.eventId, next.eventId]);
});

test("cancelling a failed webhook request supersedes its retry and a revoked credential cannot resume it", async t => {
  const { host, agent, send, call, posts, register, remove, fake } = await webhookFixture(t, [503, 503]);
  const a = send("a");
  send("b");
  const id = await register({ threadId: a.threadId });
  await until(() => posts.length === 1);
  const cancel = host.ws.inbox.service.host.cancel({ principalId: agent.principalId, botId: "pip", chatId: "chat" },
    { type: "cancel", version: 1, requestId: a.requestId, idempotencyKey: "stop" });
  await settle();
  assert.deepEqual(posts.map(p => p.body.eventId), [a.eventId, cancel.eventId]);
  const claim = command({ type: "claim", requestId: a.requestId });
  assert.equal((await call("mutate", claim)).status, 409);
  const p = host.ws.inbox.principals;
  const other = p.issueCredential(agent.principalId, owner);
  p.revokeCredential(agent.credentialId, owner);
  await host.restart();
  assert.equal((await remove(id, other.token)).status, 404);
  assert.equal(fake.log.sent.length, 0);
});

test("A2A peer cancellation aborts the pending webhook and matches the live and polled event", { timeout: 10000 }, async t => {
  const { host, agent, send, call, stream, posts, register } = await webhookFixture(t, [0, 204]);
  const { requestId, threadId } = send();
  await register({ threadId });
  await until(() => posts.length === 1);
  const { leaseId } = await (await call("mutate", command({ type: "claim", requestId }))).json();
  const { cursor } = await (await call("read", { threadId })).json();
  const live = await stream({ threadId, cursor });
  const { principals, service } = host.ws.inbox;
  service.external.endRemote(principals.authenticate(agent.token).caller, "pip", requestId, leaseId, "canceled");
  assert.equal(posts[0].options.signal.aborted, true);
  const page = await live.next();
  assert.deepEqual(page.events.map(e => e.type), ["cancel"]);
  assert.deepEqual(await (await call("read", { threadId, cursor })).json(), page);
  await until(() => posts.length === 2);
  assert.equal(posts[1].body.eventId, page.events[0].eventId);
  await live.close();
});

test("an unacknowledged webhook cannot restart its entire retry budget by disconnecting", async t => {
  const { host, send, posts, register } = await webhookFixture(t, [0, 0]);
  await register();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  send();
  await settle();
  assert.equal(posts.length, 1);
  await host.restart();
  await settle();
  assert.equal(posts.length, 1, "the host retained backoff for the interrupted attempt");
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.eventId, posts[1].body.eventId);
});

test("MCP reconnect resumes two offline threads once at their own turns", async t => {
  const jobs = [];
  const host = await setup(t, fakeClient(async (_id, _options, session) => {
    const [task] = host.ws.active.values();
    if (!task.run.inbox) {
      const receipt = await session.tool("inbox_send", { text: "@Gus review", idempotencyKey: task.run.id });
      jobs.push({ ...JSON.parse(receipt), parent: task.run.id });
    }
    return { data: { content: "Done" } };
  }));
  const { token } = await host.enroll("Gus");
  const first = await host.connect(token);
  await first.client.close();
  const chat = host.ws.createChat("pip");
  await host.ws.send(chat, "First");
  await host.ws.send(chat, "Second");
  await host.restart();
  const { call } = await host.connect(token);
  assert.equal((await call("available", { botId: "pip" })).requests.length, 2);
  const page = await call("read", { botId: "pip", limit: 1 });
  assert.ok(page.hasMore);
  assert.equal((await call("read", { botId: "pip", cursor: page.cursor })).events[0].threadId, jobs[1].threadId);
  await Promise.all(jobs.map(async ({ requestId }) => {
    const { leaseId } = await call("claim", command({ requestId }));
    const busy = await call("claim", command({ requestId }), "CLAIMED");
    assert.ok(busy.error.retryable);
    await call("acknowledge", command({ requestId, leaseId }));
    await call("progress", command({ requestId, leaseId, text: "@Pip checking" }));
    const args = command({ requestId, leaseId, text: "@Pip done" });
    assert.deepEqual(await call("complete", args), await call("complete", args));
  }));
  await until(() => host.ws.state.runs.filter(r => r.inbox && r.status === "Completed").length === 2);
  for (const job of jobs) {
    const runs = host.ws.state.runs.filter(r => r.inbox?.threadId === job.threadId);
    assert.deepEqual(runs.map(r => [r.chatId, r.childOf]), [[chat, job.parent]]);
  }
});

test("MCP and JSON share receipts, attachment scope and current consent", async t => {
  const host = await setup(t, fakeClient(async () => ({ data: { content: "@Gus received" } })));
  const { token, principalId } = await host.enroll("Gus");
  const { client, call } = await host.connect(token);
  const { tools } = await client.listTools();
  assert.ok(tools.every(tool => tool.inputSchema.type === "object" && !tool.inputSchema.properties.principalId));
  assert.deepEqual((await call("bots", {})).bots, [{ id: "pip", name: "Pip" }]);
  const base64 = Buffer.from("Hello").toString("base64");
  const file = await call("upload", { botId: "pip", base64 });
  const args = command({ text: "@Pip read", attachments: [{ ...file, name: "note.txt", mediaType: "text/plain" }] });
  const job = await call("request", args);
  const replay = await post(host.base + "/v1/inbox/mutate", { ...args, type: "request" }, token);
  assert.deepEqual(await replay.json(), job);
  const ref = { botId: "pip", eventId: job.eventId, attachmentId: job.attachmentIds[0] };
  assert.equal((await call("attachment", ref)).base64, base64);
  const other = await host.connect((await host.enroll("Other")).token);
  await other.call("attachment", ref, "NOT_FOUND");
  await other.call("get", { botId: "pip", requestId: job.requestId }, "NOT_FOUND");
  await call("read", { botId: "pip", principalId }, "INVALID_INPUT");
  await until(() => !host.ws.inbox.service.host.pending().length);
  const events = (await call("read", { botId: "pip", threadId: job.threadId })).events;
  assert.equal(events.at(-1).message.text, "@Gus received");
  const p = host.ws.inbox.principals;
  p.setPrincipalOverrides(principalId, { ...grants, deny: { bots: { pip: ["receive"] } } }, owner);
  await call("read", { botId: "pip" }, "FORBIDDEN");
  p.revokePrincipal(principalId, owner);
  await assert.rejects(client.listTools());
  assert.equal((await post(host.base + "/v1/inbox/bots", {}, token)).status, 401);
});

test("cancelled work stays closed after reconnect and chat removal", async t => {
  const held = Promise.withResolvers();
  const fake = fakeClient(async () => { await held.promise; return { data: { content: "late" } }; });
  const host = await setup(t, fake);
  t.after(() => held.resolve());
  const { token } = await host.enroll("Gus");
  const { call } = await host.connect(token);
  const args = command({ text: "@Pip start" });
  const job = await call("request", args);
  await until(() => fake.log.sent.length === 1);
  const [active] = host.ws.active.values();
  const cancel = command({ requestId: job.requestId });
  const receipt = await call("cancel", cancel);
  await until(() => active.stopped);
  held.resolve();
  await until(() => !host.ws.active.size);
  await host.restart();
  const again = await host.connect(token);
  assert.deepEqual(await again.call("cancel", cancel), receipt);
  assert.deepEqual(await again.call("request", args), job);
  assert.equal((await again.call("get", { botId: "pip", requestId: job.requestId })).state, "cancelled");
  await host.ws.agents.deleteChat(active.run.chatId);
  await again.call("request", command({ threadId: job.threadId, text: "@Pip later" }), "NOT_FOUND");
  assert.equal(fake.log.sent.length, 1);
});

test("registered routes inherit auth, filter wakes and redact transient failures", async t => {
  let wakes = 0;
  const host = await setup(t, fakeClient(), register => {
    register("POST", "/listen", ({ api, signal }) => {
      const unsubscribe = api.subscribe("pip", () => wakes++);
      signal.addEventListener("abort", unsubscribe, { once: true });
      return api.bots();
    });
    register("GET", "/busy", () => { throw Object.assign(new Error("private path"), { errcode: 5 }); });
    return { listen: "/listen" };
  });
  const { token, principalId } = await host.enroll("Gus");
  assert.equal((await post(host.base + "/listen", {})).status, 401);
  assert.equal((await post(host.base + "/listen", {}, token, { origin: "https://example.org" })).status, 403);
  assert.equal((await post(host.base + "/listen", {}, token)).status, 200);
  const busy = await fetch(host.base + "/busy", { headers: { authorization: `Bearer ${token}` } });
  assert.equal(busy.status, 503);
  assert.deepEqual(await busy.json(), { error: { code: "UNAVAILABLE", retryable: true } });
  const other = await host.enroll("Other");
  const send = bearer => post(host.base + "/v1/inbox/mutate", command({ type: "request", text: "@Pip start" }), bearer);
  assert.equal((await send(other.token)).status, 200);
  assert.equal(wakes, 0);
  assert.equal((await send(token)).status, 200);
  assert.ok(wakes > 0);
  host.ws.inbox.principals.setPrincipalOverrides(principalId, { bots: { send: pip } }, owner);
  const prior = wakes;
  assert.equal((await send(token)).status, 200);
  assert.equal(wakes, prior);
  await until(() => !host.ws.inbox.service.host.pending().length);
});

test("fresh headless runtime serves the opt-in port independently of owner Link", async t => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const env = process.env;
  process.env = { ...env, BOTKINS_EXTERNAL_PORT: String(port), BOTKINS_PROVIDERS: "grok" };
  t.after(() => { process.env = env; });
  const runtime = await createRuntime({ host: headlessHost({ version: "1" }), dataDir: tempDir(t), link: { port: 0, announce: false } });
  const base = `http://127.0.0.1:${port}`;
  const client = new Client({ name: "clean-host", version: "1" });
  try {
    const discovery = await (await fetch(base + "/.well-known/botkins-external")).json();
    const { code } = runtime.workspace.inbox.principals.createInvitation({}, owner);
    const { token } = await (await post(base + discovery.enroll, { code, profile: { name: "Guest" } })).json();
    await client.connect(new StreamableHTTPClientTransport(new URL(discovery.mcp, base), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    const result = await client.callTool({ name: "inbox_bots", arguments: {} });
    assert.deepEqual(JSON.parse(result.content[0].text), { bots: [] });
    assert.equal((await post(base + "/v1/owner", {}, token)).status, 404);
    await assert.rejects(client.callTool({ name: "owner", arguments: {} }));
  } finally { await client.close(); await runtime.stop(); }
  await assert.rejects(fetch(base + "/.well-known/botkins-external"));
});
