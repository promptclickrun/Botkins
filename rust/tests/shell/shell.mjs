// The desktop app as the host meets it, without Electron: it starts the host, says what it is, has
// the keys, and makes a window's calls. The contract is crates/bk-proto/src/shell.rs.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const rust = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const target = process.env.CARGO_TARGET_DIR || join(rust, "target");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** The host under test: a debug build of this checkout, or BOTKINS_TEST_HOST (a Windows build, say). */
export const HOST = process.env.BOTKINS_TEST_HOST || join(target, "debug", process.platform === "win32" ? "botkins-host.exe" : "botkins-host");
/** A home of the test's own, under either system's name. */
export const homeOf = (root) => ({ HOME: join(root, "home"), USERPROFILE: join(root, "home") });

/** One side of a connection between two processes of the host: requests, replies, events, aborts. */
export class Peer {
  constructor(socket, { request = () => { throw new Error("Unknown request"); }, event = () => {} } = {}) {
    Object.assign(this, { socket, onRequest: request, onEvent: event, next: 1, waiting: new Map(), closed: false });
    let held = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      held = Buffer.concat([held, chunk]);
      while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
        const frame = held.subarray(4, 4 + held.readUInt32BE(0));
        held = held.subarray(4 + frame.length);
        void this.take(frame);
      }
    });
    this.ended = new Promise((done) => socket.once("close", () => {
      this.closed = true;
      for (const { fail } of this.waiting.values()) fail(Object.assign(new Error("The connection closed."), { code: "DISCONNECTED" }));
      this.waiting.clear();
      done();
    }));
    socket.on("error", () => {});
  }
  send(envelope, bytes) {
    const text = Buffer.from(JSON.stringify(envelope));
    const body = bytes?.length ? Buffer.concat([Buffer.from([0]), size(text.length), text, bytes]) : text;
    this.socket.write(Buffer.concat([size(body.length), body]));
  }
  request(method, params = {}, bytes) {
    const id = this.next++;
    return new Promise((done, fail) => {
      if (this.closed) return fail(Object.assign(new Error("The connection closed."), { code: "DISCONNECTED" }));
      this.waiting.set(id, { done, fail });
      this.send({ kind: "request", id, method, params }, bytes);
    });
  }
  event(method, params = {}) {
    this.send({ kind: "event", id: this.next++, method, params });
  }
  async take(frame) {
    let bytes = Buffer.alloc(0);
    if (frame[0] === 0) {
      const end = 5 + frame.readUInt32BE(1);
      bytes = frame.subarray(end);
      frame = frame.subarray(5, end);
    }
    const said = JSON.parse(frame.toString("utf8"));
    if (said.kind === "reply") {
      const wait = this.waiting.get(said.id);
      this.waiting.delete(said.id);
      if (said.ok) wait?.done(bytes.length ? { value: said.value, bytes } : (said.value ?? null));
      else wait?.fail(Object.assign(new Error(said.error), { code: said.code }));
    } else if (said.kind === "event") this.onEvent(said.method, said.params);
    else if (said.kind === "request") {
      try {
        this.send({ kind: "reply", id: said.id, ok: true, value: (await this.onRequest(said.method, said.params)) ?? null });
      } catch (error) {
        this.send({ kind: "reply", id: said.id, ok: false, error: error.message, code: error.code });
      }
    }
  }
}
const size = (n) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};

/** What the desktop app would answer. `asked` keeps it all; the keys are only turned around. */
export function desk({ guarded = true } = {}) {
  const asked = [];
  const told = [];
  const request = async (method, params) => {
    asked.push([method, params]);
    if (method === "shell.wrap") return { data: "wrapped:" + Buffer.from(params.text).reverse().toString("base64") };
    if (method === "shell.unwrap") return { text: params.data.startsWith("wrapped:") ? Buffer.from(params.data.slice(8), "base64").reverse().toString() : null };
    if (method === "shell.state") return true;
    if (method === "shell.chooseSave") return { path: null };
    if (method === "shell.screen" && params.op === "displays") return { displays: [{ id: "1", label: "Test display", width: 800, height: 600, primary: true }] };
    return {};
  };
  return { asked, told, request, event: (method, params) => told.push([method, params]), attach: { version: "0.0.1", electron: "42", chrome: "150", packaged: false, guarded, documents: "/tmp", notifies: true, window: { open: true, visible: false, focused: false } } };
}

/** Starts the host as the app does, and attaches. */
export async function startShell({ root, args = ["--trial", "--link-port", "0"], env = {}, sides = desk() }) {
  const child = spawn(HOST, ["--root", root, "run", "--shell", ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...homeOf(root), BOTKINS_LINK_BIND: "127.0.0.1", BOTKINS_LOG: "info", ...env } });
  let log = "";
  child.stderr.on("data", (chunk) => (log += chunk));
  const line = await new Promise((done, fail) => {
    createInterface({ input: child.stdout }).once("line", done);
    child.once("exit", (code) => fail(new Error("The host ended (" + code + ").\n" + log.slice(-2000))));
  });
  const started = JSON.parse(line);
  const attach = async () => {
    for (const end = Date.now() + 30000; ; await sleep(50)) {
      const socket = connect(started.socket);
      const there = await new Promise((done) => (socket.once("connect", () => done(true)), socket.once("error", () => done(false))));
      if (there) {
        const peer = new Peer(socket, sides);
        try {
          await peer.request("hello", { role: "shell", pid: process.pid, version: "0.0.1", boot: readFileSync(started.boot, "utf8") });
          const facts = await peer.request("window.attach", sides.attach);
          return { peer, facts };
        } catch (error) {
          if (error.code !== "DISCONNECTED") throw error;
        }
      }
      if (Date.now() > end) throw new Error("The workspace isn't there.\n" + log.slice(-3000));
    }
  };
  const ended = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
  return { child, started, attach, ended, log: () => log, call: async (peer, name, ...args) => peer.request("window.call", { from: "main", name, args }) };
}
