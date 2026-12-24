// The HTTP API of the external listener, run against the real JavaScript server. Rust replays the same steps against its own.
// A step names what it needs from earlier answers ($NAME) and what to keep (save: { NAME: "body.path" }).
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = 1_800_000_000_000;
const pip = { mode: "selected", ids: ["pip"] };
const grants = { bots: { view: pip, send: pip, receive: pip }, resources: { attachments: { mode: "all", actions: ["read", "write"] } } };
const json = { "content-type": "application/json" };
const bearer = (name) => ({ ...json, authorization: `Bearer $TOKEN_${name}` });
const call = (name, path, body, extra = {}) => ({ op: "http", method: "POST", path, headers: bearer(name), body, ...extra });
const rpc = (name, method, params, extra = {}) => call(name, "/a2a", { jsonrpc: "2.0", id: 1, method, params }, extra);
const ask = (key, text) => ({ botId: "pip", version: 1, type: "request", idempotencyKey: key, text });
const enroll = (name) => [
  { op: "invite", name, overrides: name === "A" || name === "C" ? grants : undefined },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: `$CODE_${name}`, profile: { name: `Agent ${name}` } }, save: { [`TOKEN_${name}`]: "body.token", [`PRINCIPAL_${name}`]: "body.principalId" } },
];

