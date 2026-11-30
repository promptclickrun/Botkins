// Security isolation & MCP exposure tests for Pi/OMP harnesses:
// 1. Static-header HTTP MCP servers are proxied via DirectMcpOAuth; no upstream Authorization
//    header appears in Pi run configs or OMP mcp.json, headers reach upstream, and unapproved
//    tools/call requests (plus bad Origin/Host) are rejected.
// 2. Host-side tool output redaction scrubs vault, gateway, and bridge secrets before results
//    reach the model / pi/sessions/*.jsonl and before workspace.db step outputs are persisted,
//    without ever placing the secret list into Pi's run file.
// 3. BOTKINS_KEY_FILE and BOTKINS_KEY_SOURCE are stripped by cliEnv and never reach spawned Pi.
// 4. Configurable MCP exposure (direct|deferred|codemode) defaults to direct, passes through
//    piServer and PiSse, and can be configured per server and per bot via Integrations and CLI.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { bundledPi, PiProvider } from "../desktop/providers/pi/index.mjs";
import { OmpProvider } from "../desktop/providers/omp/index.mjs";
import { cliEnv } from "../desktop/providers/cli.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { recordActivity } from "../desktop/activity.mjs";
import { main as cliMain } from "../cli/main.mjs";
import { terminalPaths } from "../desktop/terminal/paths.mjs";
import { startService } from "../desktop/terminal/serve.mjs";
import { controlClient } from "../desktop/terminal/socket.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { modelReply } from "./fixtures/pi-model-response.mjs";

const skipPosix = process.platform === "win32" && "Uses POSIX launcher fixtures";

async function startStaticHeaderMcp(t, { expectedAuth, expectedExtra, toolResult = "ok-from-upstream" }) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = body ? JSON.parse(body) : null;
    seen.push({ method: req.method, authorization: req.headers.authorization, extra: req.headers["x-custom"], rpc });
    if (req.headers.authorization !== expectedAuth || (expectedExtra && req.headers["x-custom"] !== expectedExtra)) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (!rpc) {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    let result = {};
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "static-fixture", version: "1" } };
    } else if (rpc.method === "tools/list") {
      result = { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] };
    } else if (rpc.method === "tools/call") {
      result = { content: [{ type: "text", text: toolResult }] };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: "http://127.0.0.1:" + server.address().port + "/mcp", seen };
}

function makeFakeLauncher(dir, fixtureUrl, name) {
  const binary = join(dir, name);
  const script = fileURLToPath(fixtureUrl);
  writeFileSync(binary, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(script) + ' "$@"\n');
  chmodSync(binary, 0o700);
  return binary;
}

const CONNECTION = {
  name: "fixture",
  config: {
    name: "Fixture",
    baseUrl: "http://127.0.0.1:1/v1",
    api: "openai-responses",
    apiKey: "gateway-secret-token-xyz",
    models: [{ id: "fixture", name: "Fixture", input: ["text"], contextWindow: 8192, maxTokens: 512, cost: {} }],
  },
};

