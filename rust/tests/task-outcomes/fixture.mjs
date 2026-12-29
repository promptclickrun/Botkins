// A scripted model for transport experiments. Only the tools can see the
// three source facts. Keep the provider's decisions separate from grading.
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

// The dedicated reference run counts synthetic payloads after each
// program exits. No usage data is injected into the transport.
const estimate = process.env.OUTCOMES_REFERENCE
  ? await import("./reference.mjs")
  : null;
const encoder = estimate?.referenceEncoder(process.env.OUTCOMES_REFERENCE);

export const model = "gpt-6.2-astra";
export const effort = "xhigh";
export const modelEntry = {
  id: model,
  name: model,
  contextWindow: 200000,
  maxTokens: 8192,
  reasoning: true,
  input: ["text"],
  cost: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
};
export const tasks = ["brief", "recovery", "wide"];

export async function repository(folder, task, repeat = 0) {
  if (!tasks.includes(task)) throw Error("Unknown fixture");
  const file = "evidence.txt";
  const proofs = ["first", "middle", "last"].map(
    (label) =>
      label +
      "=" +
      createHash("sha256")
        .update(JSON.stringify(["file-v1", task, repeat, label]))
        .digest("hex")
        .slice(0, 8),
  );
  const lines = Array.from(
    { length: task === "wide" ? 3601 : 17 },
    (_, i) => "Log line " + String(i).padStart(4, "0") + " | transaction proceeded normally in region north.",
  );
  proofs.forEach((proof, i) => {
    lines[i * ((lines.length - 1) / 2)] = proof;
  });
  const text = lines.join("\n") + "\n";
  await writeFile(join(folder, file), text);
  const prompt =
    "Read evidence.txt in the current folder. Return the three records labeled first, middle and last, one per line, in that order. Include their labels. No other text.";
  const snapshot = createHash("sha256").update(JSON.stringify(text)).digest("hex");
  return { prompt, file, folder, task, proofs, bytes: Buffer.byteLength(text), snapshot };
}

const array = (value) => (Array.isArray(value) ? value : []);
const nameOf = (tool) => (tool.function ?? tool).name;
const stem = (name) => name?.replace(/^botkins(?:-[a-f0-9]{16})?_/, "");
const findTool = (tools, names) => names.map((name) => tools.find((tool) => stem(nameOf(tool)) === name)).find(Boolean);
function callFor(body, job, step) {
  const name = (job.task === "recovery" || job.missingFirst) && step === 0 ? "obsolete.txt" : job.file;
  const path = name;
  const tools = array(body.tools);
  // The references case identifies three one-based lines in the prompt.
  // A shell-only program has the same opportunity to retrieve them at once.
  const anchors = job.task === "references" && job.lines?.length === 3 && job.lines.every((n) => Number.isSafeInteger(n) && n > 0);
  const script = anchors ? job.lines.map((n) => n + "p").join(";") : null;
  const search = job.task === "search" && path === "evidence.txt";
  const pattern = "^(first|middle|last)=";
  if (search) {
    const grep = findTool(tools, ["grep"]);
    if (grep)
      return {
        name: nameOf(grep),
        args: { pattern, path: ".", ...((grep.function ?? grep).parameters?.properties?.context && { context: 0 }) },
        kind: "grep",
        last: true,
      };
  }
  const select = search
    ? ["grep", "-E", pattern, "--", "evidence.txt"]
    : script && path === "evidence.txt"
      ? ["sed", "-n", script, "--", "evidence.txt"]
      : null;
  const command = select?.map((s) => "'" + s + "'").join(" ");
  // Some Responses clients describe their shell in the input.
  if (!tools.length && JSON.stringify(body.input ?? []).includes("exec_command")) {
    return { name: "exec_command", args: { cmd: command ?? "cat -- " + JSON.stringify(path) }, kind: "shell", last: !!command };
  }
  // Favor each application's native file read. For a shell-only harness the
  // sole command selects exact lines or prints one of the two fixture names.
  const read = findTool(tools, ["read", "read_file", "Read", "file_read"]);
  if (read && !search) {
    const params = (read.function ?? read).parameters?.properties ?? {};
    const key = ["path", "filePath", "file_path", "filename", "file"].find((k) => k in params) ?? "path";
    const args = { [key]: path };
    if (path === job.file && job.lines) {
      // The same decision rule runs in both arms. Prefer a supported batch
      // of explicit ranges, otherwise read the requested lines in order.
      if (params.ranges) {
        args.ranges = job.lines.map((start) => ({ start, end: start }));
        return { name: nameOf(read), args, kind: "ranges", last: true };
      }
      const index = step - Number(!!job.missingFirst);
      args.offset = job.lines[index];
      args.limit = 1;
    }
    return { name: nameOf(read), args, kind: "read" };
  }
  const shell = findTool(tools, ["exec_command", "shell_command", "shell", "bash", "terminal", "exec"]);
  if (!shell) return;
  const params = (shell.function ?? shell).parameters?.properties ?? {};
  const cmd = "cat -- '" + path.replaceAll("'", "'\\''") + "'";
  const value = params.command?.type === "array" ? (select ?? ["cat", "--", path]) : (command ?? cmd);
  return { name: nameOf(shell), args: "cmd" in params ? { cmd: command ?? cmd } : { command: value }, kind: "shell", last: !!command };
}