export const STEPS = [
  { op: "http", method: "GET", path: "/.well-known/botkins-external" },
  { op: "http", method: "GET", path: "/.well-known/botkins-external", headers: { origin: "https://example.com" } },
  { op: "http", method: "POST", path: "/.well-known/botkins-external", headers: json, body: {} },
  { op: "http", method: "GET", path: "/nowhere" },
  { op: "http", method: "GET", path: "/mcp" },
  { op: "http", method: "DELETE", path: "/mcp" },
  { op: "http", method: "POST", path: "/v1/inbox/read?limit=1", headers: json, body: {} },
  { op: "http", method: "GET", path: "/v1/purchases/plans" },
  { op: "http", method: "POST", path: "/v1/purchases/plans", headers: json, body: {} },
  { op: "http", method: "POST", path: "/v1/inbox/unsubscribe", headers: json, body: {} },
  { op: "http", method: "POST", path: "/v1/enroll", headers: {}, body: { raw: "{}" } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: { "content-type": "text/plain" }, body: { raw: "{}" } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: { "content-type": "application/json; charset=utf-8" }, body: { raw: "{" } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { raw: "[]" } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: "x", profile: { name: "a" }, more: 1 } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: "", profile: { name: "a" } } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: "x", profile: { name: 5 } } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: "x", profile: { name: "a", pad: { $repeat: ["a", 17000] } } } },
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: "bkinv1_nothing", profile: { name: "a" } } },
  ...enroll("A"),
  { op: "http", method: "POST", path: "/v1/enroll", headers: json, body: { code: "$CODE_A", profile: { name: "Again" } } },
  ...enroll("B"),
  ...enroll("C"),
  { op: "http", method: "POST", path: "/v1/inbox/bots", headers: json, body: {} },
  { op: "http", method: "POST", path: "/v1/inbox/bots", headers: { ...json, authorization: "Bearer nonsense" }, body: {} },
  { op: "http", method: "POST", path: "/v1/inbox/bots", headers: { ...json, authorization: "Bearer  $TOKEN_A" }, body: {} },
  { op: "http", method: "POST", path: "/v1/inbox/bots", headers: { ...json, authorization: "bearer $TOKEN_A" }, body: {} },
  { op: "http", method: "POST", path: "/v1/inbox/bots", headers: { ...json, authorization: "Basic $TOKEN_A" }, body: {} },
  { op: "http", method: "POST", path: "/v1/inbox/bots", headers: { authorization: "Bearer $TOKEN_A" }, body: {} },
  call("A", "/v1/inbox/bots", {}),
  call("A", "/v1/inbox/bots", { extra: 1 }),
  call("B", "/v1/inbox/bots", {}),
  call("B", "/v1/inbox/read", { botId: "pip" }),
  call("A", "/v1/inbox/read", { botId: "pip" }),
  call("A", "/v1/inbox/read", { botId: "nobody" }),
  call("A", "/v1/inbox/read", { botId: "pip", limit: 0 }),
  call("A", "/v1/inbox/read", { botId: "pip", threadId: "not-a-uuid" }),
  call("A", "/v1/inbox/mutate", { ...ask("first", "@Pip Check the totals") }, { save: { REQUEST: "body.requestId", THREAD: "body.threadId" } }),
  call("A", "/v1/inbox/mutate", { ...ask("first", "@Pip Check the totals") }),
  call("A", "/v1/inbox/mutate", { ...ask("first", "@Pip Another text") }),
  call("A", "/v1/inbox/mutate", { botId: "pip", version: 2, type: "request" }),
  call("A", "/v1/inbox/mutate", { botId: "pip", version: 1, type: "nothing" }),
  call("A", "/v1/inbox/mutate", { version: 1, type: "request" }),
  call("A", "/v1/inbox/mutate", ["x"]),
  call("A", "/v1/inbox/mutate", { ...ask("no-mention", "Check the totals") }),
  call("A", "/v1/inbox/get", { botId: "pip", requestId: "$REQUEST" }),
  call("A", "/v1/inbox/get", { botId: "pip", requestId: "00000000-0000-4000-8000-000000000000" }),
  call("A", "/v1/inbox/read", { botId: "pip", threadId: "$THREAD" }, { save: { CURSOR: "body.cursor" } }),
  call("A", "/v1/inbox/read", { botId: "pip", threadId: "$THREAD", cursor: "$CURSOR" }),
  call("A", "/v1/inbox/available", { botId: "pip" }),
  call("A", "/v1/inbox/upload", { botId: "pip", base64: "aGVsbG8=" }, { save: { SHA: "body.sha256" } }),
  call("A", "/v1/inbox/upload", { botId: "pip", base64: "aGVsbG8" }),
  call("A", "/v1/inbox/attachment", { botId: "pip", eventId: "00000000-0000-4000-8000-000000000000", attachmentId: "00000000-0000-4000-8000-000000000001" }),
  call("A", "/v1/inbox/mutate", { botId: "pip", version: 1, type: "cancel", requestId: "$REQUEST", idempotencyKey: "cancel-first" }),
  call("A", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  call("A", "/mcp", { jsonrpc: "2.0", id: 2, method: "ping" }),
  call("A", "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }),
  call("A", "/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inbox_bots", arguments: {} } }),
  call("A", "/mcp", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "inbox_read", arguments: { botId: "nobody" } } }),
  call("A", "/mcp", { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "inbox_nothing" } }),
  call("A", "/mcp", { jsonrpc: "2.0", id: 6, method: "nothing" }),
  call("A", "/mcp", { nothing: true }),
  call("A", "/mcp", { raw: "{" }),
  { ...call("A", "/mcp", { jsonrpc: "2.0", id: 7, method: "ping" }), headers: { ...bearer("A"), "mcp-protocol-version": "1999-01-01" } },
  { ...call("A", "/mcp", { jsonrpc: "2.0", id: 7, method: "ping" }), headers: { ...bearer("A"), "mcp-protocol-version": "2025-03-26" } },
  { op: "http", method: "GET", path: "/.well-known/agent-card.json" },
  { op: "http", method: "GET", path: "/.well-known/agent-card.json", headers: bearer("A") },
  { op: "http", method: "GET", path: "/.well-known/agent-card.json", headers: bearer("B") },
  rpc("A", "message/send", { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Plan the trip" }] }, metadata: { botId: "pip" } }, { save: { TASK: "body.result.id", CONTEXT: "body.result.contextId" } }),
  rpc("A", "message/send", { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Plan the trip" }] }, metadata: { botId: "pip" } }),
  rpc("A", "message/send", { message: { kind: "message", role: "user", messageId: "m2", parts: [{ kind: "text", text: "@Pip and more" }, { kind: "file", file: { name: "a.txt", mimeType: "text/plain", bytes: "aGVsbG8=" } }] } }),
  rpc("A", "message/send", { message: { kind: "message", role: "user", messageId: "m3", parts: [] } }),
  rpc("A", "message/send", { message: { kind: "message", role: "user", messageId: "m3", parts: [{ kind: "text", text: "x" }] }, configuration: { acceptedOutputModes: ["image/png"] } }),
  rpc("A", "message/send", { message: { kind: "message", role: "user", messageId: "m3", parts: [{ kind: "text", text: "x" }] }, configuration: { pushNotificationConfig: { url: "https://example.com" } } }),
  rpc("A", "tasks/get", { id: "$TASK" }),
  rpc("A", "tasks/get", { id: "$TASK", historyLength: 0 }),
  rpc("A", "tasks/get", { id: "00000000-0000-4000-8000-000000000000" }),
  rpc("A", "tasks/get", { id: "nope" }),
  rpc("B", "tasks/get", { id: "$TASK" }),
  rpc("A", "tasks/pushNotificationConfig/get", { id: "$TASK" }),
  rpc("A", "nothing/at-all", {}),
  call("A", "/a2a", { jsonrpc: "1.0", id: 1, method: "tasks/get" }),
  call("A", "/a2a", { raw: "nope" }),
  { ...rpc("A", "tasks/get", { id: "$TASK" }), headers: { ...bearer("A"), "a2a-version": "9.9" } },
  { ...rpc("A", "tasks/get", { id: "$TASK" }), headers: { ...bearer("A"), "a2a-version": "0.3" } },
  call("A", "/v1/inbox/subscribe", { botId: "pip", modes: ["poll"], threadId: "$THREAD" }),
  call("A", "/v1/inbox/subscribe", { botId: "pip", modes: ["poll"], threadId: "00000000-0000-4000-8000-000000000000" }),
  call("A", "/v1/inbox/subscribe", { botId: "pip", modes: ["webhook"] }),
  call("A", "/v1/inbox/subscribe", { botId: "pip", modes: [] }),
  call("A", "/v1/inbox/subscribe", { botId: "pip", modes: ["poll"], limit: 5 }),
  call("A", "/v1/inbox/subscribe", { botId: "nobody", modes: ["stream"] }),
  { op: "stream", name: "A", path: "/v1/inbox/subscribe", body: { botId: "pip", modes: ["stream"], threadId: "$THREAD" }, frames: 2, during: [
    call("A", "/v1/inbox/mutate", { botId: "pip", version: 1, type: "request", idempotencyKey: "during", threadId: "$THREAD", text: "@Pip one more" }),
  ] },
  { op: "stream", name: "C", path: "/v1/inbox/subscribe", body: { botId: "pip", modes: ["stream"] }, frames: 1, during: [
    call("C", "/v1/inbox/mutate", ask("c-first", "@Pip From C")),
  ] },
  { op: "stream", name: "A", path: "/a2a", body: { jsonrpc: "2.0", id: 9, method: "message/stream", params: { message: { kind: "message", role: "user", messageId: "m9", parts: [{ kind: "text", text: "Stream me" }] }, metadata: { botId: "pip" } } }, frames: 2, taskFrom: 0, during: [
    rpc("A", "tasks/cancel", { id: "$STREAMED" }),
  ] },
  { op: "stream", name: "A", path: "/a2a", body: { jsonrpc: "2.0", id: 10, method: "tasks/resubscribe", params: { id: "$STREAMED" } }, frames: 1, during: [] },
  { op: "revoke", name: "A" },
  call("A", "/v1/inbox/bots", {}),
];

const ID = [
  [/bkx1\.xc_[0-9a-f]{24}\.[A-Za-z0-9_-]+/g, "token"], [/bkinv1_[A-Za-z0-9_-]+/g, "code"], [/agent_[0-9a-f]{32}/g, "agent"],
  [/xc_[0-9a-f]{24}/g, "cred"], [/xi_[0-9a-f]{20}/g, "inv"], [/xr_[0-9a-f]{20}/g, "role"],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "uuid"],
];
const SEMANTIC = ["content-type", "cache-control", "allow", "www-authenticate", "vary", "x-accel-buffering"];

function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$repeat") return value.$repeat[0].repeat(value.$repeat[1]);
    return Object.fromEntries(keys.map((key) => [key, expand(value[key])]));
  }
  return value;
}