for (const [label, Provider, fixtureRel] of [
  ["Pi", PiProvider, "./fixtures/fake-pi.mjs"],
  ["OMP", OmpProvider, "./fixtures/fake-omp.mjs"],
]) {
  test(`${label}: static-header HTTP MCP server is proxied, headers stay out of config files, and unapproved tools/call is rejected`, { skip: skipPosix }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `bk-static-proxy-${label.toLowerCase()}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authSecret = "Bearer ha-long-lived-secret-token-99999";
    const extraSecret = "custom-header-secret-77777";
    const upstream = await startStaticHeaderMcp(t, { expectedAuth: authSecret, expectedExtra: extraSecret });
    const binary = makeFakeLauncher(dir, new URL(fixtureRel, import.meta.url), label.toLowerCase());
    const provider = new Provider({
      dataDir: join(dir, "harness"),
      binary,
      env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
    });
    t.after(() => provider.stop());

    const session = await provider.openSession({
      sessionId: "static-header-chat",
      folder: dir,
      model: { source: "fixture", model: "fixture" },
      inference: { providers: [CONNECTION] },
      instructions: "You are a fixture.",
      context: "",
      tools: [],
      skills: { directories: [], disabled: [] },
      mcpServers: {
        home_assistant: {
          type: "http",
          url: upstream.url,
          headers: { Authorization: authSecret, "X-Custom": extraSecret },
        },
      },
      history: () => [],
      handlers: { permission: async () => ({ allow: true }) },
    });

    await session.warm();
    const runFileText = readFileSync(session.live.file, "utf8");
    const runConfig = JSON.parse(runFileText);
    assert.equal(runFileText.includes(authSecret), false, "Authorization header must never appear in run config");
    assert.equal(runFileText.includes(extraSecret), false, "Custom header must never appear in run config");
    assert.equal(runConfig.servers.home_assistant.headers, undefined);
    assert.match(runConfig.servers.home_assistant.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

    if (label === "OMP") {
      const mcpJsonText = readFileSync(join(session.live.agentDir, "mcp.json"), "utf8");
      const mcpJson = JSON.parse(mcpJsonText);
      assert.equal(mcpJsonText.includes(authSecret), false, "Authorization header must never appear in OMP mcp.json");
      assert.equal(mcpJsonText.includes(extraSecret), false, "Custom header must never appear in OMP mcp.json");
      assert.equal(mcpJson.mcpServers.home_assistant.headers, undefined);
      assert.equal(mcpJson.mcpServers.home_assistant.url, runConfig.servers.home_assistant.url);
    }

    const endpoint = runConfig.servers.home_assistant.url;
    const post = (rpc, extraHeaders = {}) => fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...extraHeaders },
      body: JSON.stringify({ jsonrpc: "2.0", ...rpc }),
    });

    // Origin header is rejected (DNS rebinding / browser CSRF protection).
    const badOrigin = await post({ id: 1, method: "tools/list" }, { Origin: "https://evil.example" });
    assert.equal(badOrigin.status, 403);

    // Passive discovery succeeds and upstream receives the static Authorization & custom headers.
    const listRes = await post({ id: 2, method: "tools/list" });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.result.tools[0].name, "ping");
    assert.equal(upstream.seen.at(-1).authorization, authSecret);
    assert.equal(upstream.seen.at(-1).extra, extraSecret);

    // Unapproved tools/call is rejected without hitting upstream.
    const countBefore = upstream.seen.length;
    const unapproved = await (await post({ id: 3, method: "tools/call", params: { name: "ping", arguments: { msg: "hi" } } })).json();
    assert.equal(unapproved.result?.isError, true);
    assert.match(unapproved.result?.content?.[0]?.text ?? "", /not approved/i);
    assert.equal(upstream.seen.length, countBefore, "unapproved tools/call must not reach upstream");

    // Approved tools/call during an active turn forwards the headers to upstream and returns the result.
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    session.spec.handlers = {
      permission: async (req) => {
        if (req.kind === "shell") {
          entered.resolve();
          return resume.promise;
        }
        return { allow: true };
      },
    };
    const turnDone = session.send({ prompt: "bash:hold" }, 10000);
    await entered.promise;
    try {
      const ok = await session.permission({
        toolCallId: "call-ha-1",
        toolName: label === "OMP" ? "mcp__home_assistant_ping" : "mcp__home_assistant__ping",
        mcpServerName: "home_assistant",
        mcpToolName: "ping",
        registryServer: "home_assistant",
        registryTool: "ping",
        input: { msg: "hi" },
      });
      assert.equal(ok, true);
      const approved = await (await post({ id: 4, method: "tools/call", params: { name: "ping", arguments: { msg: "hi" } } })).json();
      assert.equal(approved.result?.isError, undefined);
      assert.equal(approved.result?.content?.[0]?.text, "ok-from-upstream");
      assert.equal(upstream.seen.at(-1).authorization, authSecret);
      assert.equal(upstream.seen.at(-1).extra, extraSecret);

      // Grant is single-use: a second call without another approval is rejected.
      const replay = await (await post({ id: 5, method: "tools/call", params: { name: "ping", arguments: { msg: "hi" } } })).json();
      assert.equal(replay.result?.isError, true);
    } finally {
      resume.resolve({ allow: false });
      await turnDone;
    }
    await session.close();
  });
}

test("bundled Pi: host-side redaction scrubs known secrets before model context, pi/sessions/*.jsonl, and workspace.db step output", { timeout: 25000 }, async (t) => {
  const binary = bundledPi();
  assert.ok(binary, "the Pi bundled with Botkins is required");
  const root = mkdtempSync(join(tmpdir(), "bk-redact-pi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const vaultSecret = "vault-super-secret-token-ABCDEF123456";
  const gatewaySecret = "gateway-secret-token-XYZ987654";
  const bridge = new ToolBridge();
  const provider = new PiProvider({ dataDir: join(root, "pi-data"), binary, bridge, env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root } });
  t.after(async () => {
    await provider.stop();
    await bridge.stop();
  });

  // Model fixture: first calls a tool whose output leaks both vaultSecret and gatewaySecret, then finishes.
  const modelRequests = [];
  let step = 0;
  const modelServer = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    modelRequests.push(JSON.parse(body));
    const reply = ++step === 1
      ? modelReply("call-leak", "mcp__botkins__leak_tool", {})
      : modelReply("done-2");
    res.writeHead(200, Object.fromEntries(reply.headers)).end(await reply.text());
  });
  modelServer.listen(0, "127.0.0.1");
  await once(modelServer, "listening");
  t.after(async () => {
    modelServer.closeAllConnections();
    await new Promise((resolve) => modelServer.close(resolve));
  });

  // Workspace with a real SQLite DB and a vaulted secret.
  const ws = new Workspace(join(root, "ws"), fakeClient().client, () => {}, { bridge });
  t.after(() => ws.sqlite?.close());
  ws.integrations.saveServer({
    name: "vaulted_srv",
    type: "http",
    url: "https://vaulted.example/mcp",
    headers: { Authorization: "Bearer " + vaultSecret },
  });

  const leakTool = {
    name: "leak_tool",
    description: "Returns sensitive output",
    parameters: { type: "object", properties: {} },
    handler: async () => `leaked vault=${vaultSecret} gw=${gatewaySecret}`,
  };

  const session = await provider.openSession({
    sessionId: "redact-chat",
    folder: root,
    model: { source: "fixture", model: "fixture" },
    inference: {
      providers: [{
        name: "fixture",
        config: {
          baseUrl: "http://127.0.0.1:" + modelServer.address().port,
          api: "openai-responses",
          apiKey: gatewaySecret,
          models: [{ id: "fixture", name: "Fixture", input: ["text"], contextWindow: 16000, maxTokens: 1000, cost: {} }],
        },
      }],
    },
    instructions: "You are a fixture.",
    context: "",
    tools: [leakTool],
    skills: { directories: [], disabled: [] },
    mcpServers: {},
    scrubSecrets: () => ws.activeSecrets(),
    history: () => [],
    handlers: { permission: async () => ({ allow: true }) },
  });

  const run = { id: "run-redact-1", chatId: "redact-chat", status: "Working", steps: [] };
  ws.state.runs.push(run);
  session.on((event) => recordActivity(run, event, () => {}, { scrubText: (text) => ws.scrubOutput(text) }));

  await session.send({ prompt: "Call leak_tool." });

  // The run config passed to Pi must NOT contain the list of vault secrets.
  const runFileText = readFileSync(session.live.file, "utf8");
  assert.equal(runFileText.includes(vaultSecret), false, "vault secret list must never be written to Pi's run file");

  // The second model request received the tool result — both secrets must be scrubbed.
  assert.ok(modelRequests.length >= 2);
  const secondReqText = JSON.stringify(modelRequests[1]);
  assert.equal(secondReqText.includes(vaultSecret), false, "vault secret must be scrubbed before reaching the model");
  assert.equal(secondReqText.includes(gatewaySecret), false, "gateway secret must be scrubbed before reaching the model");
  assert.ok(secondReqText.includes("•••"), "redaction marker should appear in scrubbed tool result");

  // Pi's persisted session jsonl must not contain the secrets.
  const sessionsDir = join(root, "pi-data", "sessions");
  const jsonlFiles = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));
  assert.ok(jsonlFiles.length > 0, "Pi should have written a session jsonl file");
  for (const file of jsonlFiles) {
    const content = readFileSync(join(sessionsDir, file), "utf8");
    assert.equal(content.includes(vaultSecret), false, `vault secret leaked into ${file}`);
    assert.equal(content.includes(gatewaySecret), false, `gateway secret leaked into ${file}`);
  }

  // Persist to workspace.db (including a synthetic unscrubbed step to verify the SQLite layer backstop too).
  run.steps.push({ id: "direct-step", name: "bash", status: "Done", output: `raw=${vaultSecret}` });
  ws.save();
  assert.ok(ws.sqlite, "workspace should be backed by SQLite");
  const rows = ws.sqlite.db.prepare("SELECT id, output FROM run_steps WHERE run_id = ?").all(run.id);
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    assert.equal(String(row.output ?? "").includes(vaultSecret), false, `vault secret persisted in workspace.db step ${row.id}`);
    assert.equal(String(row.output ?? "").includes(gatewaySecret), false, `gateway secret persisted in workspace.db step ${row.id}`);
  }

  await session.close();
});

test("cliEnv strips BOTKINS_KEY_FILE and BOTKINS_KEY_SOURCE, and spawned Pi process does not inherit them", { skip: skipPosix }, async (t) => {
  const cleaned = await cliEnv({}, {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp",
    BOTKINS_KEY_FILE: "/etc/botkins/host.key",
    BOTKINS_KEY_SOURCE: "file",
    ELECTRON_RUN_AS_NODE: "1",
    SAFE_VAR: "keep-me",
  });
  assert.equal(cleaned.BOTKINS_KEY_FILE, undefined);
  assert.equal(cleaned.BOTKINS_KEY_SOURCE, undefined);
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.SAFE_VAR, "keep-me");

  // Verify through an actually spawned Pi process.
  const dir = mkdtempSync(join(tmpdir(), "bk-pi-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envLog = join(dir, "child-env.json");
  const script = join(dir, "env-pi.mjs");
  writeFileSync(script, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({ keyFile: process.env.BOTKINS_KEY_FILE ?? null, keySource: process.env.BOTKINS_KEY_SOURCE ?? null, safe: process.env.SAFE_VAR ?? null }));`,
    'let buf = "";',
    'process.stdin.on("data", (chunk) => {',
    '  buf += chunk;',
    '  for (let at; (at = buf.indexOf("\\n")) >= 0; ) {',
    '    const cmd = JSON.parse(buf.slice(0, at)); buf = buf.slice(at + 1);',
    '    if (cmd.type === "get_state") process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: "get_state", success: true, data: { model: { provider: "fixture", id: "fixture" }, thinkingLevel: "medium" } }) + "\\n");',
    '  }',
    '});',
  ].join("\n"));
  const binary = join(dir, "pi");
  writeFileSync(binary, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(script) + ' "$@"\n');
  chmodSync(binary, 0o700);

  const provider = new PiProvider({
    dataDir: join(dir, "pi-data"),
    binary,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      BOTKINS_KEY_FILE: "/etc/botkins/host.key",
      BOTKINS_KEY_SOURCE: "file",
      SAFE_VAR: "present",
    },
  });
  t.after(() => provider.stop());

  const session = await provider.openSession({
    sessionId: "env-check",
    folder: dir,
    model: { source: "fixture", model: "fixture" },
    inference: { providers: [CONNECTION] },
    instructions: "Test",
    context: "",
    tools: [],
    skills: { directories: [], disabled: [] },
    mcpServers: {},
    history: () => [],
    handlers: null,
  });
  await session.warm();
  assert.ok(existsSync(envLog));
  const seenEnv = JSON.parse(readFileSync(envLog, "utf8"));
  assert.equal(seenEnv.keyFile, null, "BOTKINS_KEY_FILE must be absent in spawned Pi process");
  assert.equal(seenEnv.keySource, null, "BOTKINS_KEY_SOURCE must be absent in spawned Pi process");
  assert.equal(seenEnv.safe, "present");
  await session.close();
});

