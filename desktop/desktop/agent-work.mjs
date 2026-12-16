import { spawn } from "node:child_process";
import { constants, getPriority, setPriority } from "node:os";
import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { autoReplies, availableMemory, cpuPressure, hostCores, hostMemory, memoryReserve } from "./host-capacity.mjs";

// Change only children we start. In particular never pass pid 0 (the host itself).
// Node maps the below-normal priority class to the equivalent nice value on Unix.
export function spawnAgent(file, args, options) {
  const child = spawn(file, args, options);
  if (child.pid > 0) {
    try {
      const target = constants.priority.PRIORITY_BELOW_NORMAL;
      if (getPriority(child.pid) < target) setPriority(child.pid, target);
    } catch (error) {
      if (error.info?.code !== "ESRCH") console.warn("Could not lower agent process priority:", error.code);
    }
  }
  return child;
}

// Sessions are mostly waiting on I/O. A turn can wait for a helper which can itself
// wait for router pre-work. Each level needs independent progress even on one core.
//
// How many turns may run is a ceiling (Auto from memory, BOTKINS_REPLIES_MAX or the person's choice,
// desktop/host-capacity.mjs) and a live limit under it. The live limit starts at max(4, cores), grows
// by one every 5 s while turns wait and the host is healthy, and shrinks when it is not:
//  - Memory (available memory under the reserve, or the V8 heap over 85%): shrinks at once.
//  - The main thread, which answers the phone link: shrinks when the event loop was over 90% busy, or
//    the sampler's timer over 250 ms late, in 3 of the last 10 samples. Over 75% or 100 ms stops growth.
//  - The CPU: never shrinks it (agent processes run at a lower priority than the host), but stops
//    growth and holds new background turns beyond the first.
// After shrinking, the limit holds for 15 s before it grows again. Only admission changes: running
// turns are never paused, and nothing here waits synchronously.
const SAMPLE_MS = 500;
const WINDOW = 10;
const GROW_MS = 5000;
const HOLD_MS = 15000;
const SHRINK_MS = 2000;
const FLOOR = 2;
const lanes = (turns) => {
  const small = Math.min(2, Math.ceil(turns / 2));
  return { turn: turns, helper: Math.max(2, Math.ceil(turns / 2)), router: small, auxiliary: small };
};

/**
 * How busy the main thread was since the last call (0 to 1). How late the sampler's own timer fired is
 * the event-loop delay; `monitorEventLoopDelay` is not used because it misses a block that ends in a
 * timer callback.
 */
export function loopMonitor() {
  let last = null;
  return {
    start() {
      last = performance.eventLoopUtilization();
    },
    stop() {},
    read() {
      const now = performance.eventLoopUtilization();
      const { utilization } = performance.eventLoopUtilization(now, last ?? now);
      last = now;
      return { utilization, delay: 0 };
    },
  };
}

export class AgentWork {
  running = new Map();
  waiting = new Map();
  closed = false;
  /** What holds the limit back now: null, or { name: "memory" | "main thread" | "cpu", level: 1 (no growth) | 2 (shrink) }. */
  signal = null;

  constructor({ cores = hostCores(), bytes = hostMemory(), free = availableMemory(), cpu = cpuPressure(), loop = loopMonitor(), now = () => performance.now(), turns } = {}) {
    this.auto = autoReplies({ cores, bytes });
    this.start = Math.max(4, cores);
    this.free = free;
    this.cpu = cpu;
    this.loop = loop;
    this.now = now;
    this.reserve = memoryReserve(bytes);
    this.levels = [];
    this.configure(turns ?? this.auto);
  }

  /** Sets the ceiling (Auto, the environment's or the person's). The live limit stays under it. */
  configure(turns) {
    this.ceiling = Math.max(FLOOR, turns);
    // Tests and diagnostics read and narrow these: the most each lane may ever run.
    this.capacity = lanes(this.ceiling);
    this.limit = Math.max(FLOOR, Math.min(this.ceiling, this.limit ?? this.start));
    this.drain();
  }

  limits() {
    const live = lanes(this.limit);
    return Object.fromEntries(Object.entries(live).map(([lane, n]) => [lane, Math.min(n, this.capacity[lane])]));
  }

  /** Turns started by people always find room: automation leaves a quarter of the turn slots, at least one. */
  static automationLimit(turns) {
    return Math.max(1, turns - Math.max(1, Math.floor(turns / 4)));
  }

  get pressured() {
    return this.signal?.level === 2;
  }

  status() {
    return {
      pressured: this.pressured, signal: this.signal?.name ?? null, limit: this.limit, ceiling: this.ceiling,
      limits: this.limits(), running: this.running.size, waiting: this.waiting.size,
    };
  }