const agent = new http.Agent({ keepAlive: true });
function request(port, { method, path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : body.raw !== undefined ? body.raw : JSON.stringify(expand(body));
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...headers, ...(text !== undefined && { "content-length": Buffer.byteLength(text) }) }, agent }, resolve);
    req.on("error", reject);
    req.end(text);
  });
}

async function frames(response, count, extra) {
  const out = [];
  let buffer = "";
  const done = new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    response.setEncoding("utf8");
    response.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const frame = {};
        for (const line of block.split("\n")) {
          const at = line.indexOf(":");
          const key = line.slice(0, at), value = line.slice(at + 1).trimStart();
          frame[key] = key === "data" ? JSON.parse(value) : value;
        }
        out.push(frame);
        extra?.(frame);
        if (out.length >= count) { clearTimeout(timer); resolve(); }
      }
    });
    response.on("end", () => { clearTimeout(timer); resolve(); });
  });
  await done;
  response.destroy();
  return out;
}

export async function run(load) {
  const { createExternalPrincipals, ownerActor } = await load("external-agents/principals.mjs");
  const { createInboxService } = await load("external-inbox/service.mjs");
  const { listenExternal } = await load("external-agents/transport.mjs");
  const env = process.env;
  process.env = { ...env, BOTKINS_EXTERNAL_WEBHOOKS: "" };
  delete process.env.BOTKINS_A2A_ORIGIN;
  const dir = mkdtempSync(join(tmpdir(), "inbox-http-"));
  let clock = BASE;
  const now = () => clock;
  const principals = createExternalPrincipals({ dataDir: dir, now });
  const service = createInboxService({ dataDir: dir, principals, botName: (id) => (id === "pip" ? "Pip" : undefined), now });
  const workspace = { dir, inbox: { principals, service }, state: { bots: [{ id: "pip", name: "Pip" }] } };
  const server = await listenExternal(workspace, 0, undefined, []);
  const names = new Map();
  const seen = new Map();
  const normalize = (text) => {
    let out = text.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT");
    for (const [pattern, kind] of ID) out = out.replace(pattern, (id) => {
      const key = kind + ":" + id;
      if (!seen.has(key)) seen.set(key, [...seen.keys()].filter((k) => k.startsWith(kind + ":")).length + 1);
      return `<${kind}#${seen.get(key)}>`;
    });
    return out;
  };
  const fill = (value) => JSON.parse(JSON.stringify(value ?? null), (_, v) => (typeof v === "string" ? v.replace(/\$([A-Z_]+[A-Z])\b/g, (all, name) => names.get(name) ?? all) : v));
  const out = [];
  const owner = ownerActor();
  const save = (step, shaped) => {
    for (const [name, path] of Object.entries(step.save ?? {})) {
      const found = path.split(".").reduce((value, key) => value?.[key], shaped);
      if (found !== undefined) names.set(name, String(found));
    }
  };
  async function http1(raw) {
    const step = fill(raw);
    const response = await request(server.port, step);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const headers = Object.fromEntries(SEMANTIC.filter((name) => response.headers[name] !== undefined).map((name) => [name, response.headers[name]]));
    if (response.headers.connection === "close") headers.connection = "close";
    const kind = (response.headers["content-type"] ?? "").startsWith("application/json");
    const body = text === "" ? null : kind ? JSON.parse(text) : text;
    save(raw, { status: response.statusCode, body });
    return { status: response.statusCode, headers, body };
  }
  try {
    for (const raw of STEPS) {
      const entry = {};
      if (raw.op === "invite") {
        const { code } = principals.createInvitation(raw.overrides ? { overrides: raw.overrides } : {}, owner);
        names.set(`CODE_${raw.name}`, code);
      } else if (raw.op === "revoke") {
        principals.revokePrincipal(names.get(`PRINCIPAL_${raw.name}`), owner);
      } else if (raw.op === "http") {
        entry.result = JSON.parse(normalize(JSON.stringify(await http1(raw))));
      } else if (raw.op === "stream") {
        const step = fill(raw);
        const response = await request(server.port, { method: "POST", path: step.path, headers: fill(bearer(raw.name)), body: step.body });
        const result = { status: response.statusCode, headers: Object.fromEntries(SEMANTIC.filter((name) => response.headers[name] !== undefined).map((name) => [name, response.headers[name]])) };
        const started = [];
        const read = frames(response, raw.frames, (frame) => {
          if (raw.taskFrom !== undefined && frame.data?.result?.id && !names.has("STREAMED")) names.set("STREAMED", frame.data.result.id);
        });
        if (response.statusCode === 200 && raw.during.length) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          for (const during of raw.during) started.push(await http1(during));
        }
        result.frames = await read;
        result.during = started;
        entry.result = JSON.parse(normalize(JSON.stringify(result)));
      }
      out.push(entry.result ?? null);
    }
  } finally {
    agent.destroy();
    await server.close();
    principals.close();
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}
