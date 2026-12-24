import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  accessSync, closeSync, constants, createReadStream, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { loadavg } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { FRAMES, MODEL, TOOL_TURN_ID, paritySignature, prompt, reply, startFixture } from "./fixture.mjs";
import { BenchError, buildMacTools, isolatedEnv, privateArtifact, requireBench, roleCommand, sandboxProfile, versionOf } from "./macos.mjs";
import { measure, p95, pairedDeltas, sampler, summarize } from "./metrics.mjs";
import {
  confirmsLinkListener, controlArgs, engineBinDir, hasHarnessEngine, inspectRelease, isReleaseHost, jsMethods,
  openReleasePairing, releaseLinkPort, releaseRoleBirths, releaseRoles, releaseVersion, requireMethodParity, requireQuiet, runArgs,
} from "./release.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../..");
const script = join(here, "run.mjs");
const jsHost = join(repo, "rust/tests/parity/js-host.mjs");
const readyMs = 30_000, turnMs = 45_000;
const provider = "openai-api";
const knobs = {
  runs: [2, 1, 8], "idle-ms": [60_000, 1_000, 300_000], "warm-turns": [20, 1, 100],
  workers: [4, 2, 8], waves: [5, 1, 25], "soak-turns": [60, 2, 300],
  "soak-period-ms": [10_000, 1_500, 60_000], "sample-ms": [1_000, 250, 5_000],
};
const usage = `Usage:
  node rust/tests/integration_astra/bench/run.mjs --js-smoke
  node rust/tests/integration_astra/bench/run.mjs --js-only --next-engine /path/to/pinned/opencode [workload options]
  node rust/tests/integration_astra/bench/run.mjs --compare \\
    --rust-bin /path/to/target/release/botkins-host --rust-revision <commit SHA> \\
    --next-engine /path/to/pinned/opencode [--verify] [workload options]

Workload options: ${Object.entries(knobs).map(([name, [value]]) => `--${name} ${value}`).join(", ")} (defaults).`;

function options(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      help: { type: "boolean" }, "js-smoke": { type: "boolean" }, "js-only": { type: "boolean" }, compare: { type: "boolean" },
      verify: { type: "boolean" },
      ...Object.fromEntries(["rust-bin", "rust-revision", "next-engine", ...Object.keys(knobs)].map(name => [name, { type: "string" }])),
    } }));
  } catch {
    throw new BenchError("Invalid benchmark arguments; see --help.");
  }
  if (values.help) return { help: true };
  requireBench(!values.verify || values.compare, "--verify requires --compare and produces no performance results.");
  requireBench([values.compare, values["js-smoke"], values["js-only"]].filter(Boolean).length === 1,
    "Choose --js-smoke, --js-only or --compare.");
  if (values["js-smoke"]) {
    requireBench(Object.keys(values).length === 1, "--js-smoke does not accept comparison inputs or workload options.");
    return { smoke: true };
  }
  const rust = values["rust-bin"], revision = values["rust-revision"], engine = values["next-engine"];
  if (values.compare) {
    requireBench(rust && engine && /^[0-9a-f]{40}$/.test(revision ?? ""),
      "--compare requires a release --rust-bin, an explicit --rust-revision SHA, and a local --next-engine.");
  } else {
    requireBench(engine && rust === undefined && revision === undefined, "--js-only requires a local --next-engine and no Rust inputs.");
  }
  const workload = Object.fromEntries(Object.entries(knobs).map(([name, [fallback, lo, hi]]) => {
    const raw = values[name], n = raw === undefined ? fallback : Number(raw);
    requireBench((raw === undefined || /^\d+$/.test(raw)) && n >= lo && n <= hi, `--${name} must be ${lo} to ${hi}.`);
    return [name, n];
  }));
  return { rust, revision, engine, workload, verify: values.verify };
}

