import { createHash } from "node:crypto";
import { z } from "zod";
import { id, InboxError, parse, ref } from "../external-inbox/contract.mjs";
import { mentioned } from "../external-inbox/service.mjs";
import { failure, invoke } from "./inbox-api.mjs";

export const version = "0.3.0";
const states = { pending: "submitted", claimed: "working", acknowledged: "working", in_progress: "working",
  completed: "completed", failed: "failed", declined: "rejected", cancelled: "canceled" };
const final = state => !["submitted", "working"].includes(state);
const historyLength = z.int().nonnegative().optional();
const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.int()]), method: z.string() });
const query = z.object({ id, historyLength });
const message = z.object({ kind: z.literal("message"), role: z.literal("user"), messageId: ref, contextId: id.optional(), taskId: id.optional(),
  parts: z.array(z.discriminatedUnion("kind", [z.object({ kind: z.literal("text"), text: z.string() }),
    z.object({ kind: z.literal("file"), file: z.object({ bytes: z.string(), name: z.string(), mimeType: z.string(), uri: z.never().optional() }) })])).min(1) });
const send = z.object({ message, metadata: z.object({ botId: ref.optional() }).optional(),
  configuration: z.object({ historyLength, blocking: z.boolean().optional(), acceptedOutputModes: z.array(z.string()).optional() }).optional() });

export function callable(api) {
  return api.bots().bots.filter(({ id: botId }) => api.authorize("bot.send", { botId }).ok && api.authorize("bot.receive", { botId }).ok);
}

function card({ api, request, response }) {
  const bots = callable(api);
  if (!bots.length) throw new InboxError("FORBIDDEN", "No callable bots.");
  const origin = new URL(process.env.BOTKINS_A2A_ORIGIN ?? `http://127.0.0.1:${request.socket.localPort}`);
  if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash ||
      !(origin.protocol === "https:" || (origin.protocol === "http:" && origin.hostname === "127.0.0.1"))) {
    throw new Error("Invalid BOTKINS_A2A_ORIGIN.");
  }
  response.setHeader("vary", "Authorization");
  return { name: "Botkins", description: "Send a request to a bot by skill ID in params.metadata.botId.", version: "1.0.0",
    protocolVersion: version, url: origin.origin + "/a2a", preferredTransport: "JSONRPC",
    capabilities: { streaming: true, pushNotifications: false },
    securitySchemes: { inbox: { type: "http", scheme: "bearer" } }, security: [{ inbox: [] }],
    defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
    skills: bots.map(({ id, name }) => ({ id, name, tags: ["inbox"], description: `Ask @${name} in the Inbox.` })) };
}

function lookup(api, taskId) {
  for (const bot of callable(api)) {
    const rounds = api.rounds(bot.id, taskId);
    if (rounds.length) return { bot, rounds, current: rounds.at(-1) };
  }
  throw new InboxError("NOT_FOUND", "Unknown task.");
}

function submit(api, { message, metadata }) {
  const { taskId, contextId, messageId, parts } = message;
  const prior = taskId && lookup(api, taskId);
  const bots = callable(api);
  const bot = prior ? prior.bot : metadata?.botId ? bots.find(b => b.id === metadata.botId) : bots.length === 1 && bots[0];
  if (!bot || (metadata?.botId && metadata.botId !== bot.id) || (prior && contextId && contextId !== prior.current.threadId)) {
    throw new InboxError("INVALID_INPUT", "Select one skill.");
  }
  const threadId = contextId ?? prior?.current.threadId;
  const text = parts.filter(p => p.kind === "text").map(p => p.text).join("\n");
  const files = parts.filter(p => p.kind === "file");
  if (files.length > 8 || (!files.length && !text.trim())) throw new InboxError("INVALID_INPUT", "Invalid parts.");
  const attachments = files.map(({ file }) => ({ name: file.name, mediaType: file.mimeType,
    ...invoke(api, "upload", { botId: bot.id, base64: file.bytes }) }));
  const idempotencyKey = "a2a:" + createHash("sha256").update(messageId).digest("hex");
  return api.a2aRequest(bot.id, { type: "request", version: 1, idempotencyKey, ...(threadId && { threadId }),
    text: mentioned(text, bot.name) ? text : `@${bot.name} ${text}`, attachments }, { messageId, taskId });
}

