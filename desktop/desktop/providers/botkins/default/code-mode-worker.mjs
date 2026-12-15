// Only the interpreter runs here. Each program gets a fresh worker, with no
// environment, fetch extension, app objects, model credentials or tool handlers.
import { parentPort, workerData } from "node:worker_threads";
import { CodeMode, Tool } from "@opencode/codemode";
import * as Effect from "effect/Effect";

const pending = new Map();
let sequence = 0;
parentPort.on("message", ({ id, value, error }) => {
  const task = pending.get(id);
  if (!task) return;
  pending.delete(id);
  if (error !== undefined) task.reject(new Error(error));
  else task.resolve(value);
});

function call(name, args, signal) {
  const id = ++sequence;
  const task = Promise.withResolvers();
  pending.set(id, task);
  signal.addEventListener("abort", () => {
    if (pending.delete(id)) parentPort.postMessage({ type: "cancel", id });
  }, { once: true });
  parentPort.postMessage({ type: "call", id, name, args });
  return task.promise;
}

const tools = Object.fromEntries(workerData.tools.map(({ name, description, input }) => [
  name,
  Tool.make({
    description, input, output: {},
    execute: args => Effect.tryPromise({ try: signal => call(name, args, signal), catch: error => error }),
  }),
]));
const runtime = CodeMode.make({ tools, limits: { maxToolCalls: 32, maxOutputBytes: 16 * 1024 } });
const { ok, value, error, logs, truncated, warnings } = await Effect.runPromise(runtime.execute(workerData.code));
if (!ok) parentPort.postMessage({ type: "error", error: error.message });
else parentPort.postMessage({ type: "result", value: logs?.length || warnings?.length || truncated ? { value, logs, warnings, truncated } : value });
