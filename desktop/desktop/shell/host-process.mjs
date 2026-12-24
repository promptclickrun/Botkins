// Starts the Botkins host (the Rust program `botkins-host`), connects to it, and keeps the
// connection (rust/crates/bk-proto/src/shell.rs, "The start").
//
//   1. start `botkins-host --root <folder> run --shell` with pipes for its input and output;
//   2. read the one line it prints, { socket, boot, pid, version };
//   3. connect to the socket (trying again until it answers), say `hello` as `shell` with the secret
//      in the file `boot`, and send `window.attach`, which is answered when the workspace is open;
//   4. when the connection closes and the host is still there (the workspace was started again),
//      do 3 again; when the host itself ends, start it again, a few times, and then say so;
//   5. when a call waits long for its answer, ask the host's first process to look whether the
//      workspace is stuck (rust/crates/bk-rt/src/look.rs). It is started again if it is.
//
// When the app ends: `shell.quit`, then the host's input closes, and after a few seconds a signal.
// The host's own log lines go to a file in the app's log folder, and nothing else of it is kept.
//
// This file imports nothing of Electron.
import { spawn as spawnProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { electronNodeExecutable } from "../electron-node.mjs";
import { Peer } from "./ipc.mjs";

/** The protocol this shell speaks (rust/crates/bk-proto/src/lib.rs, PROTOCOL). */
export const PROTOCOL = 1;
export const ATTACH = "window.attach";
export const QUIT = "shell.quit";
export const HELLO = "hello";

const PROGRAM = process.platform === "win32" ? "botkins-host.exe" : "botkins-host";
const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Where the host program is. In order: BOTKINS_HOST_BIN; the program that was packaged with the
 * app (in its resources folder); a release build in this checkout; a debug build in this checkout.
 * @returns the path, or null when there is none.
 */
export function hostBinary({ env = process.env, resourcesPath = process.resourcesPath, repo = REPO, exists = existsSync } = {}) {
  const named = env.BOTKINS_HOST_BIN;
  if (named) return exists(named) ? named : null;
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, "host", PROGRAM), join(resourcesPath, PROGRAM)] : []),
    join(repo, "rust", "target", "release", PROGRAM),
    join(repo, "rust", "target", "debug", PROGRAM),
  ];
  return candidates.find((path) => exists(path)) ?? null;
}

/** The command line after the program: the app's data folder is the root, a trial run says so. */
export function hostArgs({ root, trial }) {
  // A folder that is named by hand is a trial for the host unless `--live` says otherwise.
  return ["--root", root, "run", "--shell", trial ? "--trial" : "--live"];
}

/** A log file in a folder, which is cut to its last run when it has grown large. Nothing is written but what is given. */
export function openLog(dir, name = "host.log", { limit = 2 * 1024 * 1024 } = {}) {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    try {
      if (statSync(file).size > limit) renameSync(file, file + ".1");
    } catch {
      // No log yet.
    }
    const out = createWriteStream(file, { flags: "a", mode: 0o600 });
    out.on("error", () => {});
    return { file, write: (text) => out.write(text), end: () => out.end() };
  } catch {
    return { file: null, write() {}, end() {} };
  }
}

/** What a person is told when the host cannot run. Plain words; the log is where the details are. */
export const SAYINGS = {
  missing: "Botkins' background program is missing from this copy of the app. Install Botkins again to fix this.",
  refused: "This computer would not run Botkins' background program. Install Botkins again, or allow it in your security settings.",
  failing: "Botkins' background program keeps stopping. Quit Botkins and open it again. If this keeps happening, send the log file.",
  mismatch: "This copy of Botkins and its background program are from different versions. Install Botkins again to fix this.",
  slow: "Botkins is taking a long time to start. It keeps trying.",
};

const READ_BOOT = (path) => readFileSync(path, "utf8").trim();