function project(api, taskId, length, cursor, prompt) {
  const { bot, rounds, current } = lookup(api, taskId);
  const contextId = current.threadId;
  const byRequest = new Map(rounds.map(r => [r.requestId, r]));
  const history = [], artifacts = [], updates = [];
  let page, status;
  do {
    page = api.read(bot.id, { threadId: contextId, cursor, limit: 100 });
    cursor = page.cursor;
    for (const event of page.events) {
      const round = byRequest.get(event.requestId);
      if (!round || event.type === "renew") continue;
      const { message, eventId, type } = event;
      const user = type === "request";
      const state = event.state === "completed" && round.outcome ? round.outcome : states[event.state];
      status = { state, timestamp: new Date(event.at).toISOString() };
      if (message) {
        const parts = message.text ? [{ kind: "text", text: message.text }] : [];
        for (const { attachmentId, sha256 } of message.attachments) {
          if (![attachmentId, sha256].every(id => api.authorize("attachment.read", { id }).ok)) continue;
          const { name, mediaType, base64 } = invoke(api, "attachment", { botId: bot.id, eventId, attachmentId });
          const file = { kind: "file", file: { name, mimeType: mediaType, bytes: base64 } };
          if (user) parts.push(file);
          else {
            const artifact = { artifactId: attachmentId, name, parts: [file] };
            artifacts.push(artifact);
            updates.push({ kind: "artifact-update", taskId, contextId, artifact, append: false, lastChunk: true });
          }
        }
        if (parts.length) {
          const item = { kind: "message", role: user ? "user" : "agent", taskId, contextId, parts, metadata: { "botkins.type": type },
            messageId: user ? round.messageId : message.messageId };
          history.push(item);
          if (!user) status.message = item;
          if (eventId === round.answer && round === current) prompt = item;
        }
      }
      if (round === current && prompt && (state === "input-required" || state === "rejected")) status.message = prompt;
      if (round === current) updates.push({ kind: "status-update", taskId, contextId, status, final: final(state) });
    }
  } while (page.hasMore);
  const task = { kind: "task", id: taskId, contextId, status, artifacts, history: length === 0 ? [] : history.slice(-(length ?? history.length)) };
  return { task, updates, cursor, bot, prompt };
}

function watch({ api, body, response, signal }, taskId, length, streaming) {
  const wrap = result => ({ jsonrpc: "2.0", id: body.id, result });
  let { task, cursor, bot, prompt } = project(api, taskId, length);
  return new Promise((resolve, reject) => {
    const off = api.subscribe(bot.id, wake);
    const offAccess = api.onAccessChange(wake);
    let queued, closed = false;
    function close() {
      if (closed) return;
      closed = true;
      off();
      offAccess();
      clearImmediate(queued);
      signal.removeEventListener("abort", close);
      response.off("close", close);
      resolve();
    }
    function write(value) {
      if (!response.write(`data: ${JSON.stringify(wrap(value))}\n\n`) && response.writableLength > 36 * 1024 * 1024) {
        response.destroy();
        close();
      }
    }
    function finish() {
      if (streaming) response.end();
      else resolve(wrap(task));
      close();
    }
    function wake() {
      if (queued || closed) return;
      queued = setImmediate(() => {
        queued = undefined;
        try {
          const next = project(api, taskId, length, streaming ? cursor : undefined, prompt);
          prompt = next.prompt;
          cursor = next.cursor;
          task = next.task;
          if (streaming) for (const update of next.updates) write(update);
          if (task.status && final(task.status.state)) finish();
        } catch (error) { reject(error); close(); }
      });
    }
    response.once("close", close);
    signal.addEventListener("abort", close, { once: true });
    if (streaming) {
      response.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
      write(task);
    }
    if (final(task.status.state)) finish();
  });
}

export async function a2a(ctx) {
  const { api, body, request } = ctx;
  const valid = envelope.safeParse(body).success;
  const error = (code, message) => ({ jsonrpc: "2.0", id: valid ? body.id : null, error: { code, message } });
  if (!valid) return error(-32600, "Invalid request.");
  const { method, params } = body;
  const requested = request.headers["a2a-version"];
  if (requested && ![version, "0.3"].includes(requested)) return error(-32004, "Use A2A 0.3.0.");
  if (method.startsWith("tasks/pushNotificationConfig/") || params?.configuration?.pushNotificationConfig) {
    return error(-32003, "Push notifications are not supported.");
  }
  try {
    let taskId, length, blocking;
    if (method === "message/send" || method === "message/stream") {
      const input = parse(send, params);
      const modes = input.configuration?.acceptedOutputModes;
      if (modes && !modes.some(m => ["text/plain", "text/*", "*/*"].includes(m))) return error(-32005, "Use text/plain.");
      length = input.configuration?.historyLength;
      blocking = input.configuration?.blocking;
      taskId = submit(api, input);
    } else if (["tasks/get", "tasks/cancel", "tasks/resubscribe"].includes(method)) {
      ({ id: taskId, historyLength: length } = parse(query, params));
      if (method === "tasks/cancel") {
        const { bot, current } = lookup(api, taskId);
        if (current.state === "completed" && current.outcome === "input-required") api.cancelInput(bot.id, current.requestId);
        else if (current.outcome !== "canceled") api.mutate(bot.id, { version: 1, type: "cancel", requestId: current.requestId,
          idempotencyKey: "a2a-cancel:" + current.requestId });
      }
    } else return error(-32601, "Method not found.");
    const streaming = method === "message/stream" || method === "tasks/resubscribe";
    if (streaming || blocking) return await watch(ctx, taskId, length, streaming);
    return { jsonrpc: "2.0", id: body.id, result: project(api, taskId, length).task };
  } catch (cause) {
    if (ctx.response.headersSent) throw cause;
    const { code } = failure(cause).error;
    if (code === "NOT_FOUND" || code === "FORBIDDEN") return error(-32001, "Task unavailable.");
    if (code === "INVALID_STATE" && method === "tasks/cancel") return error(-32002, "Task is not cancelable.");
    if (code === "INTERNAL" || code === "UNAVAILABLE") return error(-32603, "Inbox unavailable.");
    return error(-32602, code);
  }
}

export function registerA2A(register) {
  register("GET", "/.well-known/agent-card.json", card);
  register("POST", "/a2a", a2a);
}
