import { z } from "zod";
import { id, InboxError, page, parse, ref } from "../external-inbox/contract.mjs";
import { failure } from "./inbox-api.mjs";
import { webhookDelivery } from "./webhooks.mjs";

const subscribe = "/v1/inbox/subscribe";
const unsubscribe = "/v1/inbox/unsubscribe";
const poll = "/v1/inbox/read";
const subscription = page.omit({ limit: true }).extend({
  botId: ref, modes: z.array(ref).min(1).max(16),
});

function readPage(api, botId, options) {
  const result = api.read(botId, options);
  if (options.threadId && !result.cursor) throw new InboxError("NOT_FOUND", "Inbox thread not found.");
  return result;
}

function stream(api, response, botId, { threadId, cursor }, streams) {
  const read = () => readPage(api, botId, { threadId, cursor, limit: 1 });
  const first = read();
  let count = 0;
  for (const item of streams.values()) {
    if (item.principalId === api.principalId && ++count >= 32) throw new InboxError("INVALID_STATE", "Too many open streams.");
  }
  let scheduled, blocked = false;
  const unsubscribe = api.subscribe(botId, wake);
  function close() {
    if (!streams.delete(close)) return;
    unsubscribe();
    clearImmediate(scheduled);
    response.off("drain", drain);
    if (!response.destroyed) response.end();
  }
  function drain() {
    blocked = false;
    wake();
  }
  function write(next) {
    if (!next.events.length) return;
    cursor = next.cursor;
    blocked = !response.write(`id: ${cursor}\nevent: inbox\ndata: ${JSON.stringify(next)}\n\n`);
    if (blocked) response.once("drain", drain);
    else if (next.hasMore) wake();
  }
  function wake() {
    if (scheduled || blocked || response.destroyed) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      try { write(read()); }
      catch (error) { failure(error); close(); }
    });
  }
  streams.set(close, { principalId: api.principalId, read });
  response.once("close", close);
  response.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
  response.flushHeaders();
  write(first);
}

export function registerNotifications(register, host, signal) {
  const streams = new Map();
  const seen = new Set();
  const hooks = webhookDelivery(host);
  const modes = hooks.targets.size ? ["stream", "webhook", "poll"] : ["stream", "poll"];
  register("POST", subscribe, ({ api, body, response }) => {
    const { botId, modes: offered, ...options } = parse(subscription, body);
    const mode = offered.find(name => modes.includes(name) && (name !== "webhook" || hooks.targets.has(api.principalId)));
    if (!mode) throw new InboxError("INVALID_INPUT", "No supported notification mode.");
    if (mode === "poll") return { mode, ...readPage(api, botId, options) };
    if (mode === "webhook") return { mode, subscriptionId: hooks.subscribe(api, botId, options) };
    stream(api, response, botId, options, streams);
    seen.add(api.principalId);
  });
  if (hooks.targets.size) register("POST", unsubscribe, ({ api, body }) => {
    const { subscriptionId } = parse(z.strictObject({ subscriptionId: id }), body);
    hooks.unsubscribe(api, subscriptionId);
    return { ok: true };
  });
  return {
    discovery: { modes, subscribe, poll, ...(hooks.targets.size && { unsubscribe }) },
    streamStatus(principalId) {
      let count = 0;
      for (const entry of streams.values()) if (entry.principalId === principalId) count++;
      return { streams: count, observed: count ? "live" : seen.has(principalId) ? "disconnected" : "unverified" };
    },
    start() {
      hooks.start(signal);
      const off = host.onAccessChange(() => {
        for (const [close, { read }] of streams) {
          try { read(); }
          catch (error) { failure(error); close(); }
        }
      });
      signal.addEventListener("abort", () => {
        off();
        for (const close of streams.keys()) close();
      }, { once: true });
    },
  };
}