function connectSocket(path) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path);
    socket.once("connect", () => {
      socket.removeListener("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/**
 * @param options.program    The host program, or null when there is none.
 * @param options.prefix     Arguments before the usual ones (a test starts a script this way).
 * @param options.root       The app's data folder.
 * @param options.trial      A run on a folder of its own.
 * @param options.version    This app's version.
 * @param options.logDir     The app's log folder.
 * @param options.handlers   { request, event }: what the host asks and tells (ipc.mjs, Peer).
 * @param options.attach     () → what `window.attach` carries now.
 * @param options.onAttached ({ peer, facts, hello }) → void. Each time the workspace answers `window.attach`.
 * @param options.onDetached () → void. Each time the connection was lost.
 * @param options.onProblem  ({ kind, text, fatal }) → void. The host cannot start or keeps failing.
 */
export class HostProcess {
  constructor({
    program,
    prefix = [],
    root,
    trial = false,
    version,
    logDir,
    handlers,
    attach,
    onAttached = () => {},
    onDetached = () => {},
    onProblem = () => {},
    spawn = spawnProcess,
    connect = connectSocket,
    readBoot = READ_BOOT,
    env = process.env,
    patienceMs = 30_000,
    startMs = 60_000,
    quitMs = 8_000,
    inputMs = 3_000,
    signalMs = 2_000,
    slowMs = 10_000,
    failuresAllowed = 3,
    failureWindowMs = 60_000,
  }) {
    Object.assign(this, { program, prefix, root, trial, version, logDir, handlers, attach, onAttached, onDetached, onProblem, spawn, connect, readBoot, env });
    this.times = { patienceMs, startMs, quitMs, inputMs, signalMs, slowMs, failuresAllowed, failureWindowMs };
    this.child = null;
    this.peer = null;
    this.stopping = false;
    this.failures = [];
    this.timers = new Set();
    this.waiting = new Set();
    this.log = null;
    this.exited = null;
    this.running = null;
  }

  /** True while a connection is up and attached. */
  get attached() {
    return !!this.peer && !this.peer.isClosed && this.ready === true;
  }

  /**
   * Waits for the workspace while it is started again, which takes about a second: true once it is
   * attached, false when it isn't within `ms` or the host is over.
   */
  attachedWithin(ms) {
    if (this.attached || this.stopping || this.over) return Promise.resolve(this.attached);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve(this.attached);
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }

  /** Lets those who wait for the workspace go on. */
  release() {
    for (const done of [...this.waiting]) done();
  }

  /** Starts the host and keeps it going. Resolves with the first attach, or null when the host could not start. */
  start() {
    this.running ??= this.supervise();
    return this.firstAttach ?? (this.firstAttach = new Promise((resolve) => (this.resolveFirst = resolve)));
  }

  sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(entry);
        resolve();
      }, ms);
      const entry = { timer, resolve };
      this.timers.add(entry);
    });
  }

  wake() {
    for (const { timer, resolve } of this.timers) {
      clearTimeout(timer);
      resolve();
    }
    this.timers.clear();
  }

  problem(kind, fatal = false) {
    try {
      this.onProblem({ kind, text: SAYINGS[kind], fatal, log: this.log?.file ?? null });
    } catch {
      // The app's own handler is not the host's business.
    }
  }

  async supervise() {
    this.log = openLog(this.logDir);
    try {
      while (!this.stopping) {
        const started = await this.launch();
        if (!started) {
          if (!this.stopping) this.problem(this.lastKind ?? "failing", true);
          break;
        }
        await this.serve(started);
        if (this.stopping) break;
        // The host itself ended: again, unless it keeps doing so.
        const now = Date.now();
        this.failures = this.failures.filter((at) => now - at < this.times.failureWindowMs);
        this.failures.push(now);
        if (this.failures.length >= this.times.failuresAllowed) {
          this.problem("failing", true);
          break;
        }
        // Quietly the first times: the log has it.
        this.log.write(`[shell ${new Date().toISOString()}] the host ended; starting it again\n`);
        await this.sleep(500 * this.failures.length);
      }
    } finally {
      this.over = true;
      this.release();
      this.resolveFirst?.(null);
      this.log?.end();
    }
  }

  /** Runs the program and reads its line. Null when it could not start (and `lastKind` says why). */
  async launch() {
    this.lastKind = null;
    if (!this.program) {
      this.lastKind = "missing";
      return null;
    }
    const env = { ...this.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // For the few tools that are written for Node, on a computer that has none: this app runs them.
    if (process.versions.electron) env.BOTKINS_APP_NODE = electronNodeExecutable();
    let child;
    try {
      child = this.spawn(this.program, [...this.prefix, ...hostArgs({ root: this.root, trial: this.trial })], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
    } catch (error) {
      this.lastKind = error?.code === "ENOENT" ? "missing" : "refused";
      this.log.write(`[shell] could not start: ${error?.code ?? error?.message}\n`);
      return null;
    }
    this.child = child;
    this.hasEnded = false;
    this.log.write(`[shell ${new Date().toISOString()}] started the host (pid ${child.pid ?? "?"})\n`);
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk) => this.log.write(chunk));
    this.exited = new Promise((resolve) => {
      let done = false;
      const end = (code, signal) => {
        if (done) return;
        done = true;
        this.hasEnded = true;
        resolve({ code, signal });
      };
      child.once("exit", end);
      child.once("error", (error) => {
        this.lastKind = error?.code === "ENOENT" ? "missing" : "refused";
        this.log.write(`[shell] the host could not run: ${error?.code ?? error?.message}\n`);
        end(null, null);
      });
    });
    return this.readStarted(child);
  }

  /** The first line of the host's output, as JSON, or null when it ends or says nothing in time. */
  readStarted(child) {
    return new Promise((resolve) => {
      let text = "";
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.removeAllListeners("data");
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), this.times.startMs);
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        text += chunk;
        const end = text.indexOf("\n");
        if (end < 0) return;
        try {
          const line = JSON.parse(text.slice(0, end));
          finish(line && typeof line.socket === "string" && typeof line.boot === "string" ? line : null);
        } catch {
          finish(null);
        }
      });
      this.exited.then(() => finish(null));
    }).then((started) => {
      if (!started) this.lastKind ??= "failing";
      return started;
    });
  }

  /** Connects, attaches and reconnects, for as long as this host process lives. */
  async serve(started) {
    let gone = false;
    this.exited.then(() => {
      gone = true;
      this.peer?.close();
      this.wake();
    });
    while (!gone && !this.stopping) {
      const connected = await this.connectAndAttach(started, () => gone || this.stopping);
      if (!connected) break;
      await this.peer.closed;
      this.ready = false;
      this.peer = null;
      try {
        this.onDetached();
      } catch {
        // The app's own handler.
      }
      if (gone || this.stopping) break;
      await this.sleep(100);
    }
    await this.exited;
  }

  /** One round of steps 3: until it works, the host ends, or the app stops. False when it will not work. */
  async connectAndAttach(started, over) {
    const begun = Date.now();
    let wait = 50;
    let said = false;
    while (!over()) {
      let peer;
      try {
        peer = await this.open(started);
        const hello = await peer.request(HELLO, { role: "shell", pid: process.pid, version: this.version, boot: this.readBoot(started.boot) });
        if (hello?.protocol !== PROTOCOL) {
          peer.close();
          this.problem("mismatch", true);
          this.stopping = true;
          this.child?.kill();
          return false;
        }
        this.peer = peer;
        this.ready = false;
        // Said before the workspace opens: it asks the key store while it does.
        const facts = await peer.request(ATTACH, this.attach());
        if (peer.isClosed) throw new Error("closed");
        this.ready = true;
        // Only now: opening the workspace may take its time, and a person may be asked for the key.
        peer.onSlow(this.times.slowMs, () => this.look());
        this.onAttached({ peer, facts, hello });
        this.resolveFirst?.({ peer, facts, hello });
        this.resolveFirst = null;
        this.release();
        return true;
      } catch (error) {
        peer?.close();
        this.peer = null;
        this.ready = false;
        if (over()) return false;
        if (error?.code === "UNKNOWN_ROLE" || error?.code === "BOOT") {
          this.log.write(`[shell] the host refused this shell: ${error.message}\n`);
        }
        if (!said && Date.now() - begun > this.times.patienceMs) {
          said = true;
          this.problem("slow");
        }
        await this.sleep(wait);
        wait = Math.min(wait * 2, said ? 2000 : 1000);
      }
    }
    return false;
  }

  /** Asks the host to look whether the workspace still answers. */
  look() {
    // Windows has no such signal: there it would end the host.
    if (process.platform === "win32" || this.stopping || this.hasEnded) return;
    try {
      this.child?.kill("SIGUSR1");
    } catch {
      // Already gone.
    }
  }

  async open(started) {
    const socket = await this.connect(started.socket);
    return new Peer(socket, { request: this.handlers.request, event: this.handlers.event });
  }

  /** Ends the host: it saves and stops, its input closes, and a signal follows if it lingers. */
  async stop() {
    if (this.stopping && this.stopped) return this.stopped;
    this.stopping = true;
    this.release();
    this.stopped = (async () => {
      const child = this.child;
      const peer = this.peer;
      if (peer && !peer.isClosed && this.ready) {
        await Promise.race([peer.request(QUIT, null).catch(() => {}), this.sleep(this.times.quitMs)]);
      }
      this.wake();
      if (child && !this.hasEnded) {
        try {
          child.stdin?.end();
        } catch {
          // Already closed.
        }
        if (!(await this.hasExited(this.times.inputMs))) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Already gone.
          }
          if (!(await this.hasExited(this.times.signalMs))) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already gone.
            }
            await this.hasExited(this.times.signalMs);
          }
        }
      }
      this.peer?.close();
      await this.running;
    })();
    return this.stopped;
  }

  /** True when the host has ended, now or within `ms`. */
  async hasExited(ms) {
    if (!this.exited || this.hasEnded) return true;
    let timer;
    await Promise.race([this.exited, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
    return this.hasEnded;
  }
}