  sample() {
    const t = this.now();
    const gap = t - (this.sampledAt ?? t);
    this.sampledAt = t;
    const { heap_size_limit, used_heap_size } = getHeapStatistics();
    const free = this.free();
    const memory = free < this.reserve || used_heap_size > heap_size_limit * 0.85 ? 2 : free < 2 * this.reserve ? 1 : 0;
    // The main thread is judged only on whole intervals: a reading taken a moment after the last (or
    // the first, as the sampler starts) is all noise.
    if (gap >= 0.8 * SAMPLE_MS) {
      const reading = this.loop.read();
      const utilization = reading.utilization;
      // A suspended laptop leaves a long gap with an idle loop: not evidence, so the window starts again.
      // A long gap with a busy loop is a stall, and the timer's lateness is its delay.
      if (gap > 4 * SAMPLE_MS && utilization < 0.5) this.levels = [];
      const delay = Math.max(reading.delay, gap > 4 * SAMPLE_MS && utilization < 0.5 ? 0 : gap - SAMPLE_MS);
      this.levels.push(utilization > 0.9 || delay > 250 ? 2 : utilization > 0.75 || delay > 100 ? 1 : 0);
      if (this.levels.length > WINDOW) this.levels.shift();
      this.hot = this.cpu() === true;
    }
    const main = this.levels.filter((level) => level === 2).length >= 3 ? 2 : this.levels.slice(-4).some((level) => level > 0) ? 1 : 0;
    this.signal = memory === 2 ? { name: "memory", level: 2 } : main === 2 ? { name: "main thread", level: 2 } :
      memory ? { name: "memory", level: 1 } : main ? { name: "main thread", level: 1 } : this.hot ? { name: "cpu", level: 1 } : null;
    if (this.signal?.level === 2) {
      if (!(t - this.shrunkAt < SHRINK_MS)) {
        let turns = 0;
        for (const slot of this.running.values()) if (slot.lane === "turn") turns++;
        this.limit = Math.max(FLOOR, Math.floor(Math.min(this.limit, Math.max(turns, FLOOR)) * 0.7));
        this.shrunkAt = t;
      }
      this.heldUntil = t + HOLD_MS;
    } else if (!this.signal && this.starved && this.limit < this.ceiling && !(t < this.heldUntil) && !(t - this.grewAt < GROW_MS)) {
      this.limit++;
      this.grewAt = t;
    }
    this.drain();
  }

  async acquire(task, lane, background = false) {
    if (this.closed || task.stopped || task.ended) throw new Error("Work stopped before it started.");
    if (!this.timer) {
      this.loop.start();
      this.sampledAt = undefined;
      this.levels = [];
      this.timer = setInterval(() => this.sample(), SAMPLE_MS);
      this.timer.unref();
      this.sample();
    } else if (!this.pressured && this.free() < this.reserve) this.sample();
    // A burst of automation must not fill the queue for people or dependent work.
    let queued = 0;
    for (const w of this.waiting.values()) if (w.lane === lane && w.background === background) queued++;
    if (queued >= 128) throw new Error("The host has too much work waiting. Try again after some turns finish.");
    const { promise, resolve, reject } = Promise.withResolvers();
    this.waiting.set(task, { lane, background, resolve, reject });
    this.drain();
    return promise;
  }

  // Disposable model calls (titles, workflow steps, upkeep) do not pass through
  // Workspace.turn. A batch of new chats must not also start a model per title.
  async auxiliary(action, signal) {
    const task = {};
    const cancel = () => this.cancelWaiting(task);
    signal?.throwIfAborted();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await this.acquire(task, "auxiliary");
      signal?.throwIfAborted();
      if (this.closed) throw new Error("The host is stopping.");
      return await action();
    } finally {
      signal?.removeEventListener("abort", cancel);
      this.release(task);
    }
  }

  drain() {
    this.starved = false;
    if (this.closed || !this.waiting.size) return;
    const limits = this.limits();
    const automation = AgentWork.automationLimit(limits.turn);
    const used = { turn: 0, helper: 0, router: 0, auxiliary: 0 };
    let automatic = 0;
    const activeRuns = new Set();
    for (const [task, slot] of this.running) {
      used[slot.lane]++;
      if (slot.background) automatic++;
      if (slot.lane === "helper") activeRuns.add(task.run);
    }
    // FIFO, but let a different chat take the next helper before one chat takes a second.
    for (const spare of [false, true]) {
      for (const [task, slot] of this.waiting) {
        const { lane, background } = slot;
        if (used[lane] >= limits[lane]) {
          if (lane === "turn" && used.turn >= this.limit) this.starved = true;
          continue;
        }
        if (background && (automatic >= automation || (this.hot && automatic >= 1))) continue;
        if (lane === "helper" && !spare && activeRuns.has(task.run)) continue;
        this.waiting.delete(task);
        this.running.set(task, { lane, background });
        used[lane]++;
        if (background) automatic++;
        if (lane === "helper") activeRuns.add(task.run);
        slot.resolve();
      }
    }
  }

  // Running children still own their budget until their provider drains or closes.
  cancelWaiting(task) {
    if (this.waiting.has(task)) this.release(task);
  }

  // A forced end can outlive the next turn in the same chat. Release by task identity.
  release(task) {
    const waiter = this.waiting.get(task);
    if (waiter) {
      this.waiting.delete(task);
      waiter.reject(new Error("Work stopped before it started."));
    }
    if (this.running.delete(task) && this.waiting.size && !this.pump) {
      this.pump = setImmediate(() => { this.pump = null; this.drain(); });
    }
    if (!this.running.size && !this.waiting.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.loop.stop();
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    if (this.timer) this.loop.stop();
    this.timer = null;
    clearImmediate(this.pump);
    for (const task of this.waiting.keys()) this.release(task);
    this.running.clear();
  }
}
