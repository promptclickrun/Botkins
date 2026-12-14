// Runs the relay for real: starts `wrangler dev` on this machine (local only, no account, no network
// to Cloudflare), talks to it with Node's own WebSocket and `http`, and always stops it afterwards.
// The wire format is in ../../tests/fake-relay.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import ResettableSocket from "ws";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const HOST = "botkins.host.v2";
const HOST_V3 = "botkins.host.v3";
const PHONE = "botkins.phone.v1";
const MiB = 1024 * 1024;
const SPACE_BYTES_MAX = 12 * MiB;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// ---- wrangler dev ----------------------------------------------------------------------------

let child = null;
let output = "";
let base = ""; // http://127.0.0.1:port
let wsBase = ""; // ws://127.0.0.1:port
let stateDir = "";

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stopDev() {
  if (child && child.exitCode === null && child.pid) {
    // wrangler starts workerd as a child: stop the whole group.
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  stateDir = "";
}
process.on("exit", stopDev);

// RELAY_TARGET=node runs this same suite against the self-hosted relay (../node/server.mjs).
const NODE_RELAY = process.env.RELAY_TARGET === "node";

async function startDev() {
  const port = await freePort();
  stateDir = mkdtempSync(path.join(tmpdir(), "botkins-relay-"));
  // No Cloudflare credentials reach the child, and nothing is sent to anyone.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLOUDFLARE_")));
  Object.assign(env, { WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" });
  const args = NODE_RELAY
    ? [path.join(root, "node/server.mjs")]
    : [
      path.join(root, "node_modules/wrangler/bin/wrangler.js"),
      "dev",
      "--local",
      "--ip=127.0.0.1",
      `--port=${port}`,
      "--inspector-port=0",
      `--persist-to=${stateDir}`,
      "--show-interactive-dev-session=false",
      // Every socket of a test run comes from one address, so the per-network limits are off here.
      "--var=RATE_LIMITS:off",
      // All copies of shared spaces together: 12 MiB here, so a test can fill it.
      `--var=SPACE_BYTES_MAX:${SPACE_BYTES_MAX}`,
    ];
  // The Node relay trusts the address header only when told to, as it does behind its proxy.
  if (NODE_RELAY) Object.assign(env, { PORT: String(port), HOST: "127.0.0.1", RATE_LIMITS: "off", CLIENT_IP_HEADER: "cf-connecting-ip", DATA_DIR: stateDir, PUSH_UPSTREAM: "off", SPACE_BYTES_MAX: String(SPACE_BYTES_MAX) });
  child = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("The relay stopped early:\n" + output);
    try {
      const response = await fetch(base + "/v1/health");
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error("The relay did not answer in time:\n" + output);
}

// ---- helpers ---------------------------------------------------------------------------------

const roomOf = (publicKey) => createHash("sha256").update("botkins-relay-room-v1:" + publicKey).digest("base64url");
/** Everything the relay must never log: lookups, cards, keys, rooms, signatures, and conn/from bytes. */
const secrets = new Set();
/** A computer's identity: an Ed25519 key pair and the room its public key gives. */
const newRoom = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x; // the raw 32 bytes, base64url
  const room = roomOf(key);
  secrets.add(key).add(room);
  return { key, room, privateKey };
};
const nowSeconds = () => Math.floor(Date.now() / 1000);
/** The subprotocols a computer offers. Options change one part, to make a bad offer. */
function proof(r, { seconds = nowSeconds(), signedRoom = r.room, signer = r.privateKey, key = r.key } = {}) {
  const signature = sign(null, Buffer.from(`botkins-relay-host-v2:${signedRoom}:${seconds}`), signer).toString("base64url");
  secrets.add(signature);
  return [HOST, "k." + key, "t." + seconds, "s." + signature];
}

const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === "number" ? Buffer.from([part]) : Buffer.from(part))));
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
/** A phone request: [0x01][id u32][route u8][n u8][session][body]. */
const request = (id, body = "", route = 4) => bytes(0x01, u32(id), route, 0, Buffer.from(body));

