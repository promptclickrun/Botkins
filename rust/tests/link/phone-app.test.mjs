// The phone app's own client (mobile/src/link, as it is in this checkout) with the whole Rust host:
// every process of it, the real engine's place taken by a scripted model where a bot has to answer.
//
//   cd mobile && npm ci --ignore-scripts      its small crypto packages
//   node --test tests/link/phone-app.test.mjs
//
// BOTKINS_PHONE_APP names the folder of another version of the app, such as the one people have now.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startRust } from "../parity/lib.mjs";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";

const repo = resolve(import.meta.dirname, "../../..");
const mobile = process.env.BOTKINS_PHONE_APP || join(repo, "mobile");

/** The client's TypeScript, compiled as the app compiles it. Its battery ledger is the app's own, and nothing here. */
async function phoneClient() {
  assert.ok(existsSync(join(mobile, "node_modules/@noble/curves")), "Run `npm ci --ignore-scripts` in mobile/ first.");
  const { build } = createRequire(join(repo, "desktop/package.json"))("esbuild");
  const result = await build({
    stdin: { contents: 'export { LinkClient, pair } from "./client"; export { parsePairingUrl } from "./pairing";', resolveDir: join(mobile, "src/link"), loader: "ts" },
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
    fetch, streamAppends: true, separateThinking: true, lightSteps: true, runStepDeltas: true, runSummaryDeltas: true, chatSummaryDeltas: true, chatPageDeltas: true,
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
