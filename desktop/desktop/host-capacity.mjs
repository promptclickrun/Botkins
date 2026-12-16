// What this computer can give agent turns (desktop/agent-work.mjs), on every host Botkins runs on:
// the app on macOS, Windows and Linux, the terminal host, its Docker image and WSL.
//
// Turns spend most of their time waiting on a model, so the number that may run at once follows
// memory, not cores. Each platform answers "how much memory is left" differently, and only some
// answers mean what they say:
//  - Linux and WSL: `process.availableMemory()` is MemAvailable, or the container's cgroup limit.
//  - Windows: `os.freemem()` is the available physical memory, standby pages included.
//  - macOS: `os.freemem()` is only the kernel's free pool, which stays small while the cache holds
//    the rest, so it reads as "almost full" on a healthy Mac. The kernel's own memory pressure is
//    read with `sysctl` instead (the green, yellow and red of Activity Monitor).
// A container may also be held to fewer CPUs than the machine has (`docker run --cpus`); Node's core
// count does not see that quota, so it is read from the cgroup.
// CPU saturation is Linux PSI where the kernel has it (a container's own cgroup first), and `os.cpus()`
// time deltas elsewhere, which work the same on macOS and Windows.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism, cpus, freemem, platform as osPlatform, totalmem } from "node:os";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** What one running turn is assumed to need: its agent process and the tools it starts. */
export const TURN_BYTES = GiB;
/** The most turns Auto ever allows. A person can choose up to `REPLY_LIMIT.max`. */
export const AUTO_MAX = 32;
/** At least 2: a turn can wait on another turn (a teammate on this computer) or a helper. The person's choice (Settings › Running › Replies at once, `botkins preferences set repliesMax`), else the environment's. */
export const REPLY_LIMIT = { min: 2, max: 64, env: "BOTKINS_REPLIES_MAX", what: "replies at once" };

const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** The CPUs a cgroup quota allows (cgroup v2 `cpu.max`, else v1 `cfs_quota_us`), or null when there is no quota. */
export function cgroupCpus(read = readText) {
  const v2 = read("/sys/fs/cgroup/cpu.max");
  if (v2 != null) {
    const [quota, period] = v2.trim().split(/\s+/);
    return quota !== "max" && Number(quota) > 0 && Number(period) > 0 ? Number(quota) / Number(period) : null;
  }
  const quota = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"));
  const period = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_period_us"));
  return quota > 0 && period > 0 ? quota / period : null;
}

/** Cores this process may use: the scheduler's count, lowered to a container's CPU quota on Linux. */
export function hostCores({ cpus = availableParallelism(), platform = osPlatform(), read = readText } = {}) {
  if (platform !== "linux") return cpus;
  const quota = cgroupCpus(read);
  return quota ? Math.max(1, Math.min(cpus, Math.ceil(quota))) : cpus;
}

/** Memory this process may use: the machine's, or a container's limit when lower. */
export function hostMemory() {
  return Math.min(totalmem(), process.constrainedMemory?.() || Infinity);
}

/** Memory kept free before new turns wait: 5% of the machine, from 512 MiB to 2 GiB, and never more than an eighth. */
export const memoryReserve = (bytes) => Math.min(bytes / 8, Math.max(512 * MiB, Math.min(2 * GiB, bytes * 0.05)));

/**
 * Turns that may run at once when the person has not chosen (Auto). The machine keeps a quarter of its
 * memory (at least 2 GiB) for itself and the person's other apps; each turn is given `TURN_BYTES` of
 * the rest. Never fewer than 2 (a turn can wait on a helper), never more than 4 per core or `AUTO_MAX`.
 */
export function autoReplies({ cores, bytes }) {
  const usable = bytes - Math.max(2 * GiB, bytes / 4);
  return Math.max(2, Math.min(AUTO_MAX, cores * 4, Math.floor(usable / TURN_BYTES)));
}

const valid = (value) => Number.isInteger(value) && value >= REPLY_LIMIT.min && value <= REPLY_LIMIT.max;

/** A setting's value as saved: a whole number in range, or null to clear it (Auto). Anything else is refused. */
export function replyLimitField(value) {
  if (value === null) return null;
  if (!valid(value)) throw new Error("Choose " + REPLY_LIMIT.min + " to " + REPLY_LIMIT.max + " " + REPLY_LIMIT.what + ", or Auto.");
  return value;
}

