// The phone app's own client (mobile/src/link, as it is in this checkout) with the whole Rust host:
// every process of it, the real engine's place taken by a scripted model where a bot has to answer.
//
//   cd mobile && npm ci --ignore-scripts      its small crypto packages
//   node --test tests/link/phone-app.test.mjs
//
// BOTKINS_PHONE_APP names the folder of another version of the app, such as the one people have now.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { startRelay } from "./local-relay.mjs";
import { startRust } from "../parity/lib.mjs";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";

const options = { streamAppends: true, separateThinking: true, lightSteps: true, runStepDeltas: true, runSummaryDeltas: true, chatSummaryDeltas: true, chatPageDeltas: true };
const repo = resolve(import.meta.dirname, "../../..");
const mobile = process.env.BOTKINS_PHONE_APP || join(repo, "mobile");

/** The client's TypeScript, compiled as the app compiles it. Its battery ledger is the app's own, and nothing here. */
async function phoneClient() {
  assert.ok(existsSync(join(mobile, "node_modules/@noble/curves")), "Run `npm ci --ignore-scripts` in mobile/ first.");
  const { build } = createRequire(join(repo, "desktop/package.json"))("esbuild");
  const transports = process.env.BOTKINS_PHONE_APP ? "" : 'export { isRelayHost, relayFetch } from "./relay"; export { streamFetch } from "./stream";';
  const result = await build({
    stdin: { contents: 'export { LinkClient, pair } from "./client"; export { parsePairingUrl } from "./pairing";' + transports, resolveDir: join(mobile, "src/link"), loader: "ts" },
    plugins: [{
      name: "no-ledger",
      setup(b) {
        b.onResolve({ filter: /^\.\.\/state\/ledger$/ }, () => ({ path: "ledger", namespace: "none" }));
        b.onLoad({ filter: /.*/, namespace: "none" }, () => ({ contents: "export const trackResource = () => ({ bump() {}, fail() {}, release() {} }); export function count() {} export const measure = (_, work) => work();" }));
      },
    }],
    tsconfigRaw: {}, bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022", mainFields: ["module", "main"], conditions: ["import", "default"], nodePaths: [join(mobile, "node_modules")],
  });
  const folder = mkdtempSync(join(tmpdir(), "bk-phone-app-"));
  try {
    writeFileSync(join(folder, "client.mjs"), result.outputFiles[0].text);
    return await import(join(folder, "client.mjs"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const freePort = () => new Promise((done) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});
const until = async (check, what, ms = 30000) => {
  for (const end = Date.now() + ms; ; await sleep(20)) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
  }
};

/** A phone as the app is one: it asks for changes in small steps, and applies nothing by itself. */
function phone({ LinkClient }, pairing) {
  const parts = {}, states = [], texts = {};
  const client = new LinkClient(pairing, {
    fetch, ...options,
    onParts(next) {
      Object.assign(parts, next);
      for (const [name, value] of Object.entries(next)) if (name.startsWith("text:") && value?.stream) (texts[name.slice(5)] ??= []).push(value.stream);
    },
    onState: (state) => void states.push(state),
  });
  client.start();
  return { client, parts, states, texts };
}

test("the phone app's client: pairs, follows a reply, approves, uploads, and comes back after a crash and a restart", { timeout: 300000 }, async (t) => {
  const app = await phoneClient();
  const model = await startModel((text, body) => {
    if (/reply with the title/i.test(text)) return "A chat";
    const done = resultOf(body);
    if (done !== null) return "It said " + done.trim().split("\n")[0] + ".";
    if (/run it/i.test(text)) return { tools: [{ name: body.tools.find((tool) => /shell$/.test(tool.function.name)).function.name, arguments: { command: "echo from-the-shell", description: "Say something" } }] };
    return { text: "One word after the other, so that the phone sees it grow. ".repeat(4), pace: 25 };
  });
  t.after(() => model.close());
  // A port of its own, as a computer has: the phone looks for it there again.
  const port = await freePort();
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "bk-rs-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  let host = await startRust({ folder, port });
  t.after(() => host.stop());

  const target = { ...app.parsePairingUrl(host.url), hosts: ["127.0.0.1:" + host.port] };
  const pairing = await app.pair(fetch, target, { name: "The phone app", platform: "ios" });
  await assert.rejects(app.pair(fetch, target, { name: "Another", platform: "ios" }), (error) => error.code === "closed" || error.code === "code", "a code is good once");
  let { client, parts, states, texts } = phone(app, pairing);
  t.after(() => client.stop());
  await until(() => parts.meta && parts.bots && parts.live, "the first parts");
  assert.equal(parts.meta.serverId, pairing.serverId);

  await client.call("providerConfigure", "openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192, efforts: ["low"] }] });
  await client.call("setModel", "global", null, { provider: "openai-api", model: MODEL });
  await client.call("addBot", { name: "Ada", role: "Answers", instructions: "Answer.", color: "blue" });
  const bot = await until(() => parts.bots.find((one) => one.name === "Ada"), "the bot");
  const chat = await client.call("createChat", bot.id);
  client.watch([chat]);
  const said = async () => (await client.call("link.messages", chat, 1e6, 100)).messages;
  const ended = (count) => until(async () => (await said()).filter((message) => message.role === "assistant").length >= count && !(chat in (parts.live.streams ?? {})), "reply " + count, 60000);

  // A reply comes as it is written: each text is the one before it and more.
  await client.call("send", chat, "Hello", { clientMessageId: "m1" });
  await ended(1);
  const pieces = texts[chat] ?? [];
  assert.ok(pieces.length > 3, "it came in " + pieces.length + " pieces");
  pieces.reduce((before, now) => (assert.ok(now.startsWith(before) || before.startsWith(now), "in order"), now));
  assert.equal((await said())[0].clientMessageId, "m1", "the app knows its own bubble again");

  // The bot asks before it runs a command, and the answer comes from here.
  await client.call("send", chat, "Run it");
  const request = await until(() => parts.live.requests?.find((one) => one.chatId === chat), "the question");
  assert.equal(request.kind, "permission");
  await client.call("respond", request.id, { action: "approve", reviewed: true });
  await ended(2);
  assert.match((await said()).at(-1).text, /from-the-shell/);

  // A file goes up in parts, and is the same on the computer.
  const bytes = Buffer.from(Array.from({ length: 700000 }, (_, at) => (at * 31) & 255));
  const sent = await client.uploadFile({ name: "photo.bin", size: bytes.length, uploadId: randomUUID(), read: async (offset, count) => bytes.subarray(offset, offset + count), encode: (part) => Buffer.from(part).toString("base64") });
  assert.equal(sent.size, bytes.length);
  assert.ok(readFileSync(sent.path).equals(bytes), "every byte arrived");

  // The process at the network's edge dies, and the one of the harness. The phone stays paired and goes on.
  for (const role of ["link", "harness"]) {
    const pid = host.pid(role);
    assert.ok(pid, "the " + role + " has a process of its own");
    process.kill(pid, "SIGKILL");
    await until(() => host.pid(role) && host.pid(role) !== pid, "a new " + role);
  }
  await until(() => client.call("link.messages", chat, 1e6, 100).then(() => true, () => false), "an answer after the crash");
  await client.call("send", chat, "Are you there?", { clientMessageId: "m2" });
  await ended(3);
  assert.equal(states.includes("revoked"), false);

  // The whole host stops and starts again: the app opens with what it saved, and finds its chat.
  client.stop();
  await host.stop();
  host = await startRust({ folder, port });
  ({ client, parts, states, texts } = phone(app, pairing));
  await until(() => parts.chats?.some((one) => one.id === chat), "the chat after a restart");
  assert.deepEqual((await said()).filter((message) => message.role === "user").map((message) => message.text), ["Hello", "Run it", "Allow once", "Are you there?"]);
});

const wireLimit = 8 * 1024 * 1024;

// Import only synthetic workspace data, through the host's normal migration path.
function largeWorkspace(giant) {
  const bots = [{ id: "bot", name: "Bot", color: "blue", instructions: "Test" }];
  const chats = Array.from({ length: giant ? 1 : 2000 }, (_, i) => ({
    id: "chat-" + i, botId: "bot", time: i + 1, title: "Chat " + i + " · " + "topic ".repeat(i % 100),
    messages: [{ role: "user", time: i + 1, text: "example ".repeat(20) }],
  }));
  const tasks = Array.from({ length: giant ? 1 : 800 }, (_, i) => ({
    id: "task-" + i, title: "Task " + i, kind: i % 12 === 11 ? "epic" : "task", botId: null, createdBy: "person",
    status: ["later", "ready", "blocked", "review", "done", "archived"][i % 6], priority: ["normal", "high", "low", "urgent"][i % 4],
    createdAt: i + 1, updatedAt: i + 2, dependsOn: i % 7 ? ["task-" + (i - 1)] : [],
    body: ("Body " + i + " 🌱 ").repeat(200 + i % 100), history: [{ from: "later", to: "ready", at: i + 2, by: "owner" }],
    updates: [{ id: "update-" + i, kind: "update", by: "owner", text: "note\n".repeat(250) }],
    result: giant ? "🌱".repeat(wireLimit / 4 + 1) : "result ".repeat(300), stageResults: { build: "line \"quoted\" ".repeat(100) },
  }));
  return { bots, chats, tasks };
}

// Count the sealed bytes the phone actually receives. A pushed piece includes its counter.
// The relay adds a further 15 bytes to an RPC answer.
function measured(fetcher) {
  const sizes = [], statuses = [];
  const send = async (url, init) => {
    if (!url.endsWith("/rpc")) return fetcher(url, init);
    const response = await fetcher(url, init.onPart ? { ...init, onPart(bytes) { sizes.push(bytes.length); init.onPart(bytes); } } : init);
    statuses.push(response.status);
    return {
      ok: response.ok, status: response.status, json: () => response.json(),
      async arrayBuffer() {
        const bytes = await response.arrayBuffer();
        sizes.push(bytes.byteLength);
        return bytes;
      },
    };
  };
  return { fetch: Object.assign(send, { supportsPush: fetcher.supportsPush, supportsStream: fetcher.supportsStream }), sizes, statuses };
}

for (const giant of [false, true]) test("bounded mobile sync over direct and relay with " + (giant ? "one oversized task" : "800 tasks and 2,000 chats"), {
  timeout: 180000, skip: !!process.env.BOTKINS_PHONE_APP,
}, async (t) => {
  const app = await phoneClient();
  const port = await freePort();
  await startRelay(t, port);
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "bk-sync-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const fixture = largeWorkspace(giant);
  mkdirSync(join(folder, "data"));
  writeFileSync(join(folder, "data/workspace.json"), JSON.stringify(fixture));
  const host = await startRust({ folder, env: { BOTKINS_RELAY_URL: "http://127.0.0.1:" + port } });
  t.after(() => host.stop());
  await until(async () => (await host.call("phoneLink")).relay?.connected, "local relay");
  const target = app.parsePairingUrl(await host.pair());
  const direct = "127.0.0.1:" + host.port;
  const relay = app.relayFetch(() => Promise.reject(new Error("direct route disabled")));
  t.after(() => relay.rest({ force: true }));
  const pairing = await app.pair(fetch, { ...target, hosts: [direct] }, { name: "Test phone", platform: "ios" });
  const local = { ...pairing, hosts: [direct] }, away = { ...pairing, hosts: target.hosts.filter(app.isRelayHost) };
  const connect = (pairing, fetcher, resume, resting = false) => {
    const wire = measured(fetcher);
    const parts = {}, states = [], batches = [];
    let firstMs;
    const start = performance.now();
    const client = new app.LinkClient(pairing, {
      ...options, resume, fetch: wire.fetch, onState: (state) => states.push(state),
      onParts(next, info) { batches.push(info); Object.assign(parts, next); },
      onSync() { firstMs ??= Math.round(performance.now() - start); },
    });
    t.after(() => client.stop());
    client.start({ resting });
    return { client, parts, states, batches, wire, first: () => firstMs };
  };
  const phones = [connect(local, app.streamFetch(fetch)), connect(away, relay)];
  await until(() => phones.every(p => p.first() !== undefined), "both first syncs", 60000);
  assert.deepEqual(phones.map(p => p.client.route), ["direct", "relay"]);
  for (const { client, parts, states, wire, first } of phones) {
    assert.deepEqual(states, ["online"]);
    assert.equal(parts.tasks.length, fixture.tasks.length);
    assert.ok(parts.chats.length >= fixture.chats.length);
    assert.ok(wire.sizes.length > 1 && wire.sizes.every(bytes => bytes + 15 < wireLimit));
    assert.ok(wire.statuses.every(status => status === 200));
    t.diagnostic(client.route + " first sync " + first() + " ms, sealed bytes " + wire.sizes.join(", "));
  }
  // Clients that don't opt in still receive the original complete array. The same
  // encrypted request through the relay must hit its real size guard on this fixture.
  const legacyRequest = { wait: 0, chatSummaries: "delta", steps: "light", appends: {}, templateVersion: 2 };
  const legacy = async (pairing, fetcher) => {
    const wire = measured(fetcher);
    const client = new app.LinkClient(pairing, { fetch: wire.fetch, onParts() {}, onState() {} });
    try {
      const news = await client.call("link.sync", legacyRequest);
      t.diagnostic("legacy sealed bytes " + wire.sizes[0]);
      assert.ok(wire.sizes[0] + 15 > wireLimit);
      return news.parts;
    } finally { client.stop(); }
  };
  const original = await legacy(local, fetch);
  await assert.rejects(legacy(away, relay), /413/);
  for (const phone of phones) {
    assert.ok(isDeepStrictEqual(phone.parts.tasks, original.tasks), "all authorized tasks match the unpaged response");
    assert.equal(phone.parts.tasks[0].result.length, fixture.tasks[0].result.length);
    phone.wire.sizes.length = 0;
  }
  const untouched = phones[1].parts.tasks[1];
  await phones[0].client.call("moveTask", "task-0", "done");
  await until(() => phones.every(p => p.parts.tasks[0].status === "done"), "a live task change");
  assert.equal(phones[1].parts.tasks[1], untouched);
  for (const phone of phones) {
    const { sizes } = phone.wire;
    assert.ok(sizes.length && sizes.every(bytes => bytes + 15 < wireLimit));
    if (!giant) assert.ok(Math.max(...sizes) < 100000, "only the edited row travels");
    assert.ok(phone.parts.tasks[0].result === original.tasks[0].result, "the full task result survived the edit");
    t.diagnostic(phone.client.route + " edit sealed bytes " + sizes.join(", "));
    phone.client.stop();
  }
  const { epoch, versions } = phones[1].client.checkpoint();
  const resumed = connect(away, relay, { epoch, have: { chats: versions.chats }, chatSummaryDeltas: true, chatRows: phones[1].parts.chats });
  await until(() => resumed.first() !== undefined, "cold resume");
  assert.ok(resumed.batches[0].resumed);
  assert.equal(resumed.parts.chats, undefined);
  assert.ok(isDeepStrictEqual(resumed.parts.tasks, phones[1].parts.tasks), "cold resume matches the live edit");
  assert.ok(resumed.wire.sizes.length > 1 && resumed.wire.sizes.every(bytes => bytes + 15 < wireLimit));
  t.diagnostic("relay resume " + resumed.first() + " ms, sealed bytes " + resumed.wire.sizes.join(", "));
  resumed.client.stop();

  if (!giant) await t.test("an interrupted sync, a slow snapshot and a silent wake probe", async (t) => {
    let calls = 0;
    const slow = connect(local, async (url, init) => {
      if (url.endsWith("/rpc")) {
        ++calls;
        if (calls === 2) return new Promise(() => {}); // Lose a continuation before going to sleep.
        if (calls === 4) await sleep(4500); // After the wake probe, delay the fresh snapshot.
      }
      return fetch(url, init);
    });
    await until(() => calls === 2, "the first continuation");
    slow.client.rest();
    assert.equal(slow.wire.sizes.length, 1);
    assert.equal(slow.client.checkpoint(), null);
    assert.equal(slow.first(), undefined);
    assert.deepEqual(slow.batches, []);

    // Concurrently leave a second authenticated route silent, even on abort.
    let deadline;
    const silent = connect(away, async (url, init) => {
      if (!url.endsWith("/rpc")) return relay(url, init);
      const start = performance.now();
      init.signal.addEventListener("abort", () => { deadline = Math.round(performance.now() - start); }, { once: true });
      return new Promise(() => {});
    }, undefined, true);
    const start = performance.now();
    silent.client.wake();
    slow.client.wake();
    await until(() => calls === 4, "the snapshot after the probe");
    assert.equal(slow.first(), undefined);
    assert.deepEqual(slow.states, []);
    await until(() => silent.states.includes("offline"), "the default wake deadline", 10000);
    silent.client.stop();
    assert.ok(deadline >= 3900 && deadline < 9000);
    assert.equal(silent.first(), undefined);
    await until(() => slow.first() !== undefined, "slow sync after successful probe");
    const elapsed = Math.round(performance.now() - start);
    assert.ok(elapsed >= 4500);
    assert.deepEqual(slow.states, ["online"]);
    assert.ok(isDeepStrictEqual(slow.parts.tasks, resumed.parts.tasks), "the interrupted client got a complete fresh snapshot");
    assert.ok(slow.client.checkpoint().versions.tasks);
    t.diagnostic("silent route timed out in " + deadline + " ms, interrupted route synced in " + elapsed + " ms");
  });
});