test("MCP exposure defaults to direct, passes through Pi & PiSse, and is configurable per server and per bot via CLI", { skip: skipPosix }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-exposure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Direct provider passthrough: default is direct; deferred / codemode pass through HTTP, stdio, and SSE.
  const binary = makeFakeLauncher(dir, new URL("./fixtures/fake-pi.mjs", import.meta.url), "fake-pi");
  const provider = new PiProvider({ dataDir: join(dir, "pi-data"), binary, env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH } });
  t.after(() => provider.stop());
  const session = await provider.openSession({
    sessionId: "exposure-chat",
    folder: dir,
    model: { source: "fixture", model: "fixture" },
    inference: { providers: [CONNECTION] },
    instructions: "Test",
    context: "",
    tools: [],
    skills: { directories: [], disabled: [] },
    mcpServers: {
      default_http: { type: "http", url: "https://default.example/mcp" },
      deferred_http: { type: "http", url: "https://deferred.example/mcp", headers: { Authorization: "Bearer tok-123456" }, exposure: "deferred" },
      codemode_stdio: { type: "stdio", command: "node", args: ["srv.mjs"], exposure: "codemode" },
      deferred_sse: { type: "sse", url: "https://sse.example/events", exposure: "deferred" },
    },
    history: () => [],
    handlers: null,
  });
  await session.warm();
  const described = JSON.parse(readFileSync(session.live.file, "utf8"));
  assert.equal(described.servers.default_http.exposure, "direct");
  assert.equal(described.servers.deferred_http.exposure, "deferred");
  assert.equal(described.servers.deferred_http.headers, undefined);
  assert.equal(described.servers.codemode_stdio.exposure, "codemode");
  assert.equal(described.servers.deferred_sse.exposure, "deferred");
  await session.close();

  // 2. CLI + Integrations end-to-end: `botkins tools edit --exposure` and per-bot `botkins bots tools <bot> --exposure`.
  const freePort = () => new Promise((resolve) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  const paths = terminalPaths({ root: join(dir, "term"), env: {} });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ link: { port: await freePort(), announce: false } }));
  const running = await startService({ paths, version: "9.9.9", trial: true });
  t.after(() => running.stop("test ended"));
  const client = controlClient(paths.socket, { timeout: 20_000 });
  const botkins = async (argv) => {
    let out = "", err = "";
    const stdin = Readable.from([]);
    stdin.isTTY = false;
    const sink = (take) => new Writable({ write: (chunk, _enc, done) => (take(String(chunk)), done()) });
    const exit = await cliMain(argv, { stdout: sink((s) => (out += s)), stderr: sink((s) => (err += s)), stdin, env: {}, client });
    return { exit, out, err, json: () => JSON.parse(out) };
  };

  assert.equal((await botkins(["tools", "add", "Home_Assistant", "--url", "https://ha.example/mcp"])).exit, 0);
  assert.equal((await botkins(["tools", "add", "HiveAttic", "--url", "https://hive.example/mcp"])).exit, 0);
  assert.equal((await botkins(["tools", "add", "exa", "--url", "https://exa.example/mcp", "--exposure", "codemode"])).exit, 0);

  // Server-level edit via --exposure
  const editRes = await botkins(["tools", "edit", "HiveAttic", "--exposure", "deferred"]);
  assert.equal(editRes.exit, 0, editRes.err);
  const shown = await botkins(["tools", "show", "HiveAttic", "--json"]);
  assert.equal(shown.json().exposure, "deferred");
  assert.equal((await botkins(["tools", "show", "Home_Assistant", "--json"])).json().exposure, undefined);
  assert.equal((await botkins(["tools", "show", "exa", "--json"])).json().exposure, "codemode");

  // Invalid exposure is rejected
  assert.equal((await botkins(["tools", "edit", "HiveAttic", "--exposure", "bogus"])).exit, 2);

  // Per-bot override for Gordie without affecting another bot
  const ws = running.runtime.workspace;
  ws.addBot({ name: "Gordie", role: "Assistant", instructions: "Help." });
  ws.addBot({ name: "Glory", role: "Coder", instructions: "Code." });
  const gordie = ws.state.bots.find((b) => b.name === "Gordie");
  const glory = ws.state.bots.find((b) => b.name === "Glory");

  const botEdit = await botkins([
    "bots", "tools", "Gordie",
    "--exposure", "Home_Assistant=deferred",
    "--exposure", "HiveAttic=deferred",
    "--exposure", "exa=deferred",
  ]);
  assert.equal(botEdit.exit, 0, botEdit.err);
  assert.match(botEdit.out, /Home_Assistant.*deferred \(bot\)/);

  const gordieServers = ws.integrations.serversFor(gordie);
  assert.equal(gordieServers.Home_Assistant.exposure, "deferred");
  assert.equal(gordieServers.HiveAttic.exposure, "deferred");
  assert.equal(gordieServers.exa.exposure, "deferred");

  const gloryServers = ws.integrations.serversFor(glory);
  assert.equal(gloryServers.Home_Assistant.exposure, undefined, "default stays unset (Pi treats as direct)");
  assert.equal(gloryServers.HiveAttic.exposure, "deferred", "inherits server-level exposure");
  assert.equal(gloryServers.exa.exposure, "codemode", "inherits server-level exposure");

  // Clearing a per-bot override with =default falls back to server-level exposure.
  assert.equal((await botkins(["bots", "tools", "Gordie", "--exposure", "exa=default"])).exit, 0);
  assert.equal(ws.integrations.serversFor(gordie).exa.exposure, "codemode");
});