function nativeBinary(input, release = false) {
  const path = resolve(input);
  if (release) requireBench(isReleaseHost(path), "--rust-bin must be Cargo release/botkins-host, not a debug host or the botkinsd trial.");
  requireBench(!privateArtifact(path), "Choose explicit artifacts outside apps and protected provider data.");
  let binary;
  try {
    binary = realpathSync(path);
    requireBench(!privateArtifact(binary), "Choose explicit artifacts outside apps and protected provider data.");
    if (release) requireBench(isReleaseHost(binary), "The resolved --rust-bin is not Cargo release/botkins-host.");
    accessSync(binary, constants.X_OK);
    requireBench(statSync(binary).isFile(), "An explicit artifact is not an executable file.");
    const fd = openSync(binary, "r");
    const magic = Buffer.alloc(4);
    try { readSync(fd, magic, 0, magic.length, 0); } finally { closeSync(fd); }
    requireBench(["cffaedfe", "cafebabe", "cafebabf"].includes(magic.toString("hex")),
      "Explicit artifacts must be native Mach-O executables, not scripts or stand-ins.");
  } catch (error) {
    if (error instanceof BenchError) throw error;
    throw new BenchError("An explicit benchmark executable is missing or not runnable.");
  }
  return binary;
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function provenance(env) {
  const git = (...args) => {
    const result = spawnSync("/usr/bin/git", ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo, env, encoding: "utf8", timeout: 10_000,
    });
    requireBench(result.status === 0, "Could not read the benchmark checkout revision.");
    return result.stdout.trim();
  };
  const revision = git("rev-parse", "--verify", "HEAD");
  requireBench(/^[0-9a-f]{40}$/.test(revision), "The JS checkout did not report a commit SHA.");
  return {
    revision,
    jsInputsDirty: Boolean(git("status", "--porcelain", "--", "desktop", "mobile", "rust/tests/parity")),
    rustInputsDirty: Boolean(git("status", "--porcelain", "--", "rust/crates", "rust/Cargo.toml", "rust/Cargo.lock")),
    linkInputsSha256: Object.fromEntries(await Promise.all(
      ["rust/tests/parity/lib.mjs", "rust/tests/parity/js-host.mjs", "desktop/desktop/remote/link-client.mjs"]
        .map(async file => [file, await digest(join(repo, file))]),
    )),
    harnessSha256: Object.fromEntries(await Promise.all(
      ["run.mjs", "release.mjs", "fixture.mjs", "js-transport.mjs", "macos.mjs", "macos.c", "metrics.mjs"]
        .map(async file => [file, await digest(join(here, file))]),
    )),
  };
}

async function bounded(promise, ms, message) {
  let timeout;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new BenchError(message)), ms);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

function groupSignal(pid, signal) {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
}