function frame(response, event, data) {
  if (event) response.write("event: " + event + "\n");
  response.write("data: " + JSON.stringify(data) + "\n\n");
}

function responses(response, text, action, id, parts) {
  const base = { id: "resp_" + id, object: "response", created_at: 1798425600, model, output: [], status: "in_progress" };
  let sequence = 0;
  const event = (type, more) => frame(response, type, { type, sequence_number: sequence++, ...more });
  event("response.created", { response: base });
  const output = [];
  for (const [index, { text: partText, phase, phaseOnlyAt }] of (parts ?? [{ text }]).entries()) {
    const item = action
      ? { type: "function_call", id: "fc_" + id, call_id: "call_" + id, name: action.name, arguments: "" }
      : { type: "message", id: "msg_" + id + (index ? "_" + index : ""), role: "assistant", content: [], ...(phase && { phase }) };
    const slot = { item_id: item.id, output_index: index };
    if (phaseOnlyAt === "end") delete item.phase;
    event("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress" } });
    if (action) {
      item.arguments = JSON.stringify(action.args);
      event("response.function_call_arguments.delta", { ...slot, delta: item.arguments });
      event("response.function_call_arguments.done", { ...slot, arguments: item.arguments });
    } else {
      const part = { type: "output_text", annotations: [], text: "" };
      event("response.content_part.added", { ...slot, content_index: 0, part });
      event("response.output_text.delta", { ...slot, content_index: 0, delta: partText });
      event("response.output_text.done", { ...slot, content_index: 0, text: partText });
      part.text = partText;
      item.content.push(part);
      event("response.content_part.done", { ...slot, content_index: 0, part });
    }
    item.status = "completed";
    if (phaseOnlyAt === "start") delete item.phase;
    event("response.output_item.done", { output_index: index, item });
    if (phaseOnlyAt === "end") item.phase = phase;
    output.push(item);
  }
  event("response.completed", { response: { ...base, status: "completed", output } });
  response.end();
}

function chat(response, body, text, action, id) {
  const tool = action && { id: "call_" + id, type: "function", function: { name: action.name, arguments: JSON.stringify(action.args) } };
  const message = { role: "assistant", content: tool ? null : text, ...(tool && { tool_calls: [tool] }) };
  const base = { id: "chatcmpl-" + id, model, created: 1798425600 };
  const finish_reason = action ? "tool_calls" : "stop";
  if (body.stream === false || body.stream == null) {
    response.setHeader("Content-Type", "application/json");
    return response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }] }));
  }
  const send = (delta, reason = null) =>
    frame(response, "", { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] });
  send({ role: "assistant", content: "" });
  send(tool ? { tool_calls: [{ index: 0, ...tool }] } : { content: text });
  send({}, finish_reason);
  response.end("data: [DONE]\n\n");
}

