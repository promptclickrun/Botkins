// A timer on the stalled thread cannot recover a deadlock. Check a shared counter from
// another isolate. Only the packaged systemd service has Restart=on-failure; never exit
// a foreground command, desktop app, trial host, or arbitrary Node process this way.
import { readFileSync, writeSync } from "node:fs";
import { Worker, isMainThread, workerData } from "node:worker_threads";

export function managedService(env) {
  if (process.platform !== "linux" || !env.INVOCATION_ID || !isMainThread) return false;
  try { return /\/botkins\.service$/m.test(readFileSync("/proc/self/cgroup", "utf8")); }
  catch { return false; }
}

export function missedBeats(limit) {
  let last, misses = 0;
  return beat => {
    misses = beat === last ? misses + 1 : 0;
    last = beat;
    return misses >= limit;
  };
}

export function startWatchdog(log) {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { botkinsHostBeat: beat } });
  const timer = setInterval(() => Atomics.add(beat, 0, 1), 1000).unref();
  worker.on("error", error => { clearInterval(timer); log("Host watchdog stopped: " + error.message); });
  worker.unref();
  return () => {
    Atomics.store(beat, 0, -1);
    clearInterval(timer);
    void worker.terminate();
  };
}

if (!isMainThread && workerData?.botkinsHostBeat instanceof Int32Array) {
  const beat = workerData.botkinsHostBeat;
  const hung = missedBeats(12);
  setInterval(() => {
    const value = Atomics.load(beat, 0);
    if (value === -1 || !hung(value)) return;
    // Recheck immediately before signalling. A slow clock/suspend or losing the relay
    // alone is not a hang. Signal only this service process, never its process group.
    if (Atomics.load(beat, 0) !== value) return;
    try { writeSync(2, "[watchdog] No main-thread heartbeat for 60s; restarting via systemd.\n"); } catch {}
    if (Atomics.load(beat, 0) === value) process.kill(process.pid, "SIGKILL");
  }, 5000);
}