async function sandboxed(root, env, settings) {
  const tools = buildMacTools(root, env);
  const config = join(root, "settings.json");
  writeFileSync(config, JSON.stringify({ ...settings, root, tools }), { mode: 0o600 });
  const profile = sandboxProfile(root, repo, [settings.rust, settings.engine].filter(Boolean));
  const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/env", `DYLD_INSERT_LIBRARIES=${tools.bind}`,
    process.execPath, script, "--worker", config], { env, cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const chunks = [];
  let bytes = 0, interrupted = false;
  const stop = () => { interrupted = true; groupSignal(child.pid, "SIGTERM"); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.stdout.on("data", chunk => {
    bytes += chunk.length;
    if (bytes <= 64 * 1024 * 1024) chunks.push(chunk);
    else groupSignal(child.pid, "SIGKILL");
  });
  try {
    const [exit] = await once(child, "close");
    requireBench(!interrupted, "Benchmark interrupted; no comparison was published.");
    let response;
    try { response = JSON.parse(Buffer.concat(chunks).toString()); } catch {
      throw new BenchError("The isolated benchmark did not return a result; no comparison was published.");
    }
    requireBench(exit === 0 && response.result, response.error ?? "The isolated benchmark failed.");
    return response.result;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    groupSignal(child.pid, "SIGKILL");
  }
}

async function confirmBindGuard() {
  const server = createServer();
  try {
    server.listen(0, "0.0.0.0");
    await once(server, "listening");
    requireBench(server.address().address === "127.0.0.1", "The loopback binding guard did not load.");
  } finally {
    server.close();
  }
}

function stageEngine(root, kind, engine, version) {
  const dir = engineBinDir(root, kind, version);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  symlinkSync(engine, join(dir, "opencode"));
}

function launch(kind, root, { rust, tools }) {
  const env = {
    ...isolatedEnv(root), DYLD_INSERT_LIBRARIES: tools.bind, BOTKINS_LOG: "warn",
    BOTKINS_RESOURCES: join(repo, "desktop"),
    BOTKINS_FOLDERS_HOME: join(root, "home"),
    BOTKINS_PROVIDERS: "openai-api,botkins",
  };
  const ctl = (...args) => {
    const result = spawnSync(rust, controlArgs(root, ...args), {
      cwd: root, env, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    if (args[1] === "setPhoneLink" && result.status !== 0) {
      if (result.stderr?.includes("Phone access is still opening.")) return null;
      throw new BenchError(`Enabling the isolated Link failed (${result.error?.code ?? result.status ?? "signal"}).`);
    }
    if (result.status !== 0) return null;
    if (args[0] === "stop") return true;
    try { return JSON.parse(result.stdout); } catch {
      throw new BenchError(`The release botkins-host ${args[0]} response was not JSON.`);
    }
  };
  const child = kind === "js"
    ? spawn(process.execPath, ["--import", join(here, "js-transport.mjs"), jsHost, root], {
      cwd: root, env, stdio: ["pipe", "pipe", "ignore"],
    })
    : spawn(rust, runArgs(root), { cwd: root, env: { ...env, BK_BENCH_ROLE_ROOT: root, BK_BENCH_ROLE_EXE: rust }, stdio: ["pipe", "ignore", "ignore"] });
  const closed = new Promise(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  // An early exit may also break the JS launcher's shutdown pipe.
  child.stdin?.on("error", () => {});

  async function jsReply(what, request) {
    const reader = createInterface({ input: child.stdout });
    try {
      const reply = Promise.race([once(reader, "line"), closed.then(() => [])]);
      if (request) child.stdin.write(`${JSON.stringify(request)}\n`);
      const [line] = await bounded(reply, readyMs, `The JavaScript host did not report ${what}.`);
      requireBench(line, `The JavaScript host exited before reporting ${what}; check the checkout's existing dependencies.`);
      try { return JSON.parse(line); } catch { throw new BenchError(`The JavaScript ${what} response was invalid.`); }
    } finally {
      reader.close();
      child.stdout.resume();
    }
  }

  async function ready() {
    if (kind === "js") return jsReply("Link readiness");
    const end = performance.now() + readyMs;
    while (performance.now() < end && child.pid && child.exitCode === null && child.signalCode === null) {
      // js-host reports its port and pairing URL after enabling the Link. Match
      // that endpoint here, before inspecting the process tree or method list.
      const link = ctl("call", "phoneLink", "[]");
      if (link) {
        const port = releaseLinkPort(ctl, link);
        if (port !== null) return { port, url: openReleasePairing(ctl) };
      }
      await sleep(25);
    }
    throw new BenchError("The strict release botkins-host did not expose a ready Link. A workspace with missing features cannot run in a comparison.");
  }

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      if (kind === "js") child.stdin.end();
      else if (!ctl("stop")) child.kill("SIGTERM");
    }
    try {
      return await bounded(closed, 7_000, "A benchmark host did not stop cleanly.");
    } catch (error) {
      child.kill("SIGKILL");
      await closed;
      throw error;
    }
  }
  return {
    pid: child.pid, ready, stop,
    async methods() {
      if (kind === "rust") {
        const methods = inspectRelease(ctl, root);
        requireBench(methods, "The release workspace and harness were not ready at pairing.");
        return methods;
      }
      const response = await jsReply("handlers inventory", { id: 1, do: "handlers" });
      return jsMethods(response?.id === 1 && !response.error ? response.value : null);
    },
  };
}

function measureRolePids(snapshot, supervisor, binary, root) {
  requireBench(snapshot.complete && snapshot.processes[0]?.pid === supervisor,
    "Could not read the release supervisor's process tree.");
  const pids = snapshot.processes.filter(process => process.parent === supervisor).map(process => process.pid);
  requireBench(pids.length > 0, "The release supervisor has no measured child processes.");
  const commands = pids.map(pid => `${pid} ${roleCommand(root, supervisor, pid) ?? ""}`);
  return releaseRoles(commands.join("\n"), snapshot, supervisor, binary, root);
}

function confirmLocalListener({ port, linkPid }, snapshot) {
  const pids = snapshot.processes.map(process => process.pid);
  requireBench(Number.isInteger(port) && port > 0 && port <= 65535 &&
    snapshot.complete && pids.length && (!linkPid || pids.includes(linkPid)), "The host did not report a usable Link listener.");
  const { DYLD_INSERT_LIBRARIES: _bind, ...env } = process.env;
  const listener = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", pids.join(","), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], {
    env, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"],
  });
  requireBench(listener.status === 0 && confirmsLinkListener(listener.stdout, port, linkPid),
    "Could not verify a loopback-only Link listener.");
}

