import { spawn } from "node:child_process";
import { constants, getPriority, setPriority } from "node:os";
import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { START_BYTES, availableMemory, cpuPressure, hostMemory, memoryReserve } from "./host-capacity.mjs";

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
// There is no fixed number of turns unless the person sets one (Replies at once, BOTKINS_REPLIES_MAX,
// desktop/host-capacity.mjs). A new turn or helper starts whenever the host has room for it:
//  - Memory: it starts while available memory stays above the reserve after `START_BYTES` for each
//    turn or helper started in the last 2 s (memory readings take that long to show a new process).
//    Under the reserve, or with the V8 heap over 85%, new turns wait; helpers of running turns still
//    start, so those turns can finish. Under half the reserve (or a heap over 92%) helpers wait too,
//    unless nothing runs at all.
//  - The main thread, which answers the phone link: when the event loop was over 90% busy, or the
//    sampler's timer over 250 ms late, in 3 of the last 10 samples, new turns wait 5 s.
//  - The CPU: never holds the person's turns (agent processes run at a lower priority than the host),
//    but a saturated CPU holds new background turns (tasks, routines) beyond the first.
// Only admission changes: running turns are never paused, and nothing here waits synchronously.
const SAMPLE_MS = 500;
const WINDOW = 10;
const PACE_MS = 2000;
const MAIN_HOLD_MS = 5000;
const FLOOR = 2;
const lanes = (turns) => {
  const small = Math.min(2, Math.ceil(turns / 2));
  return { turn: turns, helper: turns === Infinity ? Infinity : Math.max(2, Math.ceil(turns / 2)), router: small, auxiliary: small };
};
// Turns and helpers start agent processes, so memory decides when they start.
const PROCESS = new Set(["turn", "helper"]);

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
  /** What holds new turns back now: null, or { name: "memory" | "main thread" | "cpu", level: 1 (noted) | 2 (new turns wait) }. */
  signal = null;
  /** When recent turns and helpers started, for pacing a burst before memory readings show them. */
  starts = [];

  constructor({ bytes = hostMemory(), free = availableMemory(), cpu = cpuPressure(), loop = loopMonitor(), now = () => performance.now(), turns = 0 } = {}) {
    this.free = free;
    this.cpu = cpu;
    this.loop = loop;
    this.now = now;
    this.reserve = memoryReserve(bytes);
    this.levels = [];
    this.configure(turns);
  }

  /** Sets the person's (or the environment's) limit; 0 or nothing is no limit. */
  configure(turns) {
    this.ceiling = turns > 0 ? Math.max(FLOOR, turns) : Infinity;
    // Tests and diagnostics read and narrow these: the most each lane may ever run.
    this.capacity = lanes(this.ceiling);
    this.drain();
  }

  limits() {
    return { ...this.capacity };
  }

  /** Turns started by people always find room: automation leaves a quarter of the turn slots, at least one. */
  static automationLimit(turns) {
    if (turns === Infinity) return Infinity;
    return Math.max(1, turns - Math.max(1, Math.floor(turns / 4)));
  }

  get pressured() {
    return this.signal?.level === 2;
  }

  status() {
    const limited = this.ceiling !== Infinity;
    return {
      pressured: this.pressured, signal: this.signal?.name ?? null, limit: limited ? this.ceiling : null,
      limits: Object.fromEntries(Object.entries(this.limits()).map(([lane, n]) => [lane, n === Infinity ? null : n])),
      running: this.running.size, waiting: this.waiting.size,
    };
  }

  /** 3: nearly gone, 2: under the reserve, 1: under twice the reserve, 0: plenty. */
  readMemory() {
    const { heap_size_limit, used_heap_size } = getHeapStatistics();
    const heap = used_heap_size / heap_size_limit;
    const free = this.free();
    this.memory = free < this.reserve / 2 || heap > 0.92 ? 3 : free < this.reserve || heap > 0.85 ? 2 : free < 2 * this.reserve ? 1 : 0;
    this.available = free;
  }

  sample() {
    const t = this.now();
    const gap = t - (this.sampledAt ?? t);
    this.sampledAt = t;
    this.readMemory();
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
    if (main === 2) this.busyUntil = t + MAIN_HOLD_MS;
    const busy = t < this.busyUntil;
    const memory = Math.min(2, this.memory);
    this.signal = memory === 2 ? { name: "memory", level: 2 } : busy ? { name: "main thread", level: 2 } :
      memory ? { name: "memory", level: 1 } : main ? { name: "main thread", level: 1 } : this.hot ? { name: "cpu", level: 1 } : null;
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
    } else if (PROCESS.has(lane)) this.readMemory();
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

  /** How many more processes fit above `floor` bytes of available memory, counting those started in the last 2 s. */
  room(floor) {
    const t = this.now();
    while (this.starts.length && !(t - this.starts[0] < PACE_MS)) this.starts.shift();
    if (this.available === undefined || this.available === Infinity) return Infinity;
    return Math.floor((this.available - floor) / START_BYTES) - this.starts.length;
  }

  drain() {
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
    // New turns keep the whole reserve free; helpers of running turns may use half of it.
    let room = this.room(this.reserve), helperRoom = this.room(this.reserve / 2);
    const memory = this.memory ?? 0;
    const busy = this.now() < this.busyUntil;
    // FIFO, but let a different chat take the next helper before one chat takes a second.
    for (const spare of [false, true]) {
      for (const [task, slot] of this.waiting) {
        const { lane, background } = slot;
        if (used[lane] >= limits[lane]) {
          slot.reason = "limit";
          continue;
        }
        if (background && (automatic >= automation || (this.hot && automatic >= 1))) {
          slot.reason = automatic >= automation ? "limit" : "cpu";
          continue;
        }
        if (PROCESS.has(lane)) {
          // Something always runs, so a turn waiting on a helper can finish and free its memory.
          const idle = used.turn + used.helper === 0;
          const held = lane === "turn" ? (memory >= 2 ? "memory" : busy ? "main thread" : null) : memory >= 3 ? "memory" : null;
          if (!idle && (held || (lane === "turn" ? room : helperRoom) <= 0)) {
            slot.reason = held ?? "memory";
            continue;
          }
        }
        if (lane === "helper" && !spare && activeRuns.has(task.run)) continue;
        this.waiting.delete(task);
        this.running.set(task, { lane, background });
        used[lane]++;
        if (background) automatic++;
        if (lane === "helper") activeRuns.add(task.run);
        if (PROCESS.has(lane)) {
          room--;
          helperRoom--;
          this.starts.push(this.now());
        }
        slot.resolve();
      }
    }
  }

  /** Why a waiting task waits: "limit" (the person's number), "memory", "main thread", "cpu", or null. */
  reason(task) {
    return this.waiting.get(task)?.reason ?? null;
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
