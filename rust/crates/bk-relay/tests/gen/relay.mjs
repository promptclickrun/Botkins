// Scenarios for RelayHost in relay.mjs: the real class runs against a fake socket class and a clock that only moves when told to. A
// scenario is a list of steps (the relay opens or closes a socket, sends a frame, time passes, a handler is released); what the host did in
// each step is written down: sockets it opened, frames and orders it wrote, what it told its owner, what it asked of the handler.
import { createPrivateKey } from "node:crypto";
import { RelayHost } from "../../../../../mobile/link-host/relay.mjs";
import { NOW, random } from "./lib.mjs";

const seed = Buffer.alloc(32, 7);
const jwk = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" }).export({ format: "jwk" });
export const KEY = { publicKey: jwk.x, privateKey: jwk.d };
export const GROUP = "G".repeat(43);
export const CONN = "0102030405060708";
export const FROM = "a1a2a3a4a5a6a7a8";
const ROUTES = { hello: 1, pair: 2, session: 3, rpc: 4, join: 5, profile: 6 };

export const frame = ({ conn = CONN, from = FROM, id, route = "rpc", session = "ok", body = "" }) => {
  const text = Buffer.from(session, "latin1");
  const payload = Buffer.from(body, "hex");
  const out = Buffer.alloc(23 + text.length + payload.length);
  Buffer.from(conn, "hex").copy(out, 0);
  Buffer.from(from, "hex").copy(out, 8);
  out[16] = 1;
  out.writeUInt32BE(id, 17);
  out[21] = ROUTES[route];
  out[22] = text.length;
  text.copy(out, 23);
  payload.copy(out, 23 + text.length);
  return out;
};
const small = (conn, from, type, id) => {
  const out = Buffer.alloc(id === undefined ? 17 : 21);
  Buffer.from(conn, "hex").copy(out, 0);
  Buffer.from(from, "hex").copy(out, 8);
  out[16] = type;
  if (id !== undefined) out.writeUInt32BE(id, 17);
  return out;
};