async function call(phone, method, ...args) {
  return bounded(phone.client.call(method, ...args), turnMs, `Link ${method} timed out.`).catch(error => {
    if (error instanceof BenchError) throw error;
    throw new BenchError(`Link ${method} failed on the isolated phone.`);
  });
}

async function createBot(phone) {
  const name = "Benchmark bot";
  await call(phone, "addBot", { name, role: "Assistant", instructions: "Follow the user's instructions." });
  return phone.until(() => phone.parts.bots.find(bot => bot.name === name)?.id, "the synthetic bot");
}

async function checkFixtureModel(phone, fixture) {
  await call(phone, "providerConfigure", provider, {
    name: "Benchmark fixture", api: "completions", baseUrl: fixture.baseUrl,
  });
  const models = await call(phone, "models");
  requireBench(fixture.modelLists > 0 && models?.some?.(row => row.id === MODEL && row.available === true && row.provider === provider),
    "The host did not discover the model through the loopback fixture.");
}

async function openChats(phone, bot, count) {
  const chats = [];
  for (let i = 0; i < count; i++) {
    const chat = await call(phone, "createChat", bot);
    requireBench(typeof chat === "string" && !chats.includes(chat), "The phone could not open distinct benchmark chats.");
    await call(phone, "renameChat", chat, `Benchmark chat ${i + 1}`);
    chats.push(chat);
  }
  phone.client.watch(chats);
  await phone.until(() => chats.every(chat => Array.isArray(phone.parts[`chat:${chat}`]?.messages)), "the benchmark chat pages");
  return chats;
}

async function play(phone, fixture, phase, chat, chatIndex, id, readPath, sampleFirstText) {
  const turn = fixture.expect(id, phase, chatIndex);
  const run = () => phone.parts.runs?.find(row => row.chatId === chat);
  const previous = run()?.id;
  const expected = reply(id);
  const began = performance.now();
  let firstTextMs = null;
  let approved;
  const observe = phone.until(async () => {
    const ask = phone.parts.live?.requests?.find(request => request.chatId === chat);
    if (ask) {
      if (approved && approved === ask.id) return false;
      if (id !== TOOL_TURN_ID || approved || !ask.id || ask.kind !== "permission" || ask.remember !== "reads of this path" ||
        ask.group || ![readPath, basename(readPath)].includes(ask.label) || ask.preview !== ask.label || turn.requests !== 1) {
        return { complete: false, category: `unexpected permission (read ${ask.remember === "reads of this path"}, label ${ask.label === readPath}, preview ${ask.preview === readPath})` };
      }
      approved = ask.id;
      try { await call(phone, "respond", ask.id, { action: "approve" }); }
      catch { return { complete: false, category: "fixture read permission failed" }; }
      return false;
    }
    const current = run();
    const working = phone.parts[`run:${chat}`] ?? current;
    const live = phone.parts[`text:${chat}`]?.stream ?? phone.parts.live?.streams?.[chat];
    if (working?.id !== previous && working?.status === "Working" &&
      typeof live === "string" && live.trim() && expected.startsWith(live.trim()) &&
      live.trim() !== expected && firstTextMs === null) {
      firstTextMs = performance.now() - began;
      // A quick answer may finish between two timer ticks. Record the first
      // turn's working set only after stopping the first-text clock.
      if (id === 0) sampleFirstText();
    }
    if (!current || current.id === previous || current.status === "Working") return false;
    const page = phone.parts[`chat:${chat}`];
    if (current.status !== "Completed") return { complete: false, category: "run ended without completing" };
    const final = page?.messages?.findLast(message => message.role === "assistant" &&
      !message.interim && message.runId === current.id);
    const details = page?.runs?.find(row => row.id === current.id);
    return final && details && {
      complete: final.text?.trim() === expected,
      expectedHarness: ["botkins", "next"].includes(details.model?.harness),
      completedMs: performance.now() - began,
    };
  }, "a scripted streamed reply", turnMs).catch(() => {
    throw new BenchError(`Turn ${id} timed out after ${turn.requests} requests and ${turn.frames} text frames (${fixture.rejection ?? "no rejection"}).`);
  });
  const [observed] = await Promise.all([observe, call(phone, "send", chat, prompt(id), { clientMessageId: `bench-${id}` })]);
  requireBench(observed.complete,
    `Turn ${id} failed (${fixture.rejection ?? observed.category ?? "reply mismatch"}, ${turn.requests} requests, ${fixture.invalid} rejected).`);
  requireBench(observed.expectedHarness && firstTextMs !== null && turn.requests === (id === TOOL_TURN_ID ? 2 : 1) && turn.frames === FRAMES,
    "A Link turn did not prove real streamed fixture work.");
  phase.turns.push({ id, firstTextMs, completedMs: observed.completedMs, requests: turn.requests, frames: turn.frames, proof: turn.proof });
}

