import { mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { spawnAgent } from "../agent-work.mjs";
import { electronNodeExecutable } from "../electron-node.mjs";
import { classify, environment, nodeArgs } from "./runner.mjs";
import { runnerPath } from "./launch.mjs";
import { processes, tree, sameProcess, scopeUsage } from "./system.mjs";

const guardPath = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const windows = process.platform === "win32";
function markers(dir, stats) {
  if (!dir) return;
  const events = readdirSync(dir).sort((a, b) => a.slice(17, 30).localeCompare(b.slice(17, 30)) || b.localeCompare(a));
  for (const name of events) {
    const match = name.match(/^([0-9a-f]{16})\.(\d{13})\.(?:start|end\.(\d{1,15}))$/);
    if (!match) continue;
    try { unlinkSync(join(dir, name)); } catch { continue; }
    const [, file, time, cpu] = match;
    const done = cpu !== undefined;
    if (done) {
      stats.completed++;
      stats.cpuMs += Number(cpu) / 1000;
      stats.active = stats.active.filter(entry => entry.file !== file);
    } else {
      stats.started++;
      if (stats.active.length < 32) stats.active.push({ file, at: Number(time) });
    }
    stats.recent.push({ file, done, at: Number(time) });
    if (stats.recent.length > 12) stats.recent.shift();
  }
}

// The caller owns output, timeouts and consent. Only counters reach the ledger.
export async function supervise(host, options) {
  host.retain();
  try { return await execute(host, options); }
  finally { host.release(); }
}

async function execute(host, options) {
  const { beforeLaunch, ...request } = options;
  const { file, args, command, signal, cwd, env = process.env, input, onData, inherit, timeoutMs } = request;
  const lease = await host.acquire({ ...classify(command ?? [file,...args]), ...request }, signal);
  let guard, timer, tick, sampling, progressDir, root, scope, pid, survivors, prior = [];
  let cpuMs = 0, progress = 0, lastActivity = Date.now(), cancelled = false, uncertain = false;
  let result = { code: null, signal: null };
  const files = { started: 0, completed: 0, cpuMs: 0, active: [], recent: [] };
  const send = msg => {
    if (guard?.connected) guard.send(msg, () => {});
  };
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    send({ stop: true });
    lease.update({ state: "draining", reason: "Stopping command" });
  };
  async function sample() {
    const rows = await processes();
    const leader = rows.find(p => p.pid === guard.pid);
    if (!leader || root && !sameProcess(root, leader)) return;
    root = { pid: leader.pid, birth: leader.birth };
    const members = tree(rows, root, prior);
    if (!windows) for (const p of rows) if (p.group === guard.pid && !members.includes(p)) members.push(p);
    const descendants = members.filter(p => p.pid !== root.pid);
    const before = cpuMs;
    for (const p of descendants) cpuMs += Math.max(0, p.cpuMs - (prior.find(old => sameProcess(old, p))?.cpuMs ?? 0));
    const usage = scope && scopeUsage(lease.id);
    if (usage?.cpuMs >= 0) cpuMs = usage.cpuMs;
    const events = files.started + files.completed;
    markers(progressDir, files);
    if (before !== cpuMs || files.started + files.completed !== events || descendants.length !== prior.length) lastActivity = Date.now();
    prior = descendants;
    const quiet = Date.now() - lastActivity > 30_000;
    const oldest = files.active[0];
    const wait = oldest ? "No recent progress in file " + oldest.file.slice(0, 8) : "No recent CPU, file or output progress";
    lease.update({
      root, group: leader.group, scope, cpuMs: Math.max(cpuMs, files.cpuMs), progress, files, descendants: prior.length,
      ...(prior.find(p => p.pid === pid) && { birth: prior.find(p => p.pid === pid).birth }),
      descendantsSeen: prior.slice(0, 128).map(({ pid,birth }) => ({ pid,birth })),
      memory: usage?.memory || prior.reduce((n,p) => n + p.memory, 0),
      state: cancelled ? "draining" : lease.background ? "detached" : quiet ? "waiting" : "running",
      reason: quiet ? wait : cancelled ? "Stopping command" : null,
    });
  }
  try {
    signal?.throwIfAborted();
    // A queued install may no longer be necessary when its lease becomes available.
    if (beforeLaunch) {
      await beforeLaunch();
      signal?.throwIfAborted();
    }
    const childEnv = environment(env, lease.workers);
    if (!windows && process.execve && lease.workers) {
      childEnv.PATH = runnerPath(host.dir) + delimiter + (env.PATH ?? "/usr/bin:/bin");
      progressDir = mkdtempSync(join(host.dir, "compute", "progress-"));
      childEnv.BOTKINS_PROGRESS_DIR = progressDir;
    }
    let launchArgs = args;
    if (lease.workers && (file !== "node" || !progressDir) && /^node(?:\.exe)?$/i.test(basename(file))) {
      launchArgs = nodeArgs(args, childEnv);
    }
    const stdio = inherit ? ["inherit","inherit","inherit","ipc"] : [input === undefined ? "ignore" : "pipe","pipe","pipe","ipc"];
    guard = spawnAgent(electronNodeExecutable(), [guardPath], {
      cwd, detached: !windows, stdio, windowsHide: true,
      env: { ...(windows && { SystemRoot: process.env.SystemRoot }), ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }) },
    });
    const exit = new Promise((resolve, reject) => {
      guard.once("error", reject);
      guard.once("exit", resolve);
    });
    if (guard.stdin) { guard.stdin.on("error", () => {}); guard.stdin.end(input); }
    for (const stream of [guard.stdout, guard.stderr]) stream?.on("data", chunk => {
      progress += chunk.length;
      lastActivity = Date.now();
      onData?.(chunk, stream === guard.stderr);
    });
    const poll = () => {
      if (lease.cancelled()) stop();
      if (!sampling) sampling = sample().catch(() => { uncertain = true; }).finally(() => { sampling = null; });
    };
    guard.on("message", m => {
      if (m.pid) {
        scope = m.scope;
        pid = m.pid;
        root = m.root;
        lease.update({ root, pid: m.pid, group: windows ? null : guard.pid, scope, state: lease.background ? "detached" : "running" });
        poll();
        tick = setInterval(poll, windows ? 3000 : 1000);
      } else if (m.exited || m.failed) {
        result = { code: m.code ?? null, signal: m.signal ?? null, failed: !!m.failed };
        send({ stop: true });
      }
    });
    signal?.addEventListener("abort", stop, { once: true });
    if (timeoutMs != null) timer = setTimeout(() => { options.onTimeout?.(); stop(); }, timeoutMs);
    send({ start: true, id: lease.id, file, args: launchArgs, env: childEnv, background: lease.background });
    if (signal?.aborted || lease.cancelled()) stop();
    await exit;
    clearInterval(tick);
    await sampling;
    if (cancelled) result.signal = "SIGKILL";
    if (!cancelled && result.code == null && !result.signal && !result.failed) uncertain = true;
    // A closed pipe or a dead shell isn't evidence that its tree is gone.
    lease.update({ state: "draining" });
    for (let attempt = 0; ; attempt++) {
      const rows = await processes().catch(() => null);
      const usage = scope && scopeUsage(lease.id, true);
      if (usage?.cpuMs >= 0) cpuMs = usage.cpuMs;
      if (!rows) { uncertain = true; break; }
      survivors = rows.filter(p => prior.some(c => sameProcess(p,c)) || (!windows && p.group === guard.pid));
      if (usage?.populated && !survivors.length) survivors.push({ scope: true });
      if (!survivors.length) break;
      if (attempt === 3) { uncertain = true; break; }
      await delay(80);
    }
    if (windows && cancelled && !scope) uncertain = true;
    markers(progressDir, files);
    lease.update({ files, cpuMs: Math.max(cpuMs, files.cpuMs), progress, descendants: uncertain ? prior.length : 0, memory: 0 });
    return result;
  } finally {
    clearInterval(tick);
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    if (guard?.connected) send({ stop: true });
    if (progressDir) rmSync(progressDir, { recursive: true, force: true });
    if (survivors?.length) {
      lease.update({ orphan: true, state: "draining", reason: "Cleanup uncertain, waiting for surviving processes",
        descendantsSeen: survivors.slice(0, 128).map(({ pid, birth }) => ({ pid, birth })) });
    } else lease.finish(uncertain);
  }
}

export async function supervisedRun(host, file, args, options) {
  let stdout = "", stderr = "";
  const result = await supervise(host, { ...options, file, args, onData(chunk, error) {
    if (error) stderr = (stderr + chunk).slice(-200_000);
    else stdout = (stdout + chunk).slice(-2_000_000);
  } });
  return { ...result, stdout, stderr };
}
