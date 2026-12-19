// One admission transaction per launch, including shells in a different engine
// process. The database lives beside the workspace, never in a checkout or HOME.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { supervise } from "./supervise.mjs";
import { Verification } from "./verify.mjs";
import { identity, sameProcess, load, scopeUsage, processes } from "./system.mjs";

export const key = value => value ? createHash("sha256").update(String(value)).digest("hex").slice(0, 20) : null;
const terminal = j => j.state === "finished" || j.state === "cleanup uncertain";
const active = j => !terminal(j) && j.state !== "queued";
const types = new Set(["test", "build", "install"]);
const STALE = 30_000;

export function capacity({ cores, pressure, runnable, lag, load1 }) {
  const spare = Math.max(1, cores - 1);
  const demand = runnable ?? load1 ?? 0;
  const factor = Math.max(1, demand / cores, 1 + (pressure ?? 0) / 35, (lag ?? 0) / 60);
  return Math.max(1, Math.floor(spare / factor));
}

export function select(rows, now, last) {
  const queue = rows.filter(j => j.state === "queued" && !j.cancel && types.has(j.kind));
  // FIFO becomes absolute after aging, even under a continuous interactive stream.
  const score = j => now - j.created >= STALE ? 0 : 1 + (j.owner === last ? 2 : 0) + (j.interactive ? 0 : 1);
  return queue.sort((a,b) => score(a) - score(b) || a.created - b.created)[0];
}