/** Runs one scenario with the JavaScript class and answers what each step did. */
export async function play(scenario) {
  const { setup, steps } = scenario;
  let clock = NOW;
  let counter = 0;
  const timers = [];
  const hooks = [];
  const served = [];
  const signals = [];
  const dials = [];
  const results = [];
  const sockets = new Map();
  const wire = new Map();
  const pending = new Map();
  const pongs = [];
  let keep = false;
  let attempts = 0;
  class Socket {
    constructor(url, protocols) {
      attempts++;
      if ((setup.failDials ?? []).includes(attempts)) throw new Error("dial failed");
      this.id = attempts;
      this.buffered = 0;
      this.dead = false;
      sockets.set(this.id, this);
      wire.set(this.id, []);
      dials.push({ socket: this.id, url, protocols });
    }
    get bufferedAmount() {
      return this.buffered;
    }
    send(data) {
      if (this.dead) throw new Error("The relay socket is closed.");
      if (data === "ping" && keep) pongs.push(this);
      wire.get(this.id).push(typeof data === "string" ? "text:" + data : "bin:" + Buffer.from(data).toString("hex"));
    }
    close(code) {
      wire.get(this.id).push("close:" + (code ?? ""));
    }
  }
  const timerApi = {
    setTimeout: (fn, ms) => {
      const timer = { at: clock + Math.max(0, ms), order: counter++, fn };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      const at = timers.indexOf(timer);
      if (at >= 0) timers.splice(at, 1);
    },
    random: () => setup.random ?? 0.5,
    now: () => clock,
  };
  const host = new RelayHost({
    url: setup.url ?? "https://relay.example.com",
    key: KEY,
    group: GROUP,
    fallbackV2: setup.fallbackV2 !== false,
    WebSocket: Socket,
    timers: timerApi,
    log: (line) => hooks.push("log " + line),
    onChange: (up) => hooks.push("changed " + up),
    onGone: (conn) => hooks.push("gone " + conn),
    onTaken: () => hooks.push("taken"),
    onGithubDelivery: (note) => hooks.push("github-delivery " + JSON.stringify(note)),
    onGithubInstallations: (info) => hooks.push("github-installations " + JSON.stringify(info)),
    getGithubAuthProof: setup.proof ? async (repos) => (hooks.push("proof " + repos.join(",")), setup.proof) : null,
    serve: ({ route, session, body, from, conn, gone, push }) => {
      served.push([route, session, from, conn, Buffer.from(body).toString("hex")].join(" "));
      gone.then(() => signals.push("gone " + session + " " + conn));
      if (session === "ok") return { status: 200, body: Buffer.from("ok:" + route + ":" + Buffer.from(body).toString("utf8")) };
      if (session.startsWith("status:")) return { status: Number(session.slice(7)), body: Buffer.from("x") };
      if (session === "fail") throw new Error("boom");
      if (session === "hang") return new Promise(() => {});
      if (session === "big") return { status: 200, body: Buffer.alloc(7 * 1024 * 1024 + 1000, 1) };
      if (session === "bulk") return { status: 200, body: Buffer.alloc(100 * 1024, 2) };
      if (session === "screen") return { status: 200, body: Buffer.from("screen"), priority: "screen" };
      if (session.startsWith("stream:")) {
        for (let i = 0; i < Number(session.slice(7)); i++) {
          try {
            push.send(Buffer.from("part" + i));
          } catch (error) {
            hooks.push("push " + error.message);
          }
        }
        return { status: 200, body: Buffer.from("streamed") };
      }
      if (session === "slow") return new Promise((resolve) => pending.set("slow", [...(pending.get("slow") ?? []), resolve]));
      return { status: 404, body: Buffer.alloc(0) };
    },
  });
  // With `live`, every ping is answered at once, as a relay that is there would.
  const answerPings = async () => {
    while (pongs.length) {
      const socket = pongs.shift();
      if (!socket.dead && socket.onmessage) socket.onmessage({ data: "pong" });
      await settle();
    }
  };
  const tick = async (ms, live) => {
    keep = live;
    const end = clock + ms;
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!next) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.fn();
      await settle();
      await answerPings();
    }
    clock = end;
    keep = false;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const out = [];
  const sentNotes = [];
  for (const step of steps) {
    dials.length = served.length = signals.length = hooks.length = results.length = 0;
    for (const lines of wire.values()) lines.length = 0;
    const socket = sockets.get(step.s ?? 1);
    if (step.s !== undefined && !socket) {
      out.push({ skipped: true });
      continue;
    }
    const note = (type) => {
      for (const [id, lines] of wire) for (const line of lines) if (line.startsWith("text:{") && line.includes(`"type":"${type}"`)) sentNotes.push(JSON.parse(line.slice(5)));
    };
    switch (step.op) {
      case "start": host.start(); break;
      case "stop": host.stop(); break;
      case "advance": await tick(step.ms, step.live === true); break;
      case "open": socket.onopen?.({}); break;
      case "close": socket.onclose?.({ code: step.code }); break;
      case "req": socket.onmessage?.({ data: frame(step) }); break;
      case "leave": socket.onmessage?.({ data: small(step.conn ?? CONN, step.from ?? FROM, 4) }); break;
      case "ack": socket.onmessage?.({ data: small(step.conn ?? CONN, step.from ?? FROM, 6, step.id) }); break;
      case "text": socket.onmessage?.({ data: step.text }); break;
      case "raw": socket.onmessage?.({ data: step.size ? Buffer.alloc(step.size) : Buffer.from(step.hex, "hex") }); break;
      case "buffered": socket.buffered = step.bytes; break;
      case "dead": socket.dead = true; break;
      case "release": {
        const resolve = pending.get("slow")?.shift();
        resolve?.({ status: step.status, body: Buffer.from(step.body ?? "", "hex"), priority: step.priority });
        break;
      }
      case "gh": {
        const call = host[step.fn](...(step.args ?? []));
        Promise.resolve(call).then((value) => results.push({ label: step.label, value }), (error) => results.push({ label: step.label, error: String(error?.message ?? error) }));
        break;
      }
      case "gh-set": host[step.fn](...step.args); break;
      case "gh-reply": {
        // The host's own note with this type is answered with the request id it used.
        const last = [...sentNotes].reverse().find((one) => one.type === step.type);
        socket.onmessage?.({ data: JSON.stringify({ requestId: last?.requestId, ...step.reply }) });
        break;
      }
      default: throw new Error("unknown step " + step.op);
    }
    await settle();
    // A timer of no time fires on its own, without a moment having to pass.
    await tick(0, false);
    for (const type of ["github-subscribe", "github-token", "github-claim", "github-installations-list", "github-unbind"]) note(type);
    const normalize = (line) => line.replace(/"requestId":"[^"]*"/g, '"requestId":"ID"').replace(/"sig":"[^"]*"/g, '"sig":"SIG"').replace(/"time":\d+/g, '"time":T').replace(/"exp":\d+/g, '"exp":T');
    const frames = {};
    for (const [id, lines] of wire) if (lines.length) frames[id] = lines.map((line) => (line.startsWith("text:{") ? normalize(line) : line));
    const pressure = host.pressure();
    out.push({
      dials: dials.map((dial) => ({ socket: dial.socket, url: dial.url, protocols: dial.protocols })),
      wire: frames,
      hooks: hooks.map((line) => normalize(line)),
      served: [...served],
      signals: [...signals].sort(),
      results: JSON.parse(JSON.stringify(results)),
      connected: host.connected,
      taken: host.taken,
      pressure: JSON.parse(JSON.stringify(pressure)),
      installations: host.githubInstallations?.length ?? 0,
    });
  }
  host.stop();
  return out;
}

