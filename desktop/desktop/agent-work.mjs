import { spawn } from "node:child_process";
import { constants, getPriority, setPriority } from "node:os";
import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { autoReplies, availableMemory, hostCores, hostMemory, memoryReserve } from "./host-capacity.mjs";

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
// How many turns may run follows memory (desktop/host-capacity.mjs), or the person's choice.
export class AgentWork {
  running = new Map();
  waiting = new Map();
  closed = false;
  pressured = false;
  healthy = 0;

  constructor({ cores = hostCores(), bytes = hostMemory(), free = availableMemory(), turns } = {}) {
    this.auto = autoReplies({ cores, bytes });
    this.configure(turns ?? this.auto);
    this.free = free;
    this.reserve = memoryReserve(bytes);
  }

  /** Sets how many turns may run at once (Auto, the environment's or the person's), and the lanes that follow from it. */
  configure(turns) {
    const slots = Math.max(2, turns);
    const small = Math.min(2, Math.ceil(slots / 2));
    this.capacity = { turn: slots, helper: Math.max(2, Math.ceil(slots / 2)), router: small, auxiliary: small };
    this.drain();
  }

  limits() {
    return this.pressured ? { turn: 2, helper: 1, router: 1, auxiliary: 1 } : this.capacity;
  }

  /** Turns started by people always find room: automation leaves a quarter of the turn slots, at least one. */
  static automationLimit(turns) {
    return Math.max(1, turns - Math.max(1, Math.floor(turns / 4)));
  }

  status() {
    return { pressured: this.pressured, limits: this.limits(), running: this.running.size, waiting: this.waiting.size };
  }

  sample() {
    const now = performance.eventLoopUtilization();
    const { active, utilization } = performance.eventLoopUtilization(now, this.last);
    this.last = now;
    const { heap_size_limit, used_heap_size } = getHeapStatistics();
    // Do not mistake a suspended laptop for a busy event loop.
    if (this.free() < this.reserve || used_heap_size > heap_size_limit * 0.85 || (active > 400 && utilization > 0.85)) {
      this.pressured = true;
      this.healthy = 0;
    } else if (this.pressured && ++this.healthy >= 4) this.pressured = false;
    this.drain();
  }

  async acquire(task, lane, background = false) {
    if (this.closed || task.stopped || task.ended) throw new Error("Work stopped before it started.");
    if (!this.timer) {
      this.last = performance.eventLoopUtilization();
      this.timer = setInterval(() => this.sample(), 500);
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
        if (used[lane] >= limits[lane] || (background && automatic >= automation)) continue;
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
    if (!this.running.size && !this.waiting.size) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearImmediate(this.pump);
    for (const task of this.waiting.keys()) this.release(task);
    this.running.clear();
  }
}