/** A socket with a queue of what it received, so tests can await the next message. */
class Client {
  constructor(url, protocols, address) {
    this.queue = [];
    this.waiting = [];
    this.closeInfo = null;
    this.closeWaiters = [];
    this.opened = new Promise((resolve, reject) => {
      // A local client can name its own address: wrangler dev passes CF-Connecting-IP through.
      this.ws = address ? new WebSocket(url, { protocols, headers: { "CF-Connecting-IP": address } }) : protocols[0] === HOST_V3 ? new ResettableSocket(url, protocols) : new WebSocket(url, protocols);
      this.ws.binaryType = "arraybuffer";
      this.ws.onopen = () => {
        if (this.ws._receiver) this.ws._receiver.once("conclude", (code, reason) => {
          this.closeInfo = { code, reason: reason.toString() };
          for (const waiter of this.closeWaiters) waiter(this.closeInfo);
        });
        resolve(this);
      };
      this.ws.onerror = () => reject(new Error("The socket did not open"));
      this.ws.onclose = (event) => {
        this.closeInfo = { code: event.code, reason: event.reason };
        for (const waiter of this.closeWaiters) waiter(this.closeInfo);
        reject(new Error("The socket closed before it opened"));
      };
    });
    this.opened.catch(() => {});
    this.ws.onmessage = (event) => {
      const data = typeof event.data === "string" ? event.data : Buffer.from(event.data);
      if (typeof data !== "string" && data.length >= 16) secrets.add(data.subarray(0, 8).toString("hex")).add(data.subarray(8, 16).toString("hex"));
      const waiter = this.waiting.shift();
      if (waiter) waiter(data);
      else this.queue.push(data);
    };
  }
  get protocol() {
    return this.ws.protocol;
  }
  send(data) {
    this.ws.send(data);
  }
  next(ms = 5000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No message arrived")), ms);
      this.waiting.push((data) => {
        clearTimeout(timer);
        resolve(data);
      });
    });
  }
  /** Passes when nothing arrives for `ms`. */
  async silent(ms = 400) {
    await sleep(ms);
    assert.equal(this.queue.length, 0, "A message arrived that should not have");
  }
  /**
   * Resolves with the close code. When the relay closes a socket from another socket's event (a replaced
   * computer, a 49th phone), workerd sends the Close frame at once but leaves the TCP connection open, and
   * Node's WebSocket reports the close only after its own 10 second timeout. So these waits are long.
   */
  closed(ms = 15_000) {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The socket did not close")), ms);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

const open = []; // every client of the run, closed at the end
async function connect(url, protocols, address) {
  const client = new Client(url, protocols, address);
  open.push(client);
  await client.opened;
  return client;
}
const host = (r, options) => connect(`${wsBase}/v1/host/${r.room}`, proof(r, options));
function proofV3(r, group, { seconds = nowSeconds(), signedRoom = r.room, signer = r.privateKey, key = r.key } = {}) {
  const signature = sign(null, Buffer.from(`botkins-relay-host-v3:${signedRoom}:${group}:${seconds}`), signer).toString("base64url");
  secrets.add(signature);
  return [HOST_V3, "k." + key, "g." + group, "t." + seconds, "s." + signature];
}
const hostV3 = (r, group, options) => connect(`${wsBase}/v1/host/${r.room}`, proofV3(r, group, options));
const phone = (r, address) => connect(`${wsBase}/v1/room/${r.room}`, [PHONE], address);

/** Resolves when a socket that must be refused fails to open, and fails if it ever opens. */
async function refused(url, protocols) {
  const client = new Client(url, protocols);
  open.push(client);
  await assert.rejects(client.opened);
  assert.notEqual(client.ws.readyState, 1);
}

// Each test file has its own server, log, clients and temporary state.
export function useRelay() {
  before(startDev, { timeout: 120_000 });
  after(async () => {
    for (const client of open) client.close();
    await sleep(200);
    stopDev();
  });
}

export function checkRelayLogs(minimum = 0) {
  // wrangler dev prints each request's URL itself; production invocation logs are off. Check the relay's lines.
  const logged = output.split("\n").filter((line) => line.startsWith('{"event":'));
  assert.ok(logged.length > minimum, "the relay logged its events");
  const text = logged.join("\n");
  assert.ok(secrets.size > minimum);
  for (const secret of secrets) assert.ok(!text.includes(secret), "A secret value appears in the logs");
  for (const line of logged) assert.deepEqual(Object.keys(JSON.parse(line)).filter((key) => !["event", "kind", "code", "reason", "phones", "sockets"].includes(key)), []);
}

export {
  HOST, HOST_V3, PHONE, MiB, NODE_RELAY, base, wsBase, output, secrets, sleep,
  newRoom, nowSeconds, proof, proofV3, host, hostV3, phone, refused, bytes, u32, request,
};