async function lane(kind, settings, sequence, pairPhone, engineVersion, checkMethods) {
  const { root, engine, workload, smoke, tools } = settings;
  const directory = join(root, `${kind}-${sequence}`);
  mkdirSync(directory, { mode: 0o700 });
  const folder = join(directory, "home", "project");
  const readFile = { path: join(folder, "sample.txt"), contents: settings.canary ?? `bkbench-read-fixture-${randomBytes(16).toString("hex")}` };
  if (!smoke) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(readFile.path, readFile.contents + "\n", { flag: "wx", mode: 0o600 });
  }
  const fixture = await startFixture(smoke ? {} : { readFile });
  const fetcher = globalThis.fetch;
  let phone, host, clean = false;
  try {
    if (!smoke) stageEngine(directory, kind, engine, engineVersion);
    const initial = { atMs: 0, load1: loadavg()[0], complete: true, processes: [] };
    if (settings.rust && !settings.verify) requireQuiet(initial.load1);
    const start = performance.now();
    host = launch(kind, directory, settings);
    const snapshotTree = sampler(tools.sample, host.pid, engine, start);
    const sample = () => ({ ...snapshotTree(), load1: loadavg()[0] });
    const sampleMs = workload?.["sample-ms"] ?? 1_000;
    let hostReadyMs, linkReadyMs, startupProbeMs, opened, births;
    const startup = await measure(sample, sampleMs, async () => {
      opened = await host.ready();
      const readyAt = performance.now();
      hostReadyMs = readyAt - start;
      const snapshot = sample();
      if (kind === "rust") {
        opened.roles = measureRolePids(snapshot, host.pid, settings.rust, directory);
        opened.linkPid = opened.roles.link;
        births = releaseRoleBirths(snapshot, host.pid, opened.roles);
        requireBench(births, "Workspace, Link and harness were not found in the release supervisor's process tree.");
      }
      confirmLocalListener(opened, snapshot);
      globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
          Number(url.port || 80) !== opened.port) return Promise.reject(new Error("Non-fixture Link URL refused."));
        return fetcher(input, { ...init, redirect: "error" });
      };
      const pairStart = performance.now();
      startupProbeMs = pairStart - readyAt;
      phone = await bounded(pairPhone({ port: opened.port, url: opened.url, kind }, { name: "Benchmark phone", platform: "ios" }),
        readyMs, "The isolated phone did not pair and receive its first Link parts.");
      linkReadyMs = hostReadyMs + (performance.now() - pairStart);
    }, initial);
    requireBench(phone.parts.meta?.you?.kind === "owner", "The disposable Link pairing was not an owner.");
    if (smoke) {
      await openChats(phone, await createBot(phone), 1);
      await checkFixtureModel(phone, fixture);
      requireBench(!fixture.invalid, "The JS smoke made an unexpected model request.");
      clean = true;
      return { ownerPaired: true, syntheticBotCreated: true, chatPageReceived: true, fixtureModelDiscovered: true, loopbackListener: true,
        modelListRequests: fixture.modelLists,
        processSample: startup.samples.some(row => row.processes.some(process => process.pid === host.pid)) ? "available" : "unavailable" };
    }

    if (checkMethods) checkMethods(kind, await host.methods());
    await phone.until(() => phone.parts.settings, "the host settings");
    requireBench(phone.parts.settings.harness === "botkins" && ["botkins", "next"].includes(phone.parts.settings.harnessEngine),
      "The paired host did not report the Botkins harness.");
    await checkFixtureModel(phone, fixture);
    await call(phone, "setModel", "global", null, { provider, model: MODEL });
    const bot = await createBot(phone);
    await call(phone, "setBotLearning", bot, { on: false });
    const chats = await openChats(phone, bot, workload.workers);
    const project = await call(phone, "createProject", { name: "Fixture", folder });
    for (const chat of chats) {
      await call(phone, "setChatProject", chat, project, "default", folder);
      await call(phone, "setModel", "chat", chat, { provider, model: MODEL });
    }

    let id = -1;
    const phases = [];
    async function phase(name, width, work) {
      const proof = { name, width, peakRequests: 0, turns: [] };
      const { elapsedMs, samples } = await measure(sample, sampleMs, firstText => {
        const send = chat => play(phone, fixture, proof, chat, chats.indexOf(chat), ++id, readFile.path, firstText);
        return work(send, proof);
      });
      if (settings.rust && !settings.verify) for (const row of samples) requireQuiet(row.load1);
      proof.turns.sort((a, b) => a.id - b.id);
      if (kind === "rust") {
        requireBench(samples.some(row => row.complete) && samples.every(row => !row.complete ||
          isDeepStrictEqual(releaseRoleBirths(row, host.pid, opened.roles), births)),
        "The measured release tree did not retain the same workspace, Link and harness processes.");
      }
      requireBench(width === 0 || samples.some(row => kind === "rust" ? hasHarnessEngine(row, opened.roles.harness) :
        row.processes.some(process => process.engineExecutable)),
        "The measured host tree never showed the explicit OpenCode engine.");
      requireBench(!fixture.invalid && proof.peakRequests === width,
        `${name} failed (width ${proof.peakRequests}/${width}, rejected ${fixture.invalid} at ${fixture.rejection ?? "none"}).`);
      phases.push({
        ...proof, elapsedMs, samples, metrics: summarize(samples, true, proof.turns.length),
        p95FirstTextMs: p95(proof.turns.map(turn => turn.firstTextMs)),
        p95CompleteMs: p95(proof.turns.map(turn => turn.completedMs)),
      });
    }
    if (settings.rust && !settings.verify) for (const row of startup.samples) requireQuiet(row.load1);
    await phase("first-turn", 1, send => send(chats[0]));
    await phase("idle", 0, () => sleep(workload["idle-ms"]));
    await phase("first-use", 1, async send => { for (const chat of chats.slice(1)) await send(chat); });
    await phase("warm", 1, async send => { for (let i = 0; i < workload["warm-turns"]; i++) await send(chats[0]); });
    await phase("concurrent", workload.workers, async (send, proof) => {
      for (let i = 0; i < workload.waves; i++) {
        proof.peakRequests = 0;
        await Promise.all(chats.map(send));
        requireBench(proof.peakRequests === workload.workers, "A concurrent wave did not reach the fixture at full width.");
      }
    });
    await phase("soak", 1, async send => {
      const began = performance.now(), period = workload["soak-period-ms"];
      for (let i = 0; i < workload["soak-turns"]; i++) {
        await send(chats[0]);
        const left = began + (i + 1) * period - performance.now();
        requireBench(left > 0, "A soak turn missed its fixed cadence; no comparison was published.");
        await sleep(left);
      }
    });
    let proof;
    try { proof = paritySignature(phases, fixture.invalid); } catch { throw new BenchError("Real fixture parity was not proven."); }
    clean = true;
    return {
      kind, sequence, hostReadyMs, linkReadyMs, startupProbeMs,
      startup: { elapsedMs: startup.elapsedMs, samples: startup.samples, metrics: summarize(startup.samples, true) },
      modelListRequests: fixture.modelLists, proof, phases,
    };
  } catch (error) {
    throw new BenchError(`${kind}: ${message(error)}`);
  } finally {
    phone?.client.stop();
    globalThis.fetch = fetcher;
    try {
      const stopped = await host?.stop();
      requireBench(!clean || stopped, "A benchmark host did not stop cleanly.");
    } finally {
      await fixture?.close();
    }
  }
}

