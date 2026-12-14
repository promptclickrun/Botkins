import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ownerActor } from "../desktop/external-agents/principals.mjs";
import { listenExternal } from "../desktop/external-agents/transport.mjs";
import { headlessHost } from "../desktop/host/headless.mjs";
import { createRuntime } from "../desktop/runtime.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { until } from "./quiet-turns.mjs";
import { Workspace } from "./starter.mjs";

const owner = ownerActor();
const pip = { mode: "selected", ids: ["pip"] };
const grants = { bots: { view: pip, send: pip, receive: pip }, resources: { attachments: { mode: "all", actions: ["read", "write"] } } };
const command = fields => ({ botId: "pip", version: 1, idempotencyKey: randomUUID(), ...fields });
const post = (url, body, token, headers) => fetch(url, { method: "POST", body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...headers } });

async function setup(t, fake = fakeClient(), register) {
  const dir = tempDir(t);
  let ws, server;
  const close = async () => { await server.close(); ws.close(); };
  async function start(port = 0) {
    ws = new Workspace(dir, fake.client, () => {});
    ws.state.settings.toolLoading = "always";
    server = await listenExternal(ws, port, register);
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
  return { base, enroll, connect, get ws() { return ws; }, restart };
}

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