// ── Scenarios ────────────────────────────────────────────────────────────────────────────────

const up = (extra = []) => [{ op: "start" }, { op: "open", s: 1 }, { op: "advance", ms: 0 }, { op: "open", s: 2 }, ...extra];
const req = (s, id, session = "ok", extra = {}) => ({ op: "req", s, id, session, ...extra });

function fixed() {
  const list = [];
  const add = (name, steps, setup = {}) => list.push({ name, setup, steps });
  add("connect and heartbeat", up([{ op: "advance", ms: 4_999 }, { op: "advance", ms: 1 }, { op: "text", s: 1, text: "pong" }, { op: "advance", ms: 5_000 }, { op: "advance", ms: 3_999 }, { op: "advance", ms: 1 }, { op: "advance", ms: 750 }, { op: "advance", ms: 5_000 }]));
  add("every route", up(["hello", "pair", "session", "rpc", "join", "profile"].map((route, index) => req(1, index + 1, "ok", { route, body: "6162" }))));
  add("replay and acknowledgement", up([req(1, 1), req(2, 1), { op: "ack", s: 1, id: 1 }, req(1, 1), { op: "ack", s: 1, id: 99 }, { op: "leave" }, { op: "leave", conn: "ffffffffffffffff" }, req(1, 1)]));
  add("a request on the standby reseats it", up([req(1, 1, "slow"), req(2, 1, "slow"), req(2, 2), { op: "release", status: 200, body: "6f6b" }, { op: "advance", ms: 100 }]));
  add("many requests", up([...Array.from({ length: 10 }, (_, index) => req(1, index + 1, "hang")), { op: "leave" }]));
  add("many phones", up([...Array.from({ length: 66 }, (_, index) => req(1, 1, "hang", { conn: "00000000000000" + index.toString(16).padStart(2, "0") })), { op: "leave", conn: "0000000000000001" }, req(1, 1, "hang", { conn: "00000000000000aa" })]));
  add("handler failures", up([req(1, 1, "fail"), req(1, 2, "status:403"), req(1, 3, "status:0"), req(1, 4, "none")]));
  add("big and bulk and screen", up([req(1, 1, "big"), req(1, 2, "bulk"), req(1, 3, "screen"), { op: "buffered", s: 1, bytes: 300_000 }, req(1, 4, "bulk"), req(1, 5, "screen"), req(1, 6), { op: "advance", ms: 20 }, { op: "buffered", s: 1, bytes: 0 }, { op: "advance", ms: 20 }, { op: "advance", ms: 2000 }]));
  add("follow parts", up([req(1, 1, "stream:3"), { op: "buffered", s: 1, bytes: 300_000 }, req(1, 2, "stream:2"), { op: "buffered", s: 1, bytes: 0 }, { op: "advance", ms: 40 }]));
  add("the active seat drops", up([req(1, 1), req(2, 2, "slow"), { op: "close", s: 1, code: 1006 }, { op: "advance", ms: 0 }, { op: "release", status: 200, body: "01" }, { op: "advance", ms: 1000 }, { op: "open", s: 3 }, { op: "advance", ms: 2000 }]));
  add("both seats drop and the grace ends", up([req(1, 1, "hang"), { op: "close", s: 1, code: 1006 }, { op: "close", s: 2, code: 1006 }, { op: "advance", ms: 14_999 }, { op: "advance", ms: 1 }, { op: "advance", ms: 3000 }]));
  add("both seats drop and come back inside the grace", up([req(1, 1, "slow"), { op: "close", s: 1, code: 1006 }, { op: "close", s: 2, code: 1006 }, { op: "advance", ms: 1000 }, { op: "open", s: 3 }, { op: "advance", ms: 100 }, { op: "release", status: 200, body: "aa" }, { op: "advance", ms: 100 }]));
  add("taken three times", [{ op: "start" }, { op: "open", s: 1 }, { op: "advance", ms: 0 }, { op: "close", s: 1, code: 4000 }, { op: "advance", ms: 60_000 }, { op: "open", s: 3 }, { op: "close", s: 3, code: 4000 }, { op: "advance", ms: 60_000 }, { op: "open", s: 4 }, { op: "close", s: 4, code: 4000 }, { op: "advance", ms: 599_999 }, { op: "advance", ms: 1 }, { op: "open", s: 5 }, { op: "advance", ms: 30_000 }, { op: "advance", ms: 1 }]);
  add("v2 fallback", [{ op: "start" }, { op: "close", s: 1, code: 1006 }, { op: "open", s: 2 }, req(2, 1), req(2, 2, "hang"), { op: "advance", ms: 24_999 }, { op: "advance", ms: 1 }, { op: "text", s: 2, text: "pong" }, { op: "advance", ms: 25_000 }, { op: "advance", ms: 10_000 }, { op: "advance", ms: 100 }, { op: "open", s: 3 }]);
  add("v2 does not fall back when told not to", [{ op: "start" }, { op: "close", s: 1, code: 1006 }, { op: "advance", ms: 2000 }, { op: "advance", ms: 4000 }], { fallbackV2: false });
  add("a dial that throws", [{ op: "start" }, { op: "advance", ms: 2000 }, { op: "open", s: 2 }, { op: "advance", ms: 0 }], { failDials: [1] });
  add("a standby dial that throws", up([{ op: "advance", ms: 2000 }]), { failDials: [2] });
  add("backoff doubles and restarts", [{ op: "start" }, ...Array.from({ length: 9 }, () => [{ op: "close", s: 1, code: 1006 }]).flat().slice(0, 1), { op: "advance", ms: 10_000 }, { op: "close", s: 2, code: 1006 }, { op: "advance", ms: 10_000 }, { op: "close", s: 3, code: 1006 }, { op: "advance", ms: 10_000 }, { op: "close", s: 4, code: 1006 }, { op: "advance", ms: 10_000 }, { op: "close", s: 5, code: 1006 }, { op: "advance", ms: 100_000 }], { random: 1 });
  add("bad frames", up([{ op: "raw", s: 1, hex: "00" }, { op: "raw", s: 1, hex: "0102030405060708a1a2a3a4a5a6a7a801" }, { op: "raw", s: 1, size: 7 * 1024 * 1024 }, { op: "raw", s: 1, hex: "0102030405060708a1a2a3a4a5a6a7a8010000000109ff" }, { op: "raw", s: 1, hex: "0102030405060708a1a2a3a4a5a6a7a801000000010405" }, { op: "text", s: 1, text: "hello" }, { op: "text", s: 1, text: "{bad" }, req(1, 5), { op: "raw", s: 1, hex: "0102030405060708a1a2a3a4a5a6a7a809" }]));
  add("stop with phones in flight", up([req(1, 1, "hang"), req(1, 2, "slow", { conn: "1111111111111111" }), { op: "stop" }, { op: "advance", ms: 100_000 }, { op: "start" }]));
  add("the relay refuses an address", [{ op: "start" }, { op: "advance", ms: 1000 }], { url: "http://relay.example.com" });
  add("local http is fine", [{ op: "start" }], { url: "http://localhost:8080" });
  add("a write that fails ends the socket", up([{ op: "dead", s: 1 }, req(1, 1), { op: "advance", ms: 100 }]));
  add("an answer for a socket that closed goes to the other", up([req(1, 1, "slow"), { op: "close", s: 1, code: 1001 }, { op: "release", status: 200, body: "01" }, { op: "advance", ms: 10 }]));
  add("github subscribe, renew and replies", [
    ...up(),
    { op: "gh-set", fn: "setGithubRepos", args: [["b/two", "a/one", "bad", "A/One", 5]] },
    { op: "advance", ms: 209_000, live: true },
    { op: "advance", ms: 1000, live: true },
    { op: "gh-set", fn: "setGithubRepos", args: [["a/one", "b/two"]] },
    { op: "gh-set", fn: "setGithubRepos", args: [[]] },
    { op: "advance", ms: 300_000, live: true },
    { op: "gh", fn: "getGithubInstallationToken", args: ["Owner/Repo"], label: "token" },
    { op: "gh-reply", s: 1, type: "github-token", reply: { ok: true, token: " tok1 ", expiresAt: "2030-01-01T00:00:00.000Z" } },
    { op: "gh", fn: "getGithubInstallationToken", args: ["owner/repo"], label: "cached" },
    { op: "gh", fn: "getGithubInstallationToken", args: ["owner/repo", { issues: "read", bad: "x" }], label: "other permissions" },
    { op: "gh-reply", s: 1, type: "github-token", reply: { ok: false } },
    { op: "gh", fn: "getGithubInstallationToken", args: ["not a repo"], label: "bad repo" },
    { op: "gh", fn: "claimGithubDelivery", args: [" d-1 "], label: "claim" },
    { op: "gh-reply", s: 1, type: "github-claim", reply: { ok: true, claimed: true } },
    { op: "gh", fn: "claimGithubDelivery", args: [""], label: "empty claim" },
    { op: "gh", fn: "claimGithubDelivery", args: ["d-2"], label: "claim timeout" },
    { op: "advance", ms: 8000, live: true },
    { op: "gh", fn: "listGithubInstallations", args: [], label: "list" },
    { op: "gh-reply", s: 1, type: "github-installations-list", reply: { ok: true, appSlug: "my-app", installations: [{ id: 5 }, { id: 6, suspended: true }] } },
    { op: "gh", fn: "unbindGithubInstallation", args: [5], label: "unbind" },
    { op: "gh-reply", s: 1, type: "github-unbind", reply: { ok: true, installations: [{ id: 6 }] } },
    { op: "gh", fn: "unbindGithubInstallation", args: [-1], label: "unbind bad" },
    { op: "gh", fn: "unbindGithubInstallation", args: [6], label: "unbind fail" },
    { op: "gh-reply", s: 1, type: "github-unbind", reply: { ok: false, error: "nope" } },
    { op: "text", s: 1, text: JSON.stringify({ type: "github-delivery", id: "x", payload: { a: 1 } }) },
    { op: "text", s: 1, text: JSON.stringify({ type: "github-installations", appSlug: "other-app", installations: [{ id: 9 }] }) },
    { op: "gh", fn: "hasLiveGithubBinding", args: [], label: "binding" },
    { op: "gh", fn: "createGithubInstallUrl", args: [], label: "install url shape" },
  ]);
  add("github proof is sent only when allowed and unbound", [
    ...up(),
    { op: "gh-set", fn: "setGithubAllowUserTokenProof", args: [true] },
    { op: "gh-set", fn: "setGithubRepos", args: [["a/one"]] },
    { op: "gh-reply", s: 1, type: "github-installations-list", reply: { ok: true, appSlug: "x", installations: [] } },
    { op: "advance", ms: 100, live: true },
    { op: "gh-set", fn: "setGithubInstallations", args: [[{ id: 1 }]] },
    { op: "gh-set", fn: "setGithubRepos", args: [["a/one", "c/three"]] },
  ], { proof: { githubToken: " gh-secret ", repoTokens: { "a/one": "t" } } });
  add("github proof as a plain string", [...up(), { op: "gh-set", fn: "setGithubAllowUserTokenProof", args: [true] }, { op: "gh-set", fn: "setGithubRepos", args: [["a/one"]] }, { op: "gh-reply", s: 1, type: "github-installations-list", reply: { ok: true, installations: [{ id: 1 }] } }, { op: "advance", ms: 100, live: true }], { proof: " plain " });
  return list;
}

