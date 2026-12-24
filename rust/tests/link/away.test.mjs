// A phone that is away reaches the host through a relay: the real one, on this computer
// (mobile/relay/node), and the phone's own client with no direct way.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LinkClient, isRelayHost, pair, parsePairingUrl, relayFetch } from "../../../desktop/desktop/remote/link-client.mjs";
import { nodePeerOptions } from "../../../desktop/desktop/remote/peer-node.mjs";
import { startRust } from "../parity/lib.mjs";
import { MODEL, startModel } from "../parity/model.mjs";

const relayFolder = resolve(import.meta.dirname, "../../../mobile/relay");
const freePort = () => new Promise((done) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});

async function startRelay(t, port) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "bk-relay-")));
  const child = spawn(process.execPath, ["--import", join(import.meta.dirname, "relay-ws.mjs"), join(relayFolder, "node/server.mjs")], { env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: data, PUSH_UPSTREAM: "off" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (chunk) => (log += chunk));
  t.after(() => (child.kill("SIGKILL"), rmSync(data, { recursive: true, force: true })));
  for (const end = Date.now() + 10000; ; await sleep(50)) {
    if (await fetch(`http://127.0.0.1:${port}/v1/health`).then((answer) => answer.ok, () => false)) return { child, log: () => log };
    if (Date.now() > end) throw new Error("The relay didn't start.\n" + log);
  }
}

/** A phone with no way but the relay, and what that one leads to (`options`). */
async function away(host, until, options = {}) {
  const nothing = () => Promise.reject(new TypeError("Network request failed"));
  const fetcher = relayFetch(nothing, { idleMs: 60000 });
  const target = parsePairingUrl(await host.pair());
  assert.ok(target.hosts.some(isRelayHost), "the link names the relay: " + target.hosts.join(" "));
  const pairing = await pair(fetcher, target, { name: "Away phone", platform: "ios" });
  const parts = {};
  const client = new LinkClient(pairing, { ...options, fetch: fetcher, onParts: (next) => void Object.assign(parts, next), onState() {} });
  client.start();
  await until(() => parts.bots && parts.live, "the first parts");
  return { client, parts };
}
const until = async (check, what, ms = 20000) => {
  for (const end = Date.now() + ms; ; await sleep(20)) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
  }
};
const connected = (host) => until(async () => (await host.call("phoneLink")).relay?.connected, "the relay");

test("a phone that is away pairs, follows, calls and streams through the relay", { timeout: 180000 }, async (t) => {
  const port = await freePort();
  await startRelay(t, port);
  const host = await startRust({ env: { BOTKINS_RELAY_URL: "http://127.0.0.1:" + port } });
  t.after(() => host.stop());
  await connected(host);
  // As the phone's app asks: a reply in pieces. An older client asks for none.
  const { client, parts } = await away(host, until, { streamAppends: true });
  t.after(() => client.stop());
  const older = await away(host, until);
  t.after(() => older.client.stop());
  assert.equal(client.route, "relay");
  await client.call("addBot", { name: "Ada", role: "Answers", instructions: "Answer.", color: "blue" });
  const bot = await until(() => parts.bots.find((one) => one.name === "Ada"), "the new bot through the waiting sync");

  const big = await client.call("link.upload", { name: "frame.bin", data: Buffer.alloc(900_000, 7).toString("base64") });
  assert.equal(big.size, 900_000);

  // Long enough for several steps at the pace of the relay.
  const words = Array.from({ length: 400 }, (_, at) => "word" + at).join(" ");
  const model = await startModel(() => ({ text: words, pace: 15 }));
  t.after(() => model.close());
  await client.call("providerConfigure", "openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000 }] });
  await client.call("setModel", "global", null, { provider: "openai-api", model: MODEL });
  const id = await client.call("createChat", bot.id);
  client.watch([id?.id ?? id]);
  older.client.watch([id?.id ?? id]);
  await client.call("send", id?.id ?? id, "Say many words.");
  const seen = new Set(), whole = new Set();
  await until(() => {
    // On a slow way the words come as a part of their own, in pieces.
    const text = parts["text:" + (id?.id ?? id)];
    if (text) seen.add(JSON.stringify(text).length);
    // Without pieces they come whole, as text each time.
    const live = older.parts.live?.streams?.[id?.id ?? id];
    if (live !== undefined) assert.ok(words.startsWith(live), "it is the reply so far: " + JSON.stringify(live).slice(0, 80));
    if (live) whole.add(live.length);
    return seen.size > 5 && whole.size > 5;
  }, "words that stream", 60000);
  const last = await until(async () => (await client.call("link.messages", id?.id ?? id, 1e6, 10)).messages.at(-1)?.text === words, "the whole reply");
  assert.ok(last);
});

test("the relay and the Link process may each go away: the phone goes on", { timeout: 180000 }, async (t) => {
  const port = await freePort();
  const first = await startRelay(t, port);
  const host = await startRust({ env: { BOTKINS_RELAY_URL: "http://127.0.0.1:" + port } });
  t.after(() => host.stop());
  await connected(host);
  const { client, parts } = await away(host, until);
  t.after(() => client.stop());

  first.child.kill("SIGKILL");
  await sleep(300);
  await startRelay(t, port);
  await connected(host);
  await until(() => client.call("models").then(Array.isArray, () => false), "a call through the new relay", 60000);

  process.kill(host.pid("link"), "SIGKILL");
  await until(() => client.call("models").then(Array.isArray, () => false), "a call through the new Link process", 60000);
  await client.call("addBot", { name: "After", role: "Answers", instructions: "Answer.", color: "blue" });
  await until(() => parts.bots.some((one) => one.name === "After"), "a change after both");
});

test("a phone that is away finds a direct way beside the relay, and goes back when it breaks", { timeout: 180000 }, async (t) => {
  const port = await freePort();
  await startRelay(t, port);
  const host = await startRust({ env: { BOTKINS_RELAY_URL: "http://127.0.0.1:" + port } });
  t.after(() => host.stop());
  await connected(host);
  const { client, parts } = await away(host, until, { peer: nodePeerOptions({ retryMs: 500 }) });
  t.after(() => client.stop());
  await until(() => client.peerState === "open", "the direct way", 60000);

  // Everything goes over it now, also what is larger than one of its pieces, and what the phone follows.
  const big = await client.call("link.upload", { name: "frame.bin", data: Buffer.alloc(900_000, 7).toString("base64") });
  assert.equal(big.size, 900_000);
  await client.call("addBot", { name: "Ada", role: "Answers", instructions: "Answer.", color: "blue" });
  await until(() => parts.bots.some((bot) => bot.name === "Ada"), "a change through the direct way");
  assert.equal(client.peerState, "open");
  assert.equal(client.transport, "peer");

  // The network's edge starts anew: the relay is there at once, and then a new direct way.
  process.kill(host.pid("link"), "SIGKILL");
  await until(() => client.call("models").then(Array.isArray, () => false), "a call after the direct way broke", 60000);
  await until(() => client.peerState === "open", "another direct way", 90000);
  await client.call("addBot", { name: "After", role: "Answers", instructions: "Answer.", color: "blue" });
  await until(() => parts.bots.some((bot) => bot.name === "After"), "a change after it");
});
