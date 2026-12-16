// The real pool, clients and two local link hosts. Only native services and the network are stand-ins.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, pair } from "../src/link/client";
import { scopeId } from "../src/state/unified";

const load = createRequire(__filename);
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

test("Unified recovers a moved computer discovered during Retry", t => recover(t, 200));
test("Unified recovers a moved computer discovered after Retry times out", t => recover(t, 4000));

async function recover(t: TestContext, discoveryMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-unified-"));
  const computers = await Promise.all(["one", "two"].map(async name => {
    const host = new LinkHost({ backend: new MockBackend(), relay: false, port: 0, dir: join(dir, name) });
    await host.setEnabled(true);
    const address = name + ".test:47610";
    host.hosts = () => [address];
    const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
    return { host, address, pairing: { ...pairing, hosts: [address] }, id: pairing.serverId, requests: 0, sessions: 0 };
  }));
  const [one, two] = computers;
  const moved = "new.test:47610";
  let outage = false;
  const transport: FetchLike = async (url, init) => {
    const address = new URL(url).host;
    const peer = address === moved ? two : computers.find(c => c.address === address)!;
    peer.requests++;
    if (outage && address === two.address) return new Promise(() => {});
    const route = url.split("/").at(-1);
    if (route === "session") peer.sessions++;
    const gone = new Promise<void>(resolve => init?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    const answer = await peer.host.serve({ route, session: init?.headers?.["x-botkins-session"], body: Buffer.from(init?.body ?? ""), gone });
    return new Response(new Uint8Array(answer.body), { status: answer.status });
  };
  let change: (state: string) => void;
  let network: (state: { type: string; isConnected: boolean; isInternetReachable: boolean }) => void;
  const app = { currentState: "inactive", addEventListener(_: string, listener: typeof change) { change = listener; } };
  const become = (state: string) => change(app.currentState = state);
  const nearby = Promise.withResolvers<string>();
  const looks: string[] = [];
  const prefs = { unifiedHosts: true, excludedUnifiedHosts: [], settingsHost: null, primaryHost: one.id };
  standIn("react-native", { AppState: app, Platform: { OS: "ios" } });
  standIn("expo-network", { addNetworkStateListener(listener: typeof network) { network = listener; }, getNetworkStateAsync: async () => ({ type: "WIFI" }) });
  standIn("expo-device", {});
  standIn("expo-crypto", { getRandomBytes: randomBytes });
  standIn("expo/fetch", { fetch: transport });
  standIn("../modules/botkins-cipher", { nativeCipher: null });
  standIn("../src/state/nearby", { findNearby(id: string) { looks.push(id); return nearby.promise; } });
  standIn("../src/state/presence", {});
  let cached: string[] = [];
  standIn("../src/state/bootCache", {
    readBootCache: () => null,
    writeBootCache: async (cache: import("../src/state/bootCacheLogic").BootCache) => {
      cached = cache.hosts.map(host => host.serverId);
      return true;
    },
    forgetBootCache() { cached = []; },
  });
  standIn("../src/state/prefs", { usePrefs: { getState: () => prefs }, loadPrefs: async () => {}, setPrefs: (patch: Partial<typeof prefs>) => Object.assign(prefs, patch) });
  standIn("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: false }) }, textMode: () => "whole" });
  standIn("../src/state/keep", { keep: async () => {}, readKept: async (key: string) => key === "botkins.computers.v1"
    ? JSON.stringify({ current: one.id, ids: [one.id, two.id] })
    : JSON.stringify(computers.find(c => key.endsWith(c.id))?.pairing) });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const advance = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  delete load.cache[load.resolve("../src/state/link")];
  delete load.cache[load.resolve("../src/state/store")];
  const link = load("../src/state/link") as typeof import("../src/state/link");
  const { useApp } = load("../src/state/store") as typeof import("../src/state/store");
  t.after(async () => {
    become("background");
    await advance(3100);
    await Promise.all(computers.map(c => c.host.stop()));
    rmSync(dir, { recursive: true, force: true });
  });
  await link.boot();
  become("active");
  await advance();
  const states = () => computers.map(c => link.hostView(c.id).link);
  assert.deepEqual(states(), ["online", "online"]);
  const original = link.boundApi();
  const primaryBots = useApp.getState().parts.bots!.filter(bot => bot.hostId === one.id);
  assert.ok(primaryBots.length && useApp.getState().parts.bots!.some(bot => bot.hostId === two.id));
  const beforeFocus = one.requests;
  become("inactive");
  become("active");
  link.setUnifiedHostIncluded(two.id, true);
  await advance();
  assert.equal(one.requests, beforeFocus, "focus and unchanged membership keep the same clients");
  become("background");
  await advance(3100);
  const asleep = computers.map(c => c.requests);
  const wifi = (reachable: boolean) => network({ type: "WIFI", isConnected: true, isInternetReachable: reachable });
  wifi(true);
  await advance(20_000);
  assert.deepEqual(computers.map(c => c.requests), asleep);
  outage = true;
  become("active");
  await advance();
  const afterResume = one.requests;
  for (let i = 0; i < 5; i++) {
    wifi(i % 2 !== 0);
    await advance(1600);
  }
  await advance(1000);
  assert.equal(one.requests, afterResume, "internet reachability jitter did not interrupt the LAN follow");
  assert.deepEqual(states(), ["online", "offline"]);
  assert.equal(useApp.getState().link, "online");
  assert.deepEqual(looks, [two.id]);
  assert.ok(await link.callHost(one.id, "models"));
  const beforeRetry = one.requests;
  link.wake();
  await advance();
  assert.equal(one.requests, beforeRetry, "retry did not disturb the primary");
  assert.deepEqual(states(), ["online", "connecting"]);
  await advance(discoveryMs);
  assert.deepEqual(states(), ["online", discoveryMs < 4000 ? "connecting" : "offline"]);
  nearby.resolve(moved);
  await advance();
  if (discoveryMs < 4000) {
    // Allow the old address's hello to expire, then the next backoff (2 s plus up to 25% jitter).
    await advance(4000 - discoveryMs);
    await advance(2500);
  }
  assert.deepEqual(states(), ["online", "online"]);
  assert.deepEqual(looks, [two.id], "the original discovery was enough");
  assert.equal(link.hostView(two.id).pairing?.hosts[0], moved);
  assert.equal(link.hostView(one.id).pairing?.hosts[0], one.address);
  assert.equal(link.hostView(two.id).parts.meta?.serverId, two.id);
  const destination = link.attachmentLink(scopeId(two.id, "chat"));
  const file = await destination.uploadFile({
    name: "upload.txt", size: 2, uploadId: crypto.randomUUID(),
    async read() { return Buffer.from("hi"); }, encode: bytes => Buffer.from(bytes).toString("base64"),
  });
  assert.ok(two.host.uploads.ownFile(two.pairing.deviceId, file.path));
  assert.equal(one.host.uploads.ownFile(one.pairing.deviceId, file.path), null);
  assert.ok(await link.callHost(two.id, "models"));
  assert.equal(one.sessions, 1);
  assert.equal(original.isCurrent(), true);
  await link.flushBootCache();
  assert.ok(cached.includes(two.id));
  two.host.removeDevice(two.pairing.deviceId);
  await advance();
  await advance(100);
  assert.deepEqual(states(), ["online", "revoked"]);
  assert.deepEqual(useApp.getState().parts.bots, primaryBots);
  assert.equal(link.hostView(two.id).parts.meta, undefined);
  await link.flushBootCache();
  assert.deepEqual(cached, [one.id], "a revoked host does not reappear as a cached offline host");
  assert.ok(await link.callHost(one.id, "models"));
}