function fromEnv(env) {
  const raw = env?.[REPLY_LIMIT.env];
  if (typeof raw !== "string" || !/^\s*\d{1,6}\s*$/.test(raw)) return null;
  return Math.max(REPLY_LIMIT.min, Math.min(REPLY_LIMIT.max, Number(raw)));
}

/**
 * The limit in force and what it would be without the person's setting:
 * `{ repliesMax, auto, defaults: { repliesMax } }`. Precedence: the setting, else the environment, else Auto.
 */
export function replyLimits(settings, auto, env = process.env) {
  const fallback = fromEnv(env) ?? auto;
  const saved = settings?.repliesMax;
  return { repliesMax: valid(saved) ? saved : fallback, auto, defaults: { repliesMax: fallback } };
}

/** Only how much macOS reports as available (`kern.memorystatus_level`, a percentage) and its pressure level. */
export function parseDarwinPressure(text) {
  const [level, percent] = String(text ?? "").trim().split(/\s+/).map(Number);
  if (!Number.isFinite(level) || !Number.isFinite(percent)) return null;
  return { level, percent };
}

const sysctl = (callback) =>
  execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level"], { timeout: 2000, windowsHide: true }, (error, stdout) =>
    callback(error ? null : parseDarwinPressure(stdout)),
  );

/**
 * A function that answers the bytes still available to new turns, for `AgentWork`'s pressure check.
 * It never blocks: on macOS the answer comes from the last `sysctl` reading, refreshed in the
 * background at most every `refreshMs` while someone keeps asking (AgentWork asks only while turns run
 * or wait). Before the first reading, or when `sysctl` fails, macOS answers Infinity: the heap and
 * event-loop checks still apply, and a misleading free-pool number would hold every turn back.
 */
export function availableMemory({
  platform = osPlatform(),
  total = hostMemory,
  free = freemem,
  available = process.availableMemory?.bind(process),
  read = sysctl,
  now = Date.now,
  refreshMs = 5000,
} = {}) {
  if (platform === "linux") return () => available?.() ?? free();
  if (platform !== "darwin") return () => free();
  let reading = null;
  let asked = -Infinity;
  let pending = false;
  return () => {
    if (!pending && now() - asked >= refreshMs) {
      pending = true;
      asked = now();
      read((value) => {
        pending = false;
        if (value) reading = value;
      });
    }
    if (!reading) return Infinity;
    // 4 is critical: macOS is compressing and swapping hard. Treat it as none left.
    if (reading.level >= 4) return 0;
    return (total() * reading.percent) / 100;
  };
}

/** The share of time some task waited for a CPU over the last 10 s (Linux PSI `some avg10`), from 0 to 1, or null. */
export function parsePsi(text) {
  const match = /^some\s.*?\bavg10=([\d.]+)/m.exec(String(text ?? ""));
  return match ? Number(match[1]) / 100 : null;
}

/** The share of CPU time spent busy across every core between two `os.cpus()` readings, from 0 to 1, or null. */
export function busyBetween(before, after) {
  let busy = 0, total = 0;
  for (let i = 0; i < Math.min(before?.length ?? 0, after?.length ?? 0); i++) {
    const a = before[i].times, b = after[i].times;
    const idle = b.idle - a.idle;
    const all = b.user - a.user + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq) + idle;
    busy += all - idle;
    total += all;
  }
  return total > 0 ? busy / total : null;
}

/**
 * A function that answers whether the CPU is saturated, for `AgentWork`. Agent processes already run at
 * a lower priority than the host, so a busy CPU only stops new background turns and the limit's growth;
 * it never takes slots away. Linux reads CPU pressure (the container's own cgroup first, then the
 * machine's): hot when some task waited for a CPU 40% of the last 10 s. macOS, Windows and a Linux
 * without PSI compare `os.cpus()` times between calls: hot when 95% of all cores were busy.
 */
export function cpuPressure({ platform = osPlatform(), read = readText, cpus: readCpus = cpus } = {}) {
  if (platform === "linux") {
    const path = ["/sys/fs/cgroup/cpu.pressure", "/proc/pressure/cpu"].find((file) => parsePsi(read(file)) !== null);
    if (path) return () => parsePsi(read(path)) >= 0.4;
  }
  let last = null;
  return () => {
    const now = readCpus();
    const busy = busyBetween(last, now);
    last = now;
    return busy !== null && busy >= 0.95;
  };
}