function fuzz(seedValue) {
  const rng = random(seedValue);
  const sessions = ["ok", "ok", "hang", "slow", "fail", "status:429", "bulk", "screen", "stream:2", "none"];
  const conns = ["0102030405060708", "1111111111111111", "2222222222222222"];
  const steps = [{ op: "start" }];
  for (let i = 0; i < 40; i++) {
    const roll = rng.next();
    const s = rng.between(1, 6);
    if (roll < 0.1) steps.push({ op: "open", s });
    else if (roll < 0.17) steps.push({ op: "close", s, code: rng.pick([1006, 1000, 1001, 4000, 4000, 4010]) });
    else if (roll < 0.5) steps.push({ op: "req", s, id: rng.between(1, 6), session: rng.pick(sessions), conn: rng.pick(conns), route: rng.pick(["rpc", "rpc", "hello", "session", "profile"]), body: rng.chance(0.3) ? "00".repeat(rng.between(1, 70_000)) : "" });
    else if (roll < 0.58) steps.push({ op: "ack", s, id: rng.between(1, 6), conn: rng.pick(conns) });
    else if (roll < 0.63) steps.push({ op: "leave", s, conn: rng.pick(conns) });
    else if (roll < 0.7) steps.push({ op: "release", status: rng.pick([200, 200, 500]), body: "aabb", priority: rng.pick([undefined, "bulk", "screen"]) });
    else if (roll < 0.75) steps.push({ op: "buffered", s, bytes: rng.pick([0, 0, 70_000, 150_000, 200_000, 300_000, 3_000_000]) });
    else if (roll < 0.78) steps.push({ op: "text", s, text: rng.pick(["pong", "pong", "ping", "{}"]) });
    else if (roll < 0.8) steps.push({ op: "dead", s });
    else steps.push({ op: "advance", ms: rng.pick([0, 20, 250, 1000, 4000, 5000, 15_000, 30_000, 61_000, 300_001]), live: rng.chance(0.4) });
  }
  steps.push({ op: "advance", ms: 400_000 }, { op: "stop" });
  return { name: "fuzz " + seedValue, setup: { random: rng.pick([0, 0.5, 1]), failDials: rng.chance(0.2) ? [rng.between(1, 4)] : [], fallbackV2: rng.chance(0.8) }, steps };
}

export async function generate() {
  const scenarios = [...fixed()];
  for (let seed = 1; seed <= 120; seed++) scenarios.push(fuzz(seed));
  const cases = [];
  for (const one of scenarios) cases.push({ name: one.name, setup: one.setup, steps: one.steps, out: await play(one) });
  return cases;
}
