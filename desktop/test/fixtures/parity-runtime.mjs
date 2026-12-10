import assert from "node:assert/strict";
import { once } from "node:events";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { Workspace } from "../starter.mjs";
import { findBinary } from "../../desktop/providers/cli.mjs";
import { Providers } from "../../desktop/providers/index.mjs";
import { CopilotProvider } from "../../desktop/providers/copilot/index.mjs";
import { KeyedProvider } from "../../desktop/providers/keyed/index.mjs";
import { OmpProvider } from "../../desktop/providers/omp/index.mjs";
import { bundledPi, PiProvider } from "../../desktop/providers/pi/index.mjs";
import { BotkinsHarnessProvider } from "../../desktop/providers/botkins/index.mjs";
import { ToolBridge } from "../../desktop/providers/toolbridge.mjs";

const model = "parity-local";
// A second model for tests that move work off the parent's model (subagent_run's model override).
const altModel = "parity-cheap";
let inUse = false;

function isRunnableFile(file, { allowScript = false } = {}) {
  try {
    if (!statSync(file).isFile()) return false;
    if (!allowScript && process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the required real runtime binary for one parity lane.
 * Never skips silently: throws a clear message naming the lane and what was checked.
 */
export async function requireHarnessBinary(harness, env = process.env) {
  assert.ok(["copilot", "pi", "omp", "botkins"].includes(harness), "Unknown parity harness: " + harness);
  // The Botkins harness runs in this process on the Pi libraries Botkins ships: nothing to find.
  if (harness === "botkins") return "in-process";
  if (harness === "copilot") {
    const prebuild = join(
      process.cwd(),
      "node_modules",
      `@microsoft/copilot-sdk-${process.platform}-${process.arch}`,
      "prebuilds",
      `${process.platform}-${process.arch}`,
    );
    const runtime = join(prebuild, process.platform === "win32" ? "copilot-runtime.exe" : "copilot-runtime");
    const addon = join(prebuild, "runtime.node");
    if (existsSync(runtime) && existsSync(addon)) return runtime;
    // Allow platform packages resolved outside cwd (e.g. hoisted workspaces) as long as the SDK resolves them.
    try {
      const pkg = import.meta.resolve(`@microsoft/copilot-sdk-${process.platform}-${process.arch}/package.json`);
      return pkg;
    } catch {
      throw new Error(
        `Unavailable copilot runtime binary for ${process.platform}-${process.arch} (checked ${prebuild}). Required lane "copilot" cannot pass by skipping.`,
      );
    }
  }
  if (harness === "pi") {
    const override = env.PI_BINARY;
    if (override) {
      if (isRunnableFile(override, { allowScript: /\.[cm]?js$/.test(override) })) return override;
      throw new Error(
        `Unavailable pi binary: PI_BINARY=${override} does not exist or is not runnable. Required lane "pi" cannot pass by skipping.`,
      );
    }
    const bundled = bundledPi();
    if (bundled && isRunnableFile(bundled, { allowScript: true })) return bundled;
    const found = await findBinary("pi", { env });
    if (found) return found;
    throw new Error(
      `Unavailable pi binary: bundled @earendil-works/pi-coding-agent was not found and "pi" is not on PATH (set PI_BINARY). Required lane "pi" cannot pass by skipping.`,
    );
  }
  const override = env.OMP_BINARY;
  if (override) {
    if (isRunnableFile(override)) return override;
    throw new Error(
      `Unavailable omp binary: OMP_BINARY=${override} does not exist or is not executable. Required lane "omp" cannot pass by skipping.`,
    );
  }
  const found = await findBinary("omp", { env });
  if (found) return found;
  throw new Error(
    `Unavailable omp binary: "omp" was not found on PATH (set OMP_BINARY). Required lane "omp" cannot pass by skipping.`,
  );
}

async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " exceeded " + ms + "ms")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function stream(response, sequence, decision) {
  const id = "parity-" + sequence;
  const call = typeof decision.name === "string";
  const delta = call ? { tool_calls: [{ index: 0, id: "call_" + id, type: "function",
    function: { name: decision.name, arguments: JSON.stringify(decision.arguments) } }] } : { content: decision.text };
  const chunk = (delta, finish_reason, extra) => "data: " + JSON.stringify({
    id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }], ...extra,
  }) + "\n\n";
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(chunk({ role: "assistant", ...delta }, null) +
    chunk({}, call ? "tool_calls" : "stop", { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "data: [DONE]\n\n");
}

/**
 * Run serially in a dedicated test process: the Workspace and child harnesses share a disposable HOME.
 * ctx: { harness, root, home, dataDir, ws, bot, chat, turn, requests }. bot/chat are live Workspace records.
 * turn(prompt, decide) resolves to { text, run, requests } or throws on a failed turn/decision.
 * decide sees EVERY inference request: { model, messages, tools: [{ name, parameters, description }], body }.
 * `body` is the complete incoming Chat Completions payload; names and tool call IDs are unchanged.
 * Return { name, arguments: {...} } or { text }. ctx.requests spans all turns; result.requests only this turn.
 * options.next: ({ dataDir, bridge, env }) => the Botkins harness's Next engine, to run "botkins" on it.
 */
export async function withRuntime(harness, callback, { additionalHarnesses = [], next = null } = {}) {
  assert.ok(["copilot", "pi", "omp", "botkins"].includes(harness), "Unknown parity harness: " + harness);
  assert.ok(!inUse, "Use separate test processes for concurrent parity fixtures");
  const saved = { ...process.env };
  const resolvedBinaries = new Map();
  for (const id of [harness, ...additionalHarnesses]) {
    resolvedBinaries.set(id, await requireHarnessBinary(id, saved));
  }
  const root = mkdtempSync(join(tmpdir(), "bk-parity-"));
  const home = join(root, "home"), dataDir = join(root, "data"), temp = join(root, "tmp");
  const requests = [];
  let active, ws, providers, server, failure;
  // Inference that belongs to no scripted turn (a detached child, a late-result turn) goes here.
  const ctx = { background: null };
  const bridge = new ToolBridge();
  inUse = true;
  try {
    for (const dir of [home, temp]) mkdirSync(dir, { mode: 0o700 });
    const env = {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"), APPDATA: home, LOCALAPPDATA: home, TMPDIR: temp, TEMP: temp, TMP: temp,
      PATH: saved.PATH, BOTKINS_DATA_DIR: dataDir, COPILOT_HOME: join(home, "copilot"), COPILOT_DISABLE_KEYTAR: "1",
      BOTKINS_COPILOT_RUNTIME: "stdio", DO_NOT_TRACK: "1", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost,127.0.0.1,::1",
      ...(saved.SystemRoot && { SystemRoot: saved.SystemRoot }),
    };
    // cliEnv uses the host login shell, and OMP derives its config path relative to the host's HOME.
    for (const key of Object.keys(saved)) delete process.env[key];
    Object.assign(process.env, env);

    server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }, { id: altModel }] }));
        return;
      }
      try {
        assert.equal(req.method + " " + req.url, "POST /v1/chat/completions");
        let json = "";
        for await (const part of req) json += part;
        const body = JSON.parse(json);
        const request = { model: body.model, messages: body.messages, tools: (body.tools ?? []).map(t => t.function), body };
        requests.push(request);
        if (failure) throw failure;
        assert.ok([model, altModel].includes(request.model), "unexpected model " + request.model);
        assert.ok(Array.isArray(request.messages), "No Chat Completions messages");
        const aside = ctx.background ? await ctx.background(request) : undefined;
        if (aside) { stream(res, requests.length, aside); return; }
        assert.ok(active, "Inference outside a scripted turn");
        assert.ok(requests.length - active.start <= 64, "Script did not finish after 64 model requests");
        const decision = await active.decide(request);
        if (typeof decision?.name === "string") {
          assert.ok(request.tools.some(t => t.name === decision.name), "Model called an unoffered tool: " + decision.name);
          assert.ok(decision.arguments && typeof decision.arguments === "object" && !Array.isArray(decision.arguments), "Expected tool arguments object");
        } else assert.equal(typeof decision?.text, "string", "Expected {text} or {name, arguments}");
        stream(res, requests.length, decision);
      } catch (error) {
        failure ??= error;
        // End the real turn without triggering SDK retries; rethrow the original test failure at its boundary.
        stream(res, requests.length, { text: "Parity fixture stopped." });
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    Object.assign(env, { COPILOT_DEBUG_GITHUB_API_URL: origin, COPILOT_API_URL: origin });
    const owner = new KeyedProvider({ id: "openai-api", dataDir: join(dataDir, "keyed"), vault: () => null });
    owner.configure({ baseUrl: origin + "/v1", api: "completions", models: [{ id: model, contextWindow: 200000, maxOutput: 4096 }, { id: altModel, contextWindow: 200000, maxOutput: 4096 }] });
    const runners = [harness, ...additionalHarnesses].map(id => id === "copilot" ? new CopilotProvider({
      baseDirectory: env.COPILOT_HOME, userHome: home, workingDirectory: home, keepWarmMs: 30 * 60 * 1000,
      github: () => ({ useLoggedInUser: false }),
      sdk: { CopilotClient, RuntimeConnection: { forSpawnedStdio: opts => RuntimeConnection.forSpawnedStdio({ ...opts, env }) } },
    }) : id === "botkins" ? new BotkinsHarnessProvider({ dataDir: join(dataDir, id), env,
      // `next({ dataDir, bridge, env })` gives the Next engine: every session then runs on it.
      ...(next && { engine: () => "next", next: next({ dataDir: join(dataDir, id), bridge, env }) }) }) : new (id === "omp" ? OmpProvider : PiProvider)({
      dataDir: join(dataDir, id), bridge, env, binary: resolvedBinaries.get(id),
    }));
    providers = new Providers([owner, ...runners]);
    ws = new Workspace(dataDir, providers, () => {}, { bridge });
    Object.assign(ws.state.settings, { harness, harnessPicked: true, providers: { "openai-api": { enabled: true }, copilot: { enabled: false } },
      model: { provider: owner.id, model } });
    const bot = ws.bot("pip"), chat = ws.chat(ws.createChat(bot.id));
    const turn = async (prompt, decide, options = {}, targetChat = chat) => {
      assert.ok(!active, "Await the previous turn before starting another");
      const start = requests.length;
      active = { start, decide };
      try {
        await bounded(ws.send(targetChat.id, prompt, options), 120000, harness + " turn");
        if (failure) throw failure;
        const run = ws.state.runs.find(r => r.chatId === targetChat.id);
        assert.equal(run?.status, "Completed", run?.detail);
        assert.equal(run.model?.harness ?? targetChat.sessionProvider, ws.state.settings.harness);
        assert.ok(requests.length > start, "No inference request reached the loopback model");
        return { text: targetChat.messages.at(-1)?.text, run, requests: requests.slice(start) };
      } finally {
        active = null;
      }
    };
    Object.assign(ctx, { harness, ws, bot, chat, turn, requests, root, home, dataDir, providers, bridge, altModel: owner.id + "/" + altModel,
      // A test that opens the data folder again (a restart) hands the new Workspace over for teardown.
      adopt: (next) => { ws = next; ctx.ws = next; } });
    const result = await bounded(callback(ctx), Number(process.env.PARITY_FIXTURE_MS) || 300000, harness + " fixture");
    if (failure) throw failure;
    return result;
  } finally {
    try {
      if (ws) {
        ws.closing = true;
        // A timed-out turn can still have a permission request open or be waiting for its model.
        for (const id of ws.active.keys()) void ws.stop(id).catch(error => { failure ??= error; });
        ws.interactions.cancel(undefined, { detached: true, keep: true });
        ws.mcpApps.close();
        ws.connects.close();
        ws.reactionTurns?.close();
        ws.hostDispatch.close();
        ws.nodeHost.close();
        ws.flushSave();
      }
      await bounded(Promise.all([providers?.stop(), ws?.harness.stop(), bridge.stop(),
        ...Array.from(ws?.active.values() ?? [], task => task.done)]), 15000, harness + " teardown");
      ws?.sqlite?.close();
    } finally {
      server?.closeAllConnections();
      server?.close();
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, saved);
      inUse = false;
      rmSync(root, { recursive: true, force: true });
    }
  }
}