export class Compute {
  verification = new Verification(async (signal, { source, ...input }) => {
    const result = await supervise(this, { ...input, signal, input: source, tool: "syntax" });
    signal.throwIfAborted();
    if (result.code == null) throw new Error("Syntax check could not finish.");
    return result.code;
  });
  users = 0;
  // Hold the database through cleanup, even if the workspace has already closed.
  retain() { this.users++; }
  release() { if (!--this.users && this.closing) this.close(); }
  constructor(dir, { sample = load, mode = "Process supervision" } = {}) {
    this.dir = dir;
    this.sample = sample;
    this.mode = mode;
    const root = join(dir, "compute");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, "leases.sqlite"));
    this.db.exec(`PRAGMA busy_timeout=250; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, terminal INTEGER, data TEXT);
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS stopped (key TEXT PRIMARY KEY, created INTEGER);
      CREATE TABLE IF NOT EXISTS calls (token TEXT, tool TEXT, signature TEXT, background INTEGER, created INTEGER);`);
  }
  close() {
    this.closing = true;
    if (this.users) return;
    this.db?.close();
    this.db = null;
  }
  atomic(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  get(name) { return this.db.prepare("SELECT value FROM settings WHERE name=?").get(name)?.value; }
  set(name, value) { this.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(name, String(value)); }
  pressure(busy) {
    // A diagnostics write must never interrupt an interactive turn.
    try { this.set("busy", busy ? Date.now() : 0); } catch {}
  }
  metrics() {
    const sample = { ...this.sample() };
    if (Date.now() - Number(this.get("busy")) < 3000) sample.lag = 150;
    return sample;
  }
  write(row) {
    this.db.prepare("INSERT OR REPLACE INTO jobs VALUES(?,?,?)").run(row.id, Number(terminal(row)), JSON.stringify(row));
    if (terminal(row)) this.db.exec("DELETE FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE terminal=1 ORDER BY rowid DESC LIMIT -1 OFFSET 64)");
  }
  read(id) {
    const row = this.db.prepare("SELECT data FROM jobs WHERE id=?").get(id);
    return row && JSON.parse(row.data);
  }
  live() { return this.db.prepare("SELECT data FROM jobs WHERE terminal=0 ORDER BY rowid").all().map(row => JSON.parse(row.data)); }
  update(id, changes) {
    return this.atomic(() => {
      const job = this.read(id);
      if (!job || terminal(job)) return job;
      Object.assign(job, changes, { heartbeat: Date.now() });
      this.write(job);
      return job;
    });
  }
  view() {
    const metrics = this.metrics();
    const now = Date.now();
    const jobs = this.db.prepare("SELECT data FROM jobs ORDER BY terminal, rowid DESC LIMIT 128").all().map(({ data }) => {
      const { supervisor, heartbeat, cancel, owner, token, orphan, descendantsSeen, ...row } = JSON.parse(data);
      return { ...row, elapsed: (row.ended ?? now) - row.created };
    });
    return { metrics, capacity: capacity(metrics), isolation: this.mode, jobs };
  }
  cancelRun(run) {
    if (run) this.cancel("run", key(run));
  }
  cancelSession(token) {
    if (token) this.cancel("token", key(token));
  }
  cancel(field, value) {
    // Cancel by execution context, never by PID. A service already handed
    // off as background work stays with the provider until explicitly stopped.
    try {
      this.atomic(() => {
        for (const job of this.live()) if (job[field] === value && job.state !== "detached") this.write({ ...job, cancel: true });
        this.db.prepare("INSERT OR REPLACE INTO stopped VALUES(?,?)").run(value, Date.now());
        this.db.exec("DELETE FROM stopped WHERE rowid IN (SELECT rowid FROM stopped ORDER BY rowid DESC LIMIT -1 OFFSET 128)");
      });
    } catch { console.warn("Compute cancellation could not be recorded. Check computer resources."); }
  }
  owns(run, tool) {
    if (!run || !tool || !this.db) return false;
    return this.live().some(j => j.run === key(run) && j.tool === key(tool));
  }
  // Opaque one-shot correlation, including parallel calls within one session.
  note(token, tool, command, background) {
    try {
      this.db.prepare("INSERT INTO calls VALUES(?,?,?,?,?)").run(key(token), key(tool), key(token + command), Number(!!background), Date.now());
      this.db.exec("DELETE FROM calls WHERE rowid IN (SELECT rowid FROM calls ORDER BY rowid DESC LIMIT -1 OFFSET 256)");
    } catch { console.warn("Computer resource attribution is unavailable."); }
  }
  claim(token, command) {
    return this.atomic(() => {
      const row = this.db.prepare("SELECT rowid,tool,background FROM calls WHERE token=? AND signature=? ORDER BY rowid LIMIT 1").get(key(token), key(token + command));
      if (row) this.db.prepare("DELETE FROM calls WHERE rowid=?").run(row.rowid);
      return row;
    });
  }
  async recover() {
    const jobs = this.live();
    if (!jobs.length) return;
    const rows = await processes().catch(() => null);
    for (const row of jobs) {
      const id = row.supervisor;
      const current = id && (process.platform === "linux" ? await identity(id.pid) : rows?.find(p => p.pid === id.pid));
      if (!row.orphan && sameProcess(id, current)) continue;
      if ((!id || !rows) && Date.now() - row.heartbeat < STALE) continue;
      const scope = row.scope && scopeUsage(row.id, true);
      const alive = scope?.populated || rows?.some(p => sameProcess(row.root, p) || row.descendantsSeen?.some(c => sameProcess(c,p)));
      this.atomic(() => {
        const job = this.read(row.id);
        if (!job || terminal(job) || job.heartbeat !== row.heartbeat) return;
        // Lost ownership never authorizes a signal. Keep charging observed
        // survivors and sweep again on the next admission or owner read.
        if (alive) this.write({ ...job, state: job.background ? "detached" : "draining", reason: "Waiting for surviving processes" });
        else this.write({ ...job, state: job.state === "queued" || scope ? "finished" : "cleanup uncertain", ended: Date.now(), reason: null, descendantsSeen: [] });
      });
    }
  }
  async acquire(input, signal) {
    signal?.throwIfAborted();
    const id = randomUUID();
    const heavy = types.has(input.kind);
    const ref = name => /^[a-f0-9]{20}$/.test(input.refs?.[name]) ? input.refs[name] : key(input[name]);
    const supervisor = await (this.identity ??= identity().catch(() => null));
    const job = {
      id, kind: heavy ? input.kind : "unknown", host: key(this.dir),
      project: ref("project"), bot: ref("bot"), chat: ref("chat"),
      run: ref("run"), tool: input.claim?.tool ?? key(input.tool), worktree: key(input.cwd),
      owner: ref("bot") || ref("project") || ref("chat") || key("host"),
      interactive: !!input.interactive, background: !!(input.background || input.claim?.background),
      token: key(input.token), supervisor, created: Date.now(), heartbeat: Date.now(), state: "queued", workers: 0,
      cpuMs: 0, memory: 0, progress: 0, descendants: 0, reason: "Waiting for compute capacity",
    };
    this.write(job);
    const update = changes => this.update(id, changes);
    const finish = (uncertain = false) => update({ state: uncertain ? "cleanup uncertain" : "finished", ended: Date.now(), reason: null, descendantsSeen: [] });
    try {
      let retry = 0;
      for (;;) {
        signal?.throwIfAborted();
        if (retry && retry % 16 === 0) await this.recover();
        const metrics = heavy && this.metrics();
        const available = heavy ? capacity(metrics) : 0;
        const grant = this.atomic(() => {
          const current = this.read(id);
          const stopped = this.db.prepare("SELECT 1 FROM stopped WHERE key IN (?,?) AND created>?").get(job.run, job.token, Date.now() - 60_000);
          if (!current || current.cancel || stopped || terminal(current)) throw new Error("Execution cancelled");
          let workers = 0;
          if (heavy) {
            const rows = this.live();
            const used = rows.reduce((n, j) => n + (active(j) ? j.workers : 0), 0);
            if (available <= used || select(rows, Date.now(), this.get("last"))?.id !== id) return null;
            // Leave room for a second owner. Older leases are never resized.
            // Native shells without an argv hook can fan out to the whole host.
            if (input.exclusive && used) return null;
            workers = input.exclusive ? metrics.cores : Math.min(available - used, Math.ceil(available / 2), input.requested || Infinity);
            this.set("last", current.owner);
          }
          this.write({ ...current, workers, reason: null, state: "running", started: Date.now() });
          return { id, workers, update, finish, background: job.background, cancelled: () => !!this.read(id)?.cancel };
        });
        if (grant) return grant;
        await delay(Math.min(500, 40 * ++retry), undefined, { signal });
      }
    } catch (e) { finish(); throw e; }
  }
}
