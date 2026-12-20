import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { electronNodeExecutable } from "../electron-node.mjs";

// Only syntax checks on *captured stdin* are pure. No project imports, test
// discovery, preloads, package scripts or inherited environment. No disk cache.
export class Verification {
  pending = new Map();
  constructor(run) { this.run = run; }
  async check({ cwd, source, mode }, signal) {
    signal?.throwIfAborted();
    if (!["module","commonjs"].includes(mode)) throw new Error("Specify the input format.");
    const bytes = Buffer.from(source);
    const input = {
      file: electronNodeExecutable(), args: ["--check", "--input-type=" + mode, "-"],
      cwd: resolve(cwd), env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
    };
    const id = createHash("sha256").update(JSON.stringify([input, realpathSync(input.cwd),
      process.versions, process.platform, process.arch])).update(bytes).digest("hex");
    let item = this.pending.get(id);
    if (!item) {
      const controller = new AbortController();
      const promise = this.run(controller.signal, { ...input, source: bytes });
      item = { controller, promise, waiting: 0 };
      this.pending.set(id, item);
      const forget = () => { if (this.pending.get(id) === item) this.pending.delete(id); };
      promise.then(forget, forget);
    }
    item.waiting++;
    const { promise, reject } = Promise.withResolvers();
    const stop = () => reject(signal.reason);
    signal?.addEventListener("abort", stop, { once: true });
    try { return await Promise.race([item.promise, promise]); }
    finally {
      signal?.removeEventListener("abort", stop);
      if (!--item.waiting && this.pending.get(id) === item) {
        this.pending.delete(id);
        item.controller.abort();
      }
    }
  }
}
