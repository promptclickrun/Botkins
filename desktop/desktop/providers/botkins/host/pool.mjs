import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelProvider } from "../../provider.mjs";
import { SessionStore } from "../../sessions.mjs";
import { Gate } from "../gate.mjs";




/**
 * The version of the Pi libraries Botkins ships, read from their package file. The libraries
 * themselves load only when a session first needs them (session.mjs): importing them takes most of
 * a second and leaves a SIGHUP listener behind, which an app that never uses this harness must
 * not pay for.
 */
const VERSION = (() => {
  try {
    // The package's exports leave out its package.json; its entry is dist/index.js, two levels down.
    const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    return JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8")).version ?? "";
  } catch {
    return "";
  }
})();
export const BOTKINS_ID = "botkins";
const IDLE_MS = 15 * 60 * 1000;

/** Holds a warm Pi session between uses of the same Botkins conversation. */
export class SessionPool extends ModelProvider {
  id = BOTKINS_ID;
  name = "Botkins";
  description = "The Botkins harness: every model and plan in the app itself, with nothing to install.";
  /** A harness, not a model provider: Providers lists it with Pi and OMP, never among the models. */
  harness = true;

  constructor({ dataDir, env, toolsFor, gateFor, mcpFor, store = "sessions.json" }) {
    super();
    this.env = env;
    this.agentDir = join(dataDir, "agent");
    this.sessionDir = join(dataDir, "sessions");
    mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
    this.sessions = new SessionStore(join(dataDir, store));
    this.live = new Map();
    this.ownership = new Map();
    this.deleting = new Map();
    this.toolsFor = toolsFor ?? (async (...args) => (await import("../tools.mjs")).sessionTools(...args));
    this.gateFor = gateFor ?? (session => new Gate(session));
    this.mcpFor = mcpFor ?? (async (...args) => (await import("../mcp.mjs")).mcpServers(...args));
  }

  /** Nothing to find: the Pi libraries ship with Botkins and run in this process. */
  async locate() { return "in-process"; }
  async version() { return this.name + " " + VERSION; }
  async status() { return { installed: true, version: VERSION, connected: true, signIn: null, signOut: false }; }

  /** Runs ownership changes for one conversation in request order. */
  async serialize(id, change) {
    const previous = this.ownership.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(change);
    this.ownership.set(id, next);
    try { return await next; }
    finally { if (this.ownership.get(id) === next) this.ownership.delete(id); }
  }

  async openSession(spec) {
    if (this.deleting.has(spec.sessionId)) throw new Error("This conversation is being deleted.");
    return this.serialize(spec.sessionId, () => this.claim(spec));
  }

  /** Gives each caller its own send method while sharing the underlying runtime. */
  async claim(spec) {
    let session = this.live.get(spec.sessionId);
    if (session?.sending) throw new Error("This conversation is already working.");
    if (session && (!session.closed || !session.compatible(spec))) {
      await this.releaseOwner(session);
      session = null;
    }
    if (session) await session.reopen(spec);
    else session = this.createSession(spec);
    this.live.set(session.id, session);
    this.touch(session);
    if (this.live.size > 8) {
      const oldest = [...this.live.values()].find(other => other !== session && other.closed && !other.sending);
      if (oldest) void this.releaseSession(oldest.id,{expected:oldest});
    }
    const generation = session.generation = Symbol();
    const current = () => session.generation === generation && this.live.get(session.id) === session && !session.closed;
    const wrap = key => (...args) => {
      if (current()) return session[key](...args);
      if (["close", "abort"].includes(key)) return Promise.resolve();
      if (key === "isAlive") return false;
      return Promise.reject(Object.assign(Error("This session is no longer open."), { code: "BOTKINS_SESSION_CLOSED" }));
    };
    return new Proxy({ send: wrap("send") }, {
      get(handle, key) {
        if (Object.hasOwn(handle, key)) return handle[key];
        return typeof session[key] === "function" ? wrap(key) : session[key];
      },
    });
  }

  /** Drops idle SDK resources without deleting the saved conversation. */
  touch(session) {
    clearTimeout(session.idleTimer);
    if (this.live.get(session.id) !== session) return;
    session.idleTimer = setTimeout(() => { void this.releaseSession(session.id, { expected: session }); }, IDLE_MS);
    session.idleTimer.unref();
  }

  async releaseSession(id, { busy = false, expected = this.live.get(id) } = {}) {
    return this.serialize(id, () => this.releaseOwner(expected, busy));
  }

  /** Disposes only the runtime that requested release. */
  async releaseOwner(session, busy = false) {
    if (!session || this.live.get(session.id) !== session) return;
    if (session.sending) { if (busy) session.stale = true; return; }
    session.closed = true;
    this.live.delete(session.id);
    clearTimeout(session.idleTimer);
    await session.release();
  }

  async releaseSessions(options) {
    await Promise.all([...this.live.keys()].map(id => this.releaseSession(id, options)));
  }

  async deleteSession(id) {
    if (this.deleting.has(id)) return this.deleting.get(id);
    const deletion = this.serialize(id, async () => {
      const owner = this.live.get(id);
      if (owner) {
        owner.closed = true;
        await owner.abort();
        await owner.sendDone?.promise;
        await this.releaseOwner(owner);
      }
      const record = this.sessions.get(id);
      if (record?.ref) {
        rmSync(record.ref, { force: true });
        // The meter's lines kept beside the session's file go with it (capabilities/meter.capability.mjs METER_FILE).
        rmSync(record.ref + ".meter.json", { force: true });
      }
      this.sessions.delete(id);
      await this.deleteRemote?.(id);
    });
    this.deleting.set(id, deletion);
    try { await deletion; } finally { this.deleting.delete(id); }
  }

  sessionFiles() { return null; }
  async suspend() { await this.stop(); }
  async stop() {
    await Promise.all([...this.live.values()].map(session => session.abort()));
    await this.releaseSessions({ busy: true });
  }
}
