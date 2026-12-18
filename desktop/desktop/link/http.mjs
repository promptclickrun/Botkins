// Direct Link HTTP framing and network checks run beside relay and WebRTC in the
// transport process. Session authorization stays on the workspace side of IPC.
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { isNear } from "./net.mjs";
import { dispatch } from "./transport.mjs";

const PREFIX = "/botkins/v1/";
// A sealed call may carry a file part (4 MB, as base64 and sealed); the pairing steps are tiny.
export const MAX_RPC_BODY = 6 * 1024 * 1024;
export const MAX_BODY = 64 * 1024;
export const MAX_TEAMWORK_BODY = 512 * 1024;
const MAX_PER_ADDRESS = 24; // connections one address may hold open
export const PRESSURE_DECAY_MS = 3_000;
// A direct follow ("sync-stream-v1"): an rpc that asks with this header may be answered as a stream of
// frames, each [kind u8][length u32 BE][bytes]. Kind 0x07 is one sealed follow part, the same bytes the
// relay carries; kind 0x02 is the call's answer, [status u16 BE][sealed answer], and ends the stream.
const STREAM_HEADER = "x-botkins-stream";
const STREAM_FORMAT = "frames-v1";
const STREAM_TYPE = "application/x-botkins-frames";
const STREAM_PART = 0x07;
const STREAM_END = 0x02;
// A phone that stops reading its stream. Parts are never queued for it: each push reads the newest
// state, so a slow reader skips the in-between text and steps. But one large write can still sit in
// the socket, so a stream with more than this buffered, or one that hasn't drained for this long, is
// closed. The phone opens a new follow from what it already has (its `have` versions).
export const STREAM_MAX_BUFFERED = 4 * 1024 * 1024;
export const STREAM_STUCK_MS = 30_000;
/** One frame of a direct follow's stream. */
export function streamFrame(kind, bytes) {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
}

