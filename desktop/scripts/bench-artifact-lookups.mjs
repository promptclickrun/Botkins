// Run with Node 24 from desktop: node scripts/bench-artifact-lookups.mjs
// For a baseline, run this same script in the base checkout. No live data, relay or LAN listener.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { LinkClient } from "../desktop/remote/link-client.mjs";

const client = identity => new LinkClient(identity, { fetch, onState() {}, onParts() {} });
const ms = value => Math.round(value * 100) / 100;
function latency(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const percentile = p => ms(sorted[Math.ceil(sorted.length * p) - 1]);
  return { n: times.length, p50: percentile(0.5), p95: percentile(0.95) };
}

// The update client needs its own event loop so it can send while the host is blocked.
if (!isMainThread) {
  const observer = client(workerData);
  const { epoch, v: have } = await observer.call("link.sync", { have: {} });
  delete have.revs; // Ask for one real part, without timing a full initial sync.
  parentPort.on("message", async () => {
    const start = performance.now();
    const answer = await observer.call("link.sync", { epoch, have, wait: 0 });
    assert.ok(Number.isFinite(answer.parts.revs.artifacts));
    parentPort.postMessage(performance.now() - start);
  });
  parentPort.postMessage("ready");
} else {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-art-bench-")));
  try { await benchmark(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

async function benchmark(dir) {
  const { Artifacts } = await import("../desktop/artifacts.mjs");
  const { Workspace } = await import("../desktop/workspace.mjs");
  const { deviceCall } = await import("../desktop/device-call.mjs");
  const { LinkHost } = await import("../desktop/link/index.mjs");
  const { newKeyPair, b64u } = await import("../desktop/link/crypto.mjs");
  const { STALL_LOG_MS } = await import("../desktop/stall-watch.mjs");
  const chats = Array.from({ length: 12_000 }, (_, i) => ({ id: `chat-${i}`, botId: "pip", messages: [] }));
  const state = { chats, bots: [{ id: "pip", name: "Pip" }], runs: [] };
  const chatId = chats.at(-1).id;
  const memberId = "m_fixture";
  let checks = 0;
  const workspace = {
    dir, state, teamOf: () => host.store.data.team, peopleOf: id => host.chatPeople(id),
    chatPeople: Workspace.prototype.chatPeople,
    inChat(...args) { checks++; return Workspace.prototype.inChat.call(this, ...args); },
  };
  const index = new Artifacts(workspace);
  const path = join(dir, "sample.txt");
  writeFileSync(path, "sample");
  const { id } = index.record(path, { chatId, botId: "pip", source: "media" });
  for (let i = 0; i < 84_000; i++) {
    index.rows.push({ id: `row-${i}`, chatId: chats[i % chats.length].id, botId: "pip", path: join(dir, `other-${i}`), time: i });
  }
  index.reindex();
  const call = deviceCall({ workspace, handlers: {
    "artifacts.resolve": (...args) => index.resolve(...args),
    "artifacts.read": (...args) => index.read(...args),
    "artifacts.thumbnail": (id, options, member) => index.thumbnail(id, options, undefined, member),
  } });
  let observer, concurrent = false;
  const host = new LinkHost({ dir: join(dir, "link"), relay: false, backend: {
    info: () => ({ app: "botkins" }), capabilities: ["artifacts-v1"], subscribe: () => () => {},
    snapshot: () => ({ ...state, artifacts: { revision: index.revision } }),
    call(...args) {
      if (concurrent) observer.postMessage("sync");
      return call(...args);
    },
  } });
  const server = createServer((req, res) => host.handle(req, res));
  const team = host.store.data.team;
  team.groups[0].roleId = "r_collab";
  team.members.push({ id: memberId, name: "Fixture", groupId: team.groups[0].id });
  team.chats[chatId] = [memberId];
  function device(memberId) {
    const keys = newKeyPair();
    const device = host.store.addDevice({ name: "Bench", platform: "ios", publicKey: keys.publicKey, memberId });
    const { serverId, publicKey } = host.hello();
    return { serverId, serverKey: publicKey, deviceId: device.id, secretKey: b64u(keys.privateKey), hosts: [`127.0.0.1:${server.address().port}`] };
  }
  const phones = [];
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    console.log({ node: process.version, chats: chats.length, rows: index.rows.length, stallMs: STALL_LOG_MS });
    for (const role of ["owner", "member"]) {
      const member = role === "member" ? memberId : undefined;
      observer = new Worker(new URL(import.meta.url), { workerData: device(member) });
      assert.equal((await once(observer, "message"))[0], "ready");
      const phone = client(device(member));
      phones.push(phone);
      await phone.call("link.sync", { have: {} });
      for (const mode of ["idle", "alone", "concurrent"]) {
        const lookups = [], updates = [];
        concurrent = mode === "concurrent";
        checks = 0;
        let last = performance.now(), max = 0, stalls = 0;
        const beat = setInterval(() => {
          const now = performance.now();
          const late = now - last - 10;
          last = now;
          max = Math.max(max, late);
          if (late >= STALL_LOG_MS) stalls++;
        }, 10);
        try {
          for (let i = 0; i < 8; i++) {
            const update = mode !== "alone" && once(observer, "message");
            if (mode === "idle") observer.postMessage("sync");
            else {
              const start = performance.now();
              if (i === 6) assert.equal((await phone.call("artifacts.read", id, { length: 1 })).artifact.id, id);
              else if (i === 7) assert.equal(await phone.call("artifacts.thumbnail", id, { size: 160 }), null);
              else {
                const answer = await phone.call("artifacts.resolve", { chatId, paths: [path, join(dir, "missing")] });
                assert.deepEqual(answer.items.map(item => item?.id ?? null), [id, null]);
              }
              lookups.push(performance.now() - start);
            }
            if (update) updates.push((await update)[0]);
            await delay(15);
          }
        } finally { clearInterval(beat); }
        assert.equal(checks > 0, role === "member" && mode !== "idle");
        console.log(JSON.stringify({ role, mode, checks, stalls, maxLateMs: ms(max),
          lookupMs: lookups.length ? latency(lookups) : null, syncMs: updates.length ? latency(updates) : null }));
      }
      await observer.terminate();
      observer = null;
    }
  } finally {
    for (const phone of phones) phone.stop();
    await observer?.terminate();
    server.close();
    server.closeAllConnections();
    await host.stop();
  }
}