async function worker(settings) {
  await confirmBindGuard();
  const { phone: pairPhone } = await import("../../parity/lib.mjs");
  if (settings.smoke) return { mode: "js-smoke", comparison: false, ...await lane("js", settings, 0, pairPhone) };
  const { ENGINE } = await import("../../../../desktop/desktop/providers/botkins/default/install.mjs");
  const env = isolatedEnv(settings.root);
  const versions = {
    ...(settings.rust && { rust: releaseVersion(spawnSync(settings.rust, ["--version"], {
      cwd: settings.root, env: { ...env, DYLD_PRINT_LIBRARIES: "1", DYLD_INSERT_LIBRARIES: settings.tools.bind },
      encoding: "utf8", timeout: 15_000, maxBuffer: 128 * 1024,
    }), settings.tools.bind) }),
    engine: versionOf(settings.engine, settings.root, env),
  };
  requireBench(versions.engine === ENGINE.version, "The explicit OpenCode engine does not match the JavaScript host's pinned version.");
  if (!settings.rust) {
    const runs = [];
    for (let i = 1; i <= settings.workload.runs; i++) runs.push(await lane("js", settings, i, pairPhone, versions.engine));
    return { mode: "js-only", comparison: false, versions, workload: settings.workload, runs };
  }
  const pairs = [];
  for (let sequence = 1; sequence <= settings.workload.runs; sequence++) {
    const order = sequence % 2 ? ["rust", "js"] : ["js", "rust"];
    const methods = {};
    const checkMethods = (kind, names) => {
      methods[kind] = names;
      if (methods.js && methods.rust) requireMethodParity(methods.js, methods.rust);
    };
    const pair = { ...settings, canary: `bkbench-read-fixture-${randomBytes(16).toString("hex")}` };
    const first = await lane(order[0], pair, sequence, pairPhone, versions.engine, checkMethods);
    const second = await lane(order[1], pair, sequence, pairPhone, versions.engine, checkMethods);
    requireBench(methods.js && methods.rust, "Both hosts must report their live method inventories.");
    requireBench(isDeepStrictEqual(first.proof, second.proof), "Both hosts did not prove the same real fixture workload.");
    if (settings.verify) {
      pairs.push({ sequence, order, equivalent: true });
      continue;
    }
    const [js, rust] = first.kind === "js" ? [first, second] : [second, first];
    pairs.push({ sequence, order, runs: [first, second], deltas: pairedDeltas(js.phases, rust.phases) });
  }
  return { mode: settings.verify ? "verify" : "compare", comparison: !settings.verify, versions, workload: settings.workload, pairs };
}