export class Refused extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Refused(413, "too_large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export class LinkHttp extends EventEmitter {
  async bind(wanted, fallback) {
    // A peer that connects and says nothing is dropped after 10 seconds, and one address can hold
    // only so many connections, so a single device on the network can't keep every phone out.
    const server = createServer({ connectionsCheckingInterval: 5_000, headersTimeout: 10_000, requestTimeout: 120_000 }, (req, res) => this.handle(req, res));
    server.on("clientError", (_error, socket) => socket.destroy());
    server.maxConnections = 256;
    const open = new Map();
    server.on("connection", (socket) => {
      const from = socket.remoteAddress ?? "";
      const count = (open.get(from) ?? 0) + 1;
      if (count > MAX_PER_ADDRESS) return socket.destroy();
      open.set(from, count);
      socket.once("close", () => {
        const left = (open.get(from) ?? 1) - 1;
        if (left > 0) open.set(from, left);
        else open.delete(from);
      });
    });
    const bind = (port) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "0.0.0.0", () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await bind(wanted);
    } catch (error) {
      if (error.code !== "EADDRINUSE" || !fallback) throw error;
      // Something else holds the usual port: take a free one and keep it, so phones find it again.
      await bind(0);
    }
    return server;
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────────────────────

  send(res, status, body, isJson = !Buffer.isBuffer(body)) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "content-type": isJson ? "application/json" : "application/octet-stream",
      "content-length": bytes.length,
      "cache-control": "no-store",
    });
    res.end(bytes);
  }
  /**
   * The push channel of a direct call that asked to follow ("sync-stream-v1"). The headers go at once, so
   * the phone knows the stream is open before the first part; the call's answer, whatever it is, is the
   * stream's last frame (`streamed`). Same sealed parts, counters and AAD as the relay's follow.
   */
  streamPush(res) {
    const closed = new AbortController();
    res.on("close", () => closed.abort());
    res.writeHead(200, { "content-type": STREAM_TYPE, "cache-control": "no-store" });
    res.flushHeaders();
    res.socket?.setNoDelay?.(true);
    let stuckSince = null;
    let lastBackpressureAt = 0;
    const ready = () => {
      if (res.destroyed) return false;
      if (!res.writableNeedDrain) {
        stuckSince = null;
        return true;
      }
      const now = Date.now();
      stuckSince ??= now;
      lastBackpressureAt = now;
      if (res.writableLength > STREAM_MAX_BUFFERED || now - stuckSince >= STREAM_STUCK_MS) res.destroy();
      return false;
    };
    const pressure = () => {
      if (res.destroyed) return 1;
      const now = Date.now();
      const buffered = res.writableLength ?? 0;
      let level = 0;
      if (res.writableNeedDrain || buffered >= 256 * 1024) {
        lastBackpressureAt = now;
        level = Math.max(level, 0.85);
      } else if (buffered >= 64 * 1024) {
        level = Math.max(level, 0.5);
      } else if (buffered >= 16 * 1024) {
        level = Math.max(level, 0.25);
      }
      if (stuckSince !== null) level = Math.max(level, Math.min(1, 0.6 + (now - stuckSince) / 2000));
      if (lastBackpressureAt > 0) {
        const age = now - lastBackpressureAt;
        if (age < PRESSURE_DECAY_MS) level = Math.max(level, 0.5 * (1 - age / PRESSURE_DECAY_MS));
      }
      return Math.max(0, Math.min(1, level));
    };
    return {
      closed: closed.signal,
      ready,
      pressure,
      send: (part) => {
        if (res.destroyed) return;
        const ok = res.write(streamFrame(STREAM_PART, part));
        if (ok === false || res.writableNeedDrain) lastBackpressureAt = Date.now();
        if (res.writableLength > STREAM_MAX_BUFFERED) res.destroy();
      },
    };
  }
  /** Ends a direct follow's stream with the call's answer as its last frame. */
  streamed(res, done) {
    if (res.destroyed) return;
    if (!res.headersSent) return this.send(res, done.status, done.body, done.json);
    const status = Buffer.alloc(2);
    status.writeUInt16BE(done.status);
    res.end(streamFrame(STREAM_END, Buffer.concat([status, done.body])));
  }
  async handle(req, res) {
    try {
      // Only this computer, the local network and a tailnet may call, and never a web page.
      // A Chromium extension's background service worker sends `Origin: chrome-extension://<id>` on POSTs.
      if (!isNear(req.socket.remoteAddress)) throw new Refused(403, "far");
      const origin = req.headers.origin;
      if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) throw new Refused(403, "origin");
      const path = new URL(req.url ?? "/", "http://link").pathname;
      if (!path.startsWith(PREFIX)) throw new Refused(404, "not_found");
      const route = path.slice(PREFIX.length);
      const from = req.socket.remoteAddress ?? "";
      const answer = (done) => {
        if (!res.destroyed) this.send(res, done.status, done.body, done.json);
      };
      if (route === "hello" && req.method === "GET") return answer(await this.serve({ route, from }));
      if (req.method !== "POST") throw new Refused(405, "method");
      if (route.startsWith("webhooks/")) {
        const routeId = route.slice("webhooks/".length);
        if (!routeId || routeId.includes("/") || typeof this.backend.webhook !== "function") throw new Refused(404, "not_found");
        const maxWebhook = 64 * 1024;
        if (Number(req.headers["content-length"]) > maxWebhook) throw new Refused(413, "too_large");
        const rawBody = await readBody(req, maxWebhook);
        const result = await this.backend.webhook(routeId, { method: req.method, headers: req.headers, rawBody });
        return answer({ status: result?.status ?? 200, body: Buffer.from(JSON.stringify(result?.body ?? {}), "utf8"), json: true });
      }
      if (route !== "rpc" && route !== "pair" && route !== "join" && route !== "session" && route !== "profile") throw new Refused(404, "not_found");
      // A call needs a known session and a body that fits before any of the body is read.
      const sessionId = String(req.headers["x-botkins-session"] ?? "");
      if (route === "rpc") {
        await this.knownSession(sessionId);
        if (res.destroyed) return;
      }
      const limit = route === "rpc" ? MAX_RPC_BODY : route === "profile" ? MAX_TEAMWORK_BODY : MAX_BODY;
      if (Number(req.headers["content-length"]) > limit) throw new Refused(413, "too_large");
      const body = await readBody(req, limit);
      if (res.destroyed) return;
      const gone = new Promise((resolve) => res.once("close", resolve));
      if (route === "rpc" && req.headers[STREAM_HEADER] === STREAM_FORMAT) return this.streamed(res, await this.serve({ route, session: sessionId, body, from, gone, push: this.streamPush(res) }));
      answer(await this.serve({ route, session: sessionId, body, from, gone }));
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (!(error instanceof Refused)) this.log("link: " + (error?.message ?? error));
      this.send(res, error instanceof Refused ? error.status : 500, { error: error instanceof Refused ? error.message : "failed" });
    }
  }
}

