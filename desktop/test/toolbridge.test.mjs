// The tool bridge (desktop/providers/toolbridge.mjs) and /reload-tools: Botkins' tools must stay listed for a
// backend that keeps its MCP connection (Pi, OMP). A chat warmed ahead of its message closed the bridge before Pi
// connected, Pi cached an empty list for the life of its process, and the bot lost every mcp__botkins__ tool.
import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";

const tool = (name, description = "A tool.") => ({ name, description, parameters: { type: "object", properties: {} }, handler: async () => name + " ran" });

async function rpc(server, method, params) {
  const response = await fetch(server.url, { method: "POST", headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params && { params }) }) });
  return (await response.json()).result;
}
test("a waiting call sends body bytes before the handler finishes", async (t) => {
  const bridge = new ToolBridge({ heartbeatMs: 10 });
  t.after(() => bridge.stop());
  let finished = false;
  const endpoint = await bridge.open([{ ...tool("wait"), handler: async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    finished = true;
    return "answer";
  } }]);
  const response = await fetch(endpoint.url, { method: "POST", headers: endpoint.headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait" } }) });
  const reader = response.clone().body.getReader();
  await reader.read();
  assert.equal(finished, false);
  assert.equal((await response.json()).result.content[0].text, "answer");
  await reader.cancel();
});

test("Pi receives the answer across multiple HTTP idle windows", async (t) => {
  const { McpClient, StreamableHttpTransport } = await import("@earendil-works/pi-mcp");
  const { Agent, fetch } = await import("undici");
  const dispatcher = new Agent({ headersTimeout: 400, bodyTimeout: 400 });
  const bridge = new ToolBridge({ heartbeatMs: 50 });
  const endpoint = await bridge.open([{ ...tool("wait"), handler: async () => {
    await new Promise((resolve) => setTimeout(resolve, 2400));
    return "finished";
  } }]);
  const client = new McpClient({ name: "pi", version: "1" });
  t.after(async () => { await client.close(); await bridge.stop(); await dispatcher.destroy(); });
  await client.connect(new StreamableHttpTransport({ ...endpoint, fetch: (url, init) => fetch(url, { ...init, dispatcher }) }));
  assert.equal((await client.callTool("wait", {})).content[0].text, "finished");
});

/** A tool that answers after `ms`, and an undici Agent whose idle limits are `idleMs`. */
async function slowBridge(t, { ms, idleMs, heartbeatMs }) {
  const { Agent, fetch } = await import("undici");
  const dispatcher = new Agent({ headersTimeout: idleMs, bodyTimeout: idleMs });
  const bridge = new ToolBridge({ heartbeatMs });
  const endpoint = await bridge.open([{ ...tool("wait"), handler: () => new Promise((resolve) => setTimeout(() => resolve("finished"), ms)) }]);
  t.after(async () => { await bridge.stop(); await dispatcher.destroy(); });
  return { endpoint, fetch: (url, init) => fetch(url, { ...init, dispatcher }) };
}

test("without keep-alives, a quiet call fails at the client's idle limit (the 300 s cliff, shrunk)", async (t) => {
  const { endpoint, fetch } = await slowBridge(t, { ms: 2400, idleMs: 400, heartbeatMs: 60_000 });
  const call = fetch(endpoint.url, { method: "POST", headers: { ...endpoint.headers, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait" } }) })
    .then((response) => response.text());
  await assert.rejects(call, (error) => /UND_ERR_(HEADERS|BODY)_TIMEOUT/.test(error.cause?.code ?? error.code ?? ""));
});

test("a client that accepts only JSON gets one JSON body, kept alive with whitespace", async (t) => {
  const { endpoint, fetch } = await slowBridge(t, { ms: 600, idleMs: 200, heartbeatMs: 50 });
  const response = await fetch(endpoint.url, { method: "POST", headers: { ...endpoint.headers, accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait" } }) });
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal((await response.json()).result.content[0].text, "finished");
});

test("the official MCP SDK client (Claude Code, Codex, OpenCode) reads the event stream across idle windows", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { endpoint, fetch } = await slowBridge(t, { ms: 900, idleMs: 200, heartbeatMs: 50 });
  const client = new Client({ name: "sdk", version: "1" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: endpoint.headers }, fetch }));
  let progress = 0;
  const result = await client.callTool({ name: "wait", arguments: {} }, undefined, { timeout: 400, resetTimeoutOnProgress: true, onprogress: () => progress++ });
  assert.equal(result.content[0].text, "finished");
  assert.ok(progress >= 2, "progress notifications reset the SDK's own request timeout");
});

test("a result counts as received only when its response reached the client, not when the call was aborted", async (t) => {
  const { onToolResponse } = await import("../desktop/tool-delivery.mjs");
  const bridge = new ToolBridge({ heartbeatMs: 20 });
  t.after(() => bridge.stop());
  const received = [];
  let release;
  const endpoint = await bridge.open([{ ...tool("child"), handler: async ({ tag }) => {
    if (tag === "aborted") await new Promise((resolve) => { release = resolve; });
    onToolResponse(() => received.push(tag));
    return tag;
  } }]);
  const call = (tag, signal) => fetch(endpoint.url, { method: "POST", signal, headers: { ...endpoint.headers, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "child", arguments: { tag } } }) }).then((r) => r.text());
  // Pi aborts an in-flight call when the person's message steers the turn ("MCP request aborted").
  const controller = new AbortController();
  const aborted = call("aborted", controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 60));
  controller.abort();
  await assert.rejects(aborted);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await call("delivered");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(received, ["delivered"], "the aborted call's result stays for the chat to deliver later");
});

const names = async (server) => (await rpc(server, "tools/list")).tools.map((entry) => entry.name).sort();

test("a kept address keeps listing its tools after close, so a backend that connects late still sees them", async (t) => {
  const bridge = new ToolBridge();
  t.after(() => bridge.stop());
  const warm = await bridge.open([tool("side_pane_show"), tool("claude_artifact")], { key: "pi:chat-1" });
  // What Workspace.prewarm does: the session closes before Pi has connected.
  warm.close();
  assert.deepEqual(await names(warm), ["claude_artifact", "side_pane_show"], "Pi connecting after the warm-up still gets every tool");
  assert.ok((await rpc(warm, "initialize", { protocolVersion: "2025-06-18" })).capabilities.tools.listChanged);
  // Between turns a call says so, and nothing runs.
  const idle = await rpc(warm, "tools/call", { name: "claude_artifact", arguments: {} });
  assert.equal(idle.isError, true);
  assert.match(idle.content[0].text, /No turn is running/);
  // The next turn's tools run again, on the same address.
  const turn = await bridge.open([tool("side_pane_show"), tool("claude_artifact")], { key: "pi:chat-1" });
  assert.equal(turn.url, warm.url);
  assert.equal((await rpc(turn, "tools/call", { name: "claude_artifact", arguments: {} })).content[0].text, "claude_artifact ran");
  // A session without a key goes away when it closes.
  const once = await bridge.open([tool("x")]);
  once.close();
  const gone = await fetch(once.url, { method: "POST", headers: { ...once.headers, "content-type": "application/json" }, body: "{}" });
  assert.equal(gone.status, 401);
});

test("a change to the tools is pushed as notifications/tools/list_changed on the address's event stream", async (t) => {
  const bridge = new ToolBridge();
  t.after(() => bridge.stop());
  const server = await bridge.open([tool("a")], { key: "pi:chat-2" });
  const url = new URL(server.url);
  const events = [];
  const stream = await new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "GET", headers: { ...server.headers, accept: "text/event-stream" } }, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.on("data", (chunk) => events.push(chunk));
      resolve(req);
    });
    req.on("error", reject);
    req.end();
  });
  t.after(() => stream.destroy());
  server.set([tool("a")]);
  await new Promise((done) => setTimeout(done, 50));
  assert.ok(!events.join("").includes("list_changed"), "the same list says nothing");
  server.set([tool("a"), tool("claude_artifact")]);
  for (let i = 0; i < 50 && !events.join("").includes("list_changed"); i++) await new Promise((done) => setTimeout(done, 10));
  assert.match(events.join(""), /notifications\/tools\/list_changed/);
  // A browser-style GET with no event-stream accept is still refused.
  const plain = await fetch(server.url, { headers: server.headers });
  assert.equal(plain.status, 405);
});
