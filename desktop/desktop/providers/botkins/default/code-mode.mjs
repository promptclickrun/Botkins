// The Botkins harness's opt-in execute tool. The engine's own execute has a separate catalog,
// including engine administration and HTTP. Keep it denied. Give the same Code
// Mode interpreter only this turn's Botkins handlers, on the normal tool bridge.
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { defineTool, typedSchema } from "../../provider.mjs";
import { MAX_PARALLEL_READS, parallelReadTool } from "../../../tool-defer.mjs";
import { scrubDetails, scrubText } from "../gate.mjs";
import { hookedTool } from "./hooks.mjs";
import { WidgetProof } from "../../widget-proof.mjs";

export function codeModeEnabled(spec) {
  return spec.codeMode === true && !spec.sourcesOnly && !!spec.handlers;
}

export function codeModeTool(session, offered) {
  return defineTool("execute", {
    description: "Run a confined JavaScript program. Use search('keyword') to find callable tools and their signatures. Call tools.botkins_NAME({...}) with await. Combine independent reads with Promise.all and return just the needed data. No imports, network, timers or direct file access. Up to 32 calls including search, 16 KiB output.",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
    handler: ({ code }, { signal }) => run(session, offered, code, signal),
  });
}

async function run(session, offered, code, signal) {
  if (typeof code !== "string" || !code.trim()) throw new Error("Give execute a JavaScript program in code.");
  const turn = session.turn;
  const check = () => {
    signal.throwIfAborted();
    if (!turn || session.turn !== turn || session.stopRequested || session.closed || !codeModeEnabled(session.spec)) throw new Error("This turn has ended.");
  };
  check();
  const tools = new Map(offered.map(tool => ["botkins_" + tool.name, tool]));
  const worker = new Worker(new URL("./code-mode-worker.mjs", import.meta.url), {
    env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
    workerData: {
      code,
      tools: Array.from(tools, ([name, tool]) => ({ name, description: tool.description, input: typedSchema(tool.parameters ?? { type: "object" }) })),
    },
  });
  const done = Promise.withResolvers();
  const stop = () => done.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  const running = new Map();
  const queued = [];
  let closed = false;
  let writing = false;

  async function invoke({ id, name, args }, controller) {
    const tool = tools.get(name);
    try {
      check();
      if (!tool || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected an available tool and an argument object.");
      // Code Mode uses JSON schemas for discovery. Validate again on the host.
      const { validateToolArguments } = await import("@earendil-works/pi-ai");
      const input = validateToolArguments({ ...tool, parameters: tool.parameters ?? { type: "object" } }, { name, arguments: args });
      check();
      controller.signal.throwIfAborted();
      const toolCallId = "cm_" + randomUUID();
      session.emit("tool.execution_start", { toolCallId, toolName: tool.name, arguments: scrubDetails(session, input), via: "execute" });
      let text;
      try {
        text = await hookedTool(session, tool).handler(input, { toolCallId, signal: controller.signal });
        if (text instanceof WidgetProof) throw new Error("Run render_widget directly or through a single tool_call outside Code Mode so you can inspect the images.");
        session.emit("tool.execution_complete", { toolCallId, toolName: tool.name, success: true, result: { content: text }, via: "execute" });
      } catch (error) {
        session.emit("tool.execution_complete", { toolCallId, toolName: tool.name, success: false, error: { message: scrubText(session, error.message) }, via: "execute" });
        throw error;
      }
      check();
      // The bridge represents structured tool results as JSON text.
      let value = text;
      try { value = JSON.parse(text); } catch {}
      if (!closed) worker.postMessage({ id, value });
    } catch (error) {
      if (!closed) worker.postMessage({ id, error: scrubText(session, error.message || "The tool failed.") });
    }
  }

  // Admit up to four adjacent verified reads. A write, dispatcher or unknown
  // tool waits for its predecessors and runs alone, even inside Promise.all.
  function drain() {
    while (!closed && queued.length && !writing && running.size < MAX_PARALLEL_READS) {
      const read = parallelReadTool(tools.get(queued[0].name));
      if (!read && running.size) return;
      const call = queued.shift();
      const controller = new AbortController();
      running.set(call.id, controller);
      writing = !read;
      void invoke(call, controller).finally(() => {
        running.delete(call.id);
        if (!read) writing = false;
        drain();
      });
    }
  }

  worker.on("message", message => {
    if (closed) return;
    if (message.type === "result") done.resolve(message.value);
    if (message.type === "error") done.reject(new Error(message.error));
    if (message.type === "cancel") {
      const i = queued.findIndex(call => call.id === message.id);
      if (i >= 0) queued.splice(i, 1);
      running.get(message.id)?.abort();
    }
    if (message.type === "call") {
      queued.push(message);
      drain();
    }
  });
  worker.once("error", done.reject);
  worker.once("exit", () => done.reject(new Error("The Code Mode worker stopped.")));
  try {
    return await done.promise;
  } finally {
    closed = true;
    signal.removeEventListener("abort", stop);
    for (const controller of running.values()) controller.abort();
    await worker.terminate();
  }
}