async function main(args) {
  const settings = options(args);
  if (settings.help) return void console.log(usage);
  requireBench(process.platform === "darwin" && Number(process.versions.node.split(".")[0]) === 24,
    "This benchmark requires Node 24 on macOS.");
  if (!settings.smoke) {
    if (settings.rust) settings.rust = nativeBinary(settings.rust, true);
    settings.engine = nativeBinary(settings.engine);
  }
  if (settings.rust && !settings.verify) requireQuiet(loadavg()[0]);
  const root = mkdtempSync("/private/tmp/bk-ab-");
  try {
    const env = isolatedEnv(root);
    const checkout = await provenance(env);
    const hashes = settings.smoke ? null : { rust: settings.rust && await digest(settings.rust), engine: await digest(settings.engine) };
    const startedAt = new Date().toISOString();
    const result = await sandboxed(root, env, settings);
    if (hashes) {
      requireBench((!settings.rust || hashes.rust === await digest(settings.rust)) && hashes.engine === await digest(settings.engine),
        "A benchmark binary changed during the run; no comparison was published.");
    }
    requireBench(isDeepStrictEqual(checkout, await provenance(env)), "Benchmark checkout metadata changed during the run.");
    console.log(JSON.stringify({
      schema: 2, startedAt, platform: process.platform, arch: process.arch, node: process.version, checkout,
      ...(hashes && { artifacts: {
        ...(settings.rust && { rust: { revision: settings.revision, profile: "Cargo release (operator supplied)", sha256: hashes.rust } }),
        engine: { sha256: hashes.engine },
      } }),
      ...result,
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const message = error => error instanceof BenchError ? error.message : "The benchmark failed; no comparison was published.";
if (process.argv[2] === "--worker") {
  try {
    const result = await worker(JSON.parse(readFileSync(process.argv[3], "utf8")));
    console.log(JSON.stringify({ result }));
  } catch (error) {
    console.log(JSON.stringify({ error: message(error) }));
    process.exitCode = 1;
  }
} else {
  try { await main(process.argv.slice(2)); } catch (error) {
    console.error(`bench: ${message(error)}`);
    process.exitCode = 1;
  }
}