export async function listenHttp(channel, { port, fallback, snapshot, webhook }) {
  const http = new LinkHttp();
  http.log = log => channel.postMessage({ log });
  channel.on("message", message => { if (message.snapshot) snapshot = message.snapshot; });
  http.knownSession = async session => {
    const { status } = await channel.serve({ check: session });
    if (status !== 200) throw new Refused(401, "session");
  };
  http.backend = webhook ? {
    webhook: (routeId, args) => channel.serve({ routeId, args }),
  } : {};
  http.serve = request => {
    if (request.route !== "hello") return channel.serve(request);
    const { hello, pairingUntil, joinUntil } = snapshot;
    const publicInfo = { ...hello, pairing: pairingUntil > Date.now() };
    if (joinUntil <= Date.now()) delete publicInfo.join;
    return { status: 200, body: publicInfo, json: true };
  };
  let closed = false;
  let server;
  const stop = () => {
    closed = true;
    server?.closeAllConnections();
    server?.close();
  };
  channel.once("close", stop);
  try {
    server = await http.bind(port, fallback);
    if (closed) return stop();
    channel.postMessage({ port: server.address().port, maxConnections: server.maxConnections });
  } catch (error) {
    channel.postMessage({ error: error.message, code: error.code });
  }
}

// The only cached answer is the public LAN hello. Refresh on pairing, invite and
// identity changes. Expiry still applies while the workspace cannot run timers.
export async function openListener(host, port, fallback) {
  let current, closed, restart;
  const snapshot = () => ({
    hello: { ...host.hello(), ...(host.teamworkPeer && { teamworkBoot: host.teamworkPeer.boot }) },
    pairingUntil: host.pairing?.expiresAt ?? 0,
    joinUntil: host.store.data.team.invites.reduce((last, invite) => host.liveInvite(invite) ? Math.max(last, invite.expiresAt) : last, 0),
  });
  const refresh = () => current?.postMessage({ snapshot: snapshot() });
  const listener = {
    address: () => ({ port }),
    refresh,
    close() {
      closed = true;
      clearTimeout(restart);
      host.off("status", refresh);
      return host.transport.close();
    },
  };
  const serve = request => {
    if (request.check !== undefined) {
      try { host.knownSession(request.check); return { status: 200 }; }
      catch { return { status: 401 }; }
    }
    if (request.routeId !== undefined) return Promise.resolve(host.backend.webhook(request.routeId, request.args)).then(result => result ?? {});
    return host.serve(request);
  };
  function retry() {
    if (closed) return;
    restart = setTimeout(() => bind(false).catch(error => { host.log("link: " + error.message); retry(); }), 1000);
  }
  async function bind(first) {
    const channel = current = host.transport.open("http", {
      port, fallback: first && fallback, snapshot: snapshot(), webhook: typeof host.backend.webhook === "function",
    });
    const ready = Promise.withResolvers();
    let listening = false;
    dispatch(channel, serve);
    channel.once("exit", () => {
      if (listening) retry();
      else ready.reject(new Error("Phone link stopped before listening."));
    });
    channel.on("message", message => {
      if (message.log) host.log(message.log);
      if (message.error) ready.reject(Object.assign(new Error(message.error), { code: message.code }));
      if (message.port) {
        listening = true;
        port = message.port;
        listener.maxConnections = message.maxConnections;
        ready.resolve();
      }
    });
    try { await ready.promise; }
    catch (error) { channel.terminate(); throw error; }
  }
  await bind(true);
  host.on("status", refresh);
  return listener;
}
