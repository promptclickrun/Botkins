import { spawn } from "node:child_process";
import { constants, getPriority, setPriority } from "node:os";
import { performance } from "node:perf_hooks";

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

// A session can share a provider process with many other sessions. The OS schedules
// the processes. Only an explicit Replies at once setting puts work in the queue.
// Helpers and routing have independent slots so a turn can wait on its own children.
const SAMPLE_MS = 500;
const FLOOR = 2;
const lanes = (turns) => {
  const helpers = turns === Infinity ? Infinity : Math.max(2, Math.ceil(turns / 2));
  const small = turns === Infinity ? Infinity : Math.min(2, Math.ceil(turns / 2));
  return { turn: turns, helper: helpers, router: small, auxiliary: small };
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
  // Advisory only. A busy loop can coalesce disk checkpoints, never defer a start.
  signal = null;

  constructor({ loop = loopMonitor(), now = () => performance.now(), pressure, turns = 0 } = {}) {
    this.loop = loop;
    this.pressure = pressure;
    this.now = now;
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

  status() {
    const limited = this.ceiling !== Infinity;
    return {
      pressured: false, signal: this.signal?.name ?? null, limit: limited ? this.ceiling : null,
      limits: Object.fromEntries(Object.entries(this.limits()).map(([lane, n]) => [lane, n === Infinity ? null : n])),
      running: this.running.size, waiting: this.waiting.size,
    };
  }

  sample() {
    const t = this.now();
    const gap = t - this.sampledAt;
    if (gap < 0.8 * SAMPLE_MS) return;
    this.sampledAt = t;
    const { utilization, delay } = this.loop.read();
    const slept = gap > 4 * SAMPLE_MS && utilization < 0.5;
    if (slept) this.busyUntil = 0;
    else if (utilization > 0.75 || delay > 100 || gap - SAMPLE_MS > 100) this.busyUntil = t + 4 * SAMPLE_MS;
    const busy = t < this.busyUntil;
    if (this.pressure && (busy !== !!this.signal || (busy && t - this.reportedAt >= 2000))) {
      this.reportedAt = t;
      this.pressure(busy);
    }
    this.signal = busy ? { name: "main thread", level: 1 } : null;
  }

  async acquire(task, lane, background = false) {
    if (this.closed || task.stopped || task.ended) throw new Error("Work stopped before it started.");
    if (!this.timer) {
      this.loop.start();
      this.sampledAt = this.now();
      this.busyUntil = 0;
      this.timer = setInterval(() => this.sample(), SAMPLE_MS);
      this.timer.unref();
    }
    // Constant time in the default case, including during a burst on a shared engine.
    if (this.capacity[lane] === Infinity) {
      this.running.set(task, { lane, background });
      return;
    }
    // A burst of automation must not fill the queue for people or dependent work.
    let queued = 0;
    for (const w of this.waiting.values()) if (w.lane === lane && w.background === background) queued++;
    if (queued >= 128) throw new Error("The host has too much work waiting. Try again after some turns finish.");
    const { promise, resolve, reject } = Promise.withResolvers();
    this.waiting.set(task, { lane, background, resolve, reject });
    this.drain();
    return promise;
  }

  // Titles, workflow steps and upkeep do not pass through Workspace.turn.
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
          slot.reason = "limit";
          continue;
        }
        if (background && automatic >= automation) {
          slot.reason = "limit";
          continue;
        }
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
      this.signal = null;
      this.loop.stop();
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    if (this.timer) this.loop.stop();
    this.timer = null;
    this.signal = null;
    clearImmediate(this.pump);
    for (const task of this.waiting.keys()) this.release(task);
    this.running.clear();
  }
}
