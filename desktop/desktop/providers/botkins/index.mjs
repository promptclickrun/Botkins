import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelProvider } from "../provider.mjs";
import { SessionStore } from "../sessions.mjs";
import { Gate } from "./gate.mjs";
import { BotkinsHarnessSession } from "./session.mjs";

export { BotkinsHarnessSession };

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
export class BotkinsHarnessProvider extends ModelProvider {
  id = BOTKINS_ID;
  name = "Botkins";
  description = "The Botkins harness: every model and plan in the app itself, with nothing to install.";
  /** A harness, not a model provider: Providers lists it with Pi and OMP, never among the models. */
  harness = true;

  constructor({ dataDir, env, toolsFor, gateFor, mcpFor }) {
    super();
    this.env = env;
    this.agentDir = join(dataDir, "agent");
    this.sessionDir = join(dataDir, "sessions");
    mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
    this.sessions = new SessionStore(join(dataDir, "sessions.json"));
    this.live = new Map();
    this.toolsFor = toolsFor ?? (async (...args) => (await import("./tools.mjs")).sessionTools(...args));
    this.gateFor = gateFor ?? (session => new Gate(session));
    this.mcpFor = mcpFor ?? (async (...args) => (await import("./mcp.mjs")).mcpServers(...args));
  }

  /** Nothing to find: the Pi libraries ship with Botkins and run in this process. */
  async locate() { return "in-process"; }
  async version() { return this.name + " " + VERSION; }
  async status() { return { installed: true, version: VERSION, connected: true, signIn: null, signOut: false }; }

  async openSession(spec) {
    let session = this.live.get(spec.sessionId);
    if (session?.sending) throw new Error("This conversation is already working.");
    if (session && (!session.closed || !session.compatible(spec))) {
      await this.releaseSession(spec.sessionId);
      session = null;
    }
    if (session) await session.reopen(spec);
    else session = new BotkinsHarnessSession(this, spec);
    this.live.set(session.id, session);
    this.touch(session);
    return session;
  }

  /** Drops idle SDK resources without deleting the saved conversation. */
  touch(session) {
    clearTimeout(session.idleTimer);
    if (this.live.get(session.id) !== session) return;
    session.idleTimer = setTimeout(() => { void this.releaseSession(session.id); }, IDLE_MS);
    session.idleTimer.unref();
  }

  async releaseSession(id, { busy = false } = {}) {
    const session = this.live.get(id);
    if (!session) return;
    if (session.sending) { if (busy) session.stale = true; return; }
    this.live.delete(id);
    clearTimeout(session.idleTimer);
    await session.release();
  }

  async releaseSessions(options) {
    await Promise.all([...this.live.keys()].map(id => this.releaseSession(id, options)));
  }

  async deleteSession(id) {
    await this.live.get(id)?.abort();
    await this.releaseSession(id, { busy: true });
    const record = this.sessions.get(id);
    if (record?.ref) rmSync(record.ref, { force: true });
    this.sessions.delete(id);
  }

  sessionFiles() { return null; }
  async suspend() { await this.stop(); }
  async stop() {
    await Promise.all([...this.live.values()].map(session => session.abort()));
    await this.releaseSessions({ busy: true });
  }
}
