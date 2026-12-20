import { availableParallelism, loadavg } from "node:os";
import { accessSync, constants, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const linux = process.platform === "linux";
const root = "/sys/fs/cgroup";
function read(path) {
  try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
}
function location() {
  const path = read("/proc/self/cgroup").match(/^0::(\/.*)$/m)?.[1];
  if (!path || path.includes("..")) return null;
  return join(root, path);
}
export function effective(affinity, quotas) {
  let cores = affinity;
  for (const max of quotas) {
    const [quota, period] = max.split(/\s+/).map(Number);
    if (quota > 0 && period > 0) cores = Math.min(cores, quota / period);
  }
  return Math.max(1, Math.floor(cores));
}

export function load() {
  const quotas = [];
  let pressure = null;
  const dir = linux && location();
  if (linux) {
    for (let current = dir || root; current; current = current === root ? null : dirname(current)) {
      quotas.push(read(join(current, "cpu.max")));
    }
    for (const path of ["/proc/pressure/cpu", ...(dir ? [join(dir, "cpu.pressure")] : [])]) {
      const avg = read(path).match(/^some avg10=([.\d]+)/m);
      if (avg) pressure = Math.max(pressure ?? 0, Number(avg[1]));
    }
  }
  const runnable = linux ? Number(read("/proc/loadavg").split(" ")[3]?.split("/")[0]) : null;
  return {
    cores: effective(availableParallelism(), quotas), pressure,
    runnable: Number.isFinite(runnable) ? runnable : null,
    load1: process.platform === "win32" ? null : loadavg()[0],
  };
}

export function isolation({ linux, v2, writable }) {
  if (!linux) return "Process supervision";
  if (!v2) return "No cgroup v2";
  if (!writable) return "No writable delegation (check ProtectControlGroups)";
  return "Delegation available";
}

// Only use a delegated service subtree. Never loosen a unit's protections or
// move a sibling. A preconfigured gateway leaf also works with other services.
export function gateway() {
  const home = linux && location();
  const base = home && home.endsWith("/botkins-gateway") ? dirname(home) : home;
  const v2 = !!base;
  let writable = false;
  if (v2 && base !== root) {
    try {
      for (const path of [base, join(base, "cgroup.procs"), join(base, "cgroup.subtree_control")])
        accessSync(path, constants.W_OK);
      writable = true;
    } catch {}
  }
  const fallback = isolation({ linux, v2, writable });
  if (!writable) return { mode: fallback };
  if (!read(join(base, "cgroup.controllers")).split(" ").includes("cpu"))
    return { mode: "CPU controller unavailable in the delegated group" };
  const gateway = join(base, "botkins-gateway");
  const exec = join(base, "botkins-exec");
  const made = [];
  let moved = false;
  let enabled = false;
  try {
    if (home === base && (!base.endsWith(".service") || read(join(base, "cgroup.procs")) !== String(process.pid)))
      return { mode: "No exclusive delegated service" };
    for (const path of [gateway, exec]) {
      try { mkdirSync(path); made.push(path); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    if (home === base) {
      writeFileSync(join(gateway, "cgroup.procs"), String(process.pid));
      moved = true;
    }
    if (!read(join(base, "cgroup.subtree_control")).split(" ").includes("cpu")) {
      writeFileSync(join(base, "cgroup.subtree_control"), "+cpu");
      enabled = true;
    }
    writeFileSync(join(exec, "cpu.weight"), "25");
    writeFileSync(join(gateway, "cpu.weight"), "100");
    return { mode: "Weighted groups", exec };
  } catch {
    try {
      if (enabled) writeFileSync(join(base, "cgroup.subtree_control"), "-cpu");
      if (moved) writeFileSync(join(base, "cgroup.procs"), String(process.pid));
      for (const path of made) rmdirSync(path);
    } catch { return { mode: "Partial delegation, check service groups" }; }
    return { mode: fallback + ", weights unavailable" };
  }
}

// Executed by the new group leader before the command can fork. Never move
// a PID supplied by a caller, a tool, or a recovered ledger.
export function enterScope(id) {
  const home = linux && location();
  if (!home || !home.endsWith("/botkins-gateway") || !/^[a-f0-9-]{36}$/.test(id)) return false;
  const scope = join(dirname(home), "botkins-exec", id);
  try {
    mkdirSync(scope);
    writeFileSync(join(scope, "cgroup.procs"), String(process.pid));
    return true;
  } catch {
    try { rmdirSync(scope); } catch {}
    return false;
  }
}
// Only the live guard may end its own freshly created scope. A recovered
// directory name is never sufficient authority to write cgroup.kill.
export function stopScope(id) {
  const dir = linux && location();
  if (dir && dir.endsWith("/botkins-exec/" + id)) {
    try { writeFileSync(join(dir, "cgroup.kill"), "1"); } catch {}
  }
}
export function scopeUsage(id, clean = false) {
  const home = linux && location();
  if (!home || !home.endsWith("/botkins-gateway") || !/^[a-f0-9-]{36}$/.test(id)) return null;
  const dir = resolve(dirname(home), "botkins-exec", id);
  const events = read(join(dir, "cgroup.events"));
  if (!events) return null;
  const cpuMs = Number(read(join(dir, "cpu.stat")).match(/usage_usec (\d+)/)?.[1]) / 1000;
  const memory = Number(read(join(dir, "memory.current")));
  const populated = events.includes("populated 1");
  if (clean && !populated) try { rmdirSync(dir); } catch {}
  return { populated, cpuMs, memory };
}

export function sameProcess(a, b) {
  return !!a?.birth && a.pid > 0 && a.pid === b?.pid && a.birth === b.birth;
}
const run = promisify(execFile);
const ps = "/bin/ps";
function seconds(time) {
  const [clock, days] = time.split("-").reverse();
  return (Number(days) || 0) * 86400 + clock.split(":").reduce((sum, n) => sum * 60 + Number(n), 0);
}

// Linux /proc is available even in terminal containers without procps.
// Comms may contain spaces and closing parens. Discard them before parsing.
export function linuxRecord(stat, boot, ticks, pageSize) {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!fields[21] || fields[0] === "Z" || fields[0] === "X") return null;
  return {
    pid: Number(stat.split(" ", 1)[0]), parent: +fields[1], group: +fields[2],
    birth: boot + "/" + fields[19], running: fields[0] === "R",
    cpuMs: (+fields[11] + +fields[12]) * 1000 / ticks, memory: +fields[21] * pageSize,
  };
}
const boot = linux && read("/proc/sys/kernel/random/boot_id");
let units;
async function linuxProcesses(pid) {
  // getconf can be absent in minimal images. Units affect estimates only.
  const unit = (name, fallback) => run("/usr/bin/getconf", [name], { timeout: 500 })
    .then(({ stdout }) => Number(stdout.trim()) || fallback, () => fallback);
  const [ticks, pageSize] = await (units ??= Promise.all([unit("CLK_TCK", 100), unit("PAGESIZE", 4096)]));
  const ids = pid ? [pid] : (await readdir("/proc")).filter(p => /^\d+$/.test(p));
  const rows = [];
  for (let i = 0; i < ids.length; i += 32) {
    await Promise.all(ids.slice(i, i + 32).map(async p => {
      const stat = await readFile("/proc/" + p + "/stat", "utf8").catch(() => "");
      const row = stat && linuxRecord(stat, boot, ticks, pageSize);
      if (row) rows.push(row);
    }));
  }
  return rows;
}

// No command columns. Birth evidence is for accounting only, never authority to kill.
export async function processes(pid) {
  if (linux) return linuxProcesses(pid);
  if (process.platform === "win32") {
    // The kernel process handle remains the only cancellation authority on Windows.
    const script = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.KernelModeTime) $($_.UserModeTime) $($_.WorkingSetSize)\" }";
    const { stdout } = await run(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 4000 });
    return stdout.trim().split(/\r?\n/).map(line => {
      const [pid, parent, birth, kernel, user, rss] = line.split(" ");
      return { pid: +pid, parent: +parent, birth, cpuMs: (+kernel + +user) / 10000, memory: +rss };
    });
  }
  const { stdout } = await run(ps, [...(pid ? ["-p", String(pid)] : ["-A"]), "-o", "pid=,ppid=,pgid=,lstart=,state=,time=,rss="],
    { env: { LC_ALL: "C" }, timeout: 3000, maxBuffer: 4_000_000 });
  return stdout.trim().split("\n").flatMap(line => {
    const [p, parent, group, day, month, date, time, year, state, cpu, rss] = line.trim().split(/\s+/);
    if (!rss || !+p || state.startsWith("Z")) return [];
    return [{ pid: +p, parent: +parent, running: state.startsWith("R"), group: +group, birth: [day, month, date, time, year].join(" "), cpuMs: seconds(cpu) * 1000, memory: +rss * 1024 }];
  });
}

export async function identity(pid = process.pid) {
  if (linux) {
    const stat = read("/proc/" + pid + "/stat");
    const row = stat && linuxRecord(stat, boot, 100, 4096);
    return row ? { pid, birth: row.birth } : null;
  }
  const row = (await processes(pid)).find(p => p.pid === pid);
  return row && { pid, birth: row.birth };
}
export function tree(rows, leader, prior = []) {
  const owned = new Set(rows.filter(p => sameProcess(leader, p) || prior.some(c => sameProcess(c, p))).map(p => p.pid));
  for (let size = -1; size !== owned.size;) {
    size = owned.size;
    for (const p of rows) if (owned.has(p.parent)) owned.add(p.pid);
  }
  return rows.filter(p => owned.has(p.pid));
}