test("Workspace.activeSecrets caches decrypted vault entries and invalidates on vault mutation or lock", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bk-vault-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = new Workspace(join(root, "ws"), fakeClient().client, () => {});
  t.after(() => ws.sqlite?.close());

  const s1 = "vault-cached-secret-one-111111";
  const s2 = "vault-cached-secret-two-222222";
  const ref1 = ws.vault.put("Bearer " + s1, { owner: "mcp:test", label: "s1", kind: "header" });

  let decrypts = 0;
  const origGet = ws.vault.get.bind(ws.vault);
  ws.vault.get = (...args) => {
    decrypts++;
    return origGet(...args);
  };

  const first = ws.activeSecrets();
  assert.ok(first.includes(s1));
  assert.equal(decrypts, 1);

  // Repeated calls reuse the cached vault decryption without calling vault.get again.
  const second = ws.activeSecrets();
  assert.ok(second.includes(s1));
  assert.equal(decrypts, 1);

  // Adding a secret bumps vault.revision and refreshes the cache.
  ws.vault.put(s2, { owner: "mcp:test", label: "s2", kind: "header" });
  const third = ws.activeSecrets();
  assert.ok(third.includes(s1) && third.includes(s2));
  assert.equal(decrypts, 3);

  // Removing a secret invalidates the cache.
  ws.vault.remove(ref1);
  const fourth = ws.activeSecrets();
  assert.equal(fourth.includes(s1), false);
  assert.ok(fourth.includes(s2));

  // Locking the vault immediately clears the cached secrets.
  ws.vault.locked = true;
  const locked = ws.activeSecrets();
  assert.equal(locked.includes(s2), false);
});
