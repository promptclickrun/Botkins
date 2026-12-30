// What stands in for the outside world: a model (no plan is used), a voice provider, and a proxy
// that refuses and writes down the name of everything the copy tries to reach. None of them keeps
// what it was sent: a request to the model holds the copy's private text.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createSecureContext, TLSSocket } from "node:tls";

/** The voice stand-in answers as the real provider: the host sends a call to no other address. */
export const VOICE_HOST = "api.openai.com";

export const MODEL = "botkins-test-model";

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));
const listen = (server) =>
  new Promise((done) => server.listen(0, "127.0.0.1", () => done("http://127.0.0.1:" + server.address().port)));
const words = "I looked at what is there, compared it with the last run and wrote down what changed. ".split(/(?<= )/);

/** A message of the load ends with `[[rh:step,step]]`: the tools the model calls, one round each. */
export const TAG = /\[\[rh:([a-z_,]*)\]\]/;

const call = {
  shell: () => ["shell", { command: "printf 'rehearsal %s\\n' $(seq 1 40)" }],
  read: () => ["read", { path: "/etc/os-release" }],
  memory_save: (n) => ["botkins_memory_save", { text: "Rehearsal fact " + n + ": the release notes are read on Fridays.", kind: "world" }],
  memory_search: () => ["botkins_memory_search", { query: "release" }],
  search: (n) => ["botkins_session_search", { query: n % 2 ? "release" : "pause lock" }],
  wiki: () => ["botkins_wiki_search", { query: "release" }],
  tasks: () => ["botkins_task_list", {}],
  note: (n) => ["botkins_note_add", { kind: "finding", text: "Rehearsal note " + n + "." }],
  card: (n) => ["botkins_render_card", { title: "Rehearsal " + n, blocks: [{ type: "list", items: ["one", "two", "three"] }] }],
  plan: () => ["botkins_update_plan", { steps: [{ id: "a", text: "Look", status: "completed" }, { id: "b", text: "Answer", status: "in_progress" }] }],
  handover: (n, to) => ["botkins_task_create", { title: "Rehearsal handover " + n, details: "Look at the last release and say what changed.", assignee: to(), status: "ready", review: "auto" }],
};

/**
 * An OpenAI chat server. `bots()` names the bots a task can be handed to. A long reply streams at
 * about the speed of a real one, so that several are under way at once.
 */
export async function startModel({ bots = () => ["self"] } = {}) {
  const seen = { requests: 0, tools: {} };
  let made = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "rehearsal" }] }));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return res.writeHead(400).end();
    }
    if (!Array.isArray(body.messages)) return res.writeHead(404).end();
    seen.requests++;
    const at = body.messages.findLastIndex((message) => message.role === "user");
    const tag = TAG.exec(textOf(body.messages[at]?.content));
    const offered = new Set((body.tools ?? []).map((tool) => tool.function?.name));
    const plan = (tag?.[1] ?? "").split(",").filter((step) => call[step]);
    const done = body.messages.slice(at + 1).filter((message) => message.role === "assistant" && message.tool_calls?.length).length;
    const tools = [];
    if (done < plan.length) {
      const [name, args] = call[plan[done]](++made, () => bots()[made % bots().length]);
      if (offered.has(name)) tools.push({ name, args });
    }
    if (tools.length) seen.tools[tools[0].name] = (seen.tools[tools[0].name] ?? 0) + 1;
    // A reply to the load is long; every other question (titles, upkeep, summaries) gets a line.
    const length = tools.length ? 6 : tag ? (plan.length > 2 ? 160 : 320) : 8;
    const pace = tag ? 60 : 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const id = "chatcmpl-" + seen.requests;
    const send = (delta, finish_reason = null, more = {}) => res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason }], ...more }) + "\n\n");
    send({ role: "assistant", content: "" });
    if (tag && !done) for (let n = 0; n < 40 && !res.destroyed; n++) (send({ reasoning_content: words[n % words.length] }), await sleep(20));
    for (let n = 0; n < length && !res.destroyed; n++) (send({ content: words[n % words.length] }), await sleep(pace));
    tools.forEach((tool, index) => send({ tool_calls: [{ index, id: "call_" + seen.requests + "_" + index, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }));
    send({}, tools.length ? "tool_calls" : "stop");
    send(undefined, null, { choices: [], usage: { prompt_tokens: Math.round(raw.length / 4), completion_tokens: length, total_tokens: Math.round(raw.length / 4) + length } });
    res.end("data: [DONE]\n\n");
  });
  const url = await listen(server);
  return { url: url + "/v1", seen, close: () => (server.closeAllConnections(), server.close()) };
}

/** A certificate authority of this run, in `dir`, and a certificate of its own for `name`. */
export function certificates(dir, name) {
  const at = (file) => join(dir, file);
  const key = (file) => ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", at(file)];
  const openssl = (...args) => execFileSync("openssl", args, { stdio: "ignore" });
  openssl("req", "-x509", ...key("ca.key"), "-out", at("ca.pem"), "-days", "2", "-subj", "/CN=Rehearsal CA");
  openssl("req", ...key("leaf.key"), "-out", at("leaf.csr"), "-subj", "/CN=" + name);
  writeFileSync(at("leaf.ext"), "subjectAltName=DNS:" + name + "\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  openssl("x509", "-req", "-in", at("leaf.csr"), "-CA", at("ca.pem"), "-CAkey", at("ca.key"), "-CAcreateserial", "-out", at("leaf.pem"), "-days", "2", "-extfile", at("leaf.ext"));
  return { authority: at("ca.pem"), key: readFileSync(at("leaf.key")), cert: readFileSync(at("leaf.pem")) };
}

/** A voice provider: answers a live call's offer. `asked` keeps the path and which key asked. */
export function startVoice() {
  const asked = [];
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const path = req.url.split("?")[0];
    asked.push({ path, key: req.headers.authorization?.slice(7) ?? "" });
    if (path.endsWith("/realtime/calls"))
      return res.writeHead(201, { "content-type": "application/sdp", location: "/v1/realtime/calls/rtc_rehearsal" }).end("v=0\r\no=- 2 2 IN IP4 0.0.0.0\r\ns=answer\r\nt=0 0\r\n");
    if (path.endsWith("/realtime/client_secrets"))
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: "ek_rehearsal", expires_at: 1900000000 }));
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  server.on("upgrade", (req, socket) => (asked.push({ path: req.url.split("?")[0], key: "" }), socket.destroy()));
  return { server, asked };
}

/**
 * A proxy that lets nothing through. `tried` counts what was asked for, by name. What is asked of
 * `answered.host` it gives to `answered.server`, under `answered.key` and `answered.cert`: nothing
 * of it goes further.
 */
export async function startProxy(answered) {
  const tried = {};
  const context = answered && createSecureContext({ key: answered.key, cert: answered.cert });
  const note = (name) => (tried[name] = (tried[name] ?? 0) + 1);
  const server = createServer((req, res) => {
    let name = "?";
    try {
      name = new URL(req.url).host;
    } catch {}
    note(name);
    res.writeHead(403).end();
  });
  server.on("connect", (req, socket) => {
    socket.on("error", () => {});
    if (req.url !== answered?.host + ":443") {
      note(req.url);
      return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
    secure.on("error", () => {});
    answered.server.emit("connection", secure);
  });
  const url = await listen(server);
  const own = "127.0.0.1,localhost,::1";
  return {
    tried,
    env: { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, ALL_PROXY: url, NO_PROXY: own, no_proxy: own, NODE_USE_ENV_PROXY: "1" },
    close: () => (server.closeAllConnections(), server.close()),
  };
}