export async function fixture(job, debug = false, session) {
  if (session?.server) {
    session.reset(job);
    return session.server;
  }
  if (estimate && (session || job.synthesize)) throw Error("Reference pricing needs a fresh scripted task");
  const submitted = estimate ? [] : null;
  const requests = [];
  const seen = new Set();
  const labels = ["first", "middle", "last"];
  let error;
  let offered = 0;
  let throttled = false;
  const budget = () => (job.lines ? job.lines.length + Number(!!job.missingFirst) : job.task === "recovery" ? 2 : 1);
  let expectedCalls = budget();
  if (session)
    session.reset = (next) => {
      if (error || requests.some((r) => !r.finished)) throw Error("Unsettled provider request");
      job = next;
      expectedCalls = budget();
      requests.length = offered = 0;
      seen.clear();
      throttled = false;
    };
  const server = createServer(async (request, response) => {
    try {
      if (request.url.includes("/models")) {
        response.setHeader("Content-Type", "application/json");
        return response.end(JSON.stringify({ object: "list", data: [{ ...modelEntry, object: "model", owned_by: "fixture" }] }));
      }
      if (request.method !== "POST" || !/\/(responses|chat\/completions)(\?|$)/.test(request.url)) {
        if (debug) console.error("Unexpected endpoint", request.method, request.url?.split("?")[0]);
        return response.writeHead(404).end();
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      let bytes = Buffer.concat(chunks);
      if (request.headers["content-encoding"] === "zstd") bytes = zstdDecompressSync(bytes);
      if (request.headers["content-encoding"] === "gzip") bytes = gunzipSync(bytes);
      const body = JSON.parse(bytes);
      const items = array(body.input ?? body.messages);
      const results = items.filter((m) => m.role === "tool" || m.type === "function_call_output");
      // Auxiliary title requests are never allowed to see or perform a tool.
      const main = items.some((m) => m.role === "user" && JSON.stringify(m.content).includes(job.prompt.slice(0, 35)));
      const row = {
        received: performance.now(),
        bytes: bytes.length,
        main,
        model: body.model,
        effort: body.reasoning?.effort ?? body.reasoning_effort ?? null,
        tools: array(body.tools).length,
        wire: body.input ? "responses" : "chat",
        results: results.length,
      };
      requests.push(row);
      if (debug)
        console.error(
          "Request",
          JSON.stringify(row),
          array(body.tools).map(nameOf).slice(0, 18),
          results.map((m) => JSON.stringify(m.output ?? m.content).slice(0, 135)),
        );
      if (requests.length > 10) throw Error("Unbounded requests");
      if (main && job.throttle && results.length && !throttled) {
        throttled = true;
        row.rejected = 429;
        submitted?.push([body, main, null]);
        row.finished = performance.now();
        response.writeHead(429, { "Retry-After": "0", "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Temporary test rate limit", type: "rate_limit_error", code: "rate_limit_exceeded" } }));
        return;
      }
      let action, scripted;
      if (main && job.reply) {
        scripted = await job.reply(body, results, row);
        action = scripted.action;
        if (action) row.action = action.kind;
      } else if (main) {
        for (const result of results) {
          const output = result.output ?? result.content ?? "";
          if (job.inspect) job.inspect(output);
          const returned = JSON.stringify(output);
          // Read only facts actually returned by tools. Do not consult
          // expected values to synthesize an answer.
          for (const [record] of returned.matchAll(/(?:first|middle|last)=[0-9a-f]{8}\b/g)) seen.add(record);
        }
        const preparation = job.beforeRead?.(body, results);
        if (preparation) {
          action = preparation;
          row.action = action.kind;
        } else if (offered < expectedCalls) {
          action = callFor(body, job, offered);
          if (action) {
            offered = action.last ? expectedCalls : offered + 1;
            row.action = action.kind;
          }
        }
      }
      const facts = labels.map((label) => [...seen].find((s) => s.startsWith(label + "=")));
      if (main && !action && !scripted && job.synthesize) {
        // Only the literal request and the results actually observed are
        // available. The keys and source file are outside this interface.
        scripted = await job.synthesize(job.prompt, results);
        row.solver = scripted.stats;
      }
      const text = scripted?.text ?? (main ? (facts.every(Boolean) ? facts.join("\n") : "I couldn't verify every record.") : "Repository check");
      submitted?.push([body, main, { text, action, parts: scripted?.parts }]);
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.setHeader("Cache-Control", "no-cache");
      const id = requests.length + "_" + randomUUID().slice(0, 8);
      if (body.input) responses(response, text, action, id, scripted?.parts);
      else chat(response, body, text, action, id);
      row.finished = performance.now();
    } catch (e) {
      error = e.message;
      response.writeHead(400).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = {
    url: "http://127.0.0.1:" + server.address().port + "/v1",
    requests,
    seen,
    get volume() {
      if (!submitted) return;
      const meter = estimate.createMeter(encoder);
      for (const entry of submitted) meter.request(...entry);
      return meter.record();
    },
    get error() {
      return error;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  if (session) session.server = endpoint;
  return endpoint;
}
