import { createHash } from "node:crypto";
import https from "node:https";
import { isIP } from "node:net";
import { INBOX_VERSION } from "../external-inbox/contract.mjs";
import { publicLookup } from "../linkpreview.mjs";
import { AGENT_ID } from "../terminal/identity.mjs";
import { failure } from "./inbox-api.mjs";

const backoff = [1000, 5000, 30000];

// Only the host operator can choose a destination. Never take a URL from a client.
function destinations() {
  const targets = new Map();
  const raw = process.env.BOTKINS_EXTERNAL_WEBHOOKS;
  if (!raw) return targets;
  try {
    const entries = JSON.parse(raw);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error();
    for (const [id, value] of Object.entries(entries)) {
      if (typeof value !== "string") throw new Error();
      const url = new URL(value);
      if (!AGENT_ID.test(id) || url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash ||
          !url.hostname.includes(".") || isIP(url.hostname) || /\.(local|localhost|internal|lan)\.?$/i.test(url.hostname)) throw new Error();
      targets.set(id, { url, fingerprint: createHash("sha256").update(url.href).digest("hex") });
    }
  } catch {
    console.error("Invalid BOTKINS_EXTERNAL_WEBHOOKS. External Inbox webhooks are off.");
    targets.clear();
  }
  return targets;
}

function post(url, subscriptionId, eventId, signal) {
  return new Promise(resolve => {
    const body = JSON.stringify({ version: INBOX_VERSION, subscriptionId, eventId });
    const req = https.request(url, {
      method: "POST", agent: false, lookup: publicLookup(), signal,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "webhook-id": eventId },
    }, res => {
      res.destroy();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on("error", () => resolve(false)).end(body);
  });
}

export function webhookDelivery(host) {
  const targets = destinations();
  const store = host.webhooks;
  const active = new Map();
  function stop(id) {
    const job = active.get(id);
    if (!job) return;
    active.delete(id);
    clearTimeout(job.timer);
    clearImmediate(job.scheduled);
    job.request?.abort();
  }
  function wake(job) {
    if (job.scheduled || job.request || job.timer) return;
    job.scheduled = setImmediate(() => {
      job.scheduled = undefined;
      deliver(job).catch(error => { failure(error); stop(job.id); });
    });
  }
  async function deliver(job) {
    const { id, url } = job;
    const row = store.get(id);
    if (!row) return stop(id);
    const next = store.next(row);
    job.pending = next;
    if (!next) return;
    const retry = next.eventId === row.pendingId;
    const attempts = retry ? row.attempts : 0;
    if (attempts > backoff.length) {
      console.warn("External Inbox webhook stopped after repeated failures. Resume by polling.");
      store.remove(id);
      return stop(id);
    }
    const delay = retry ? Math.min(row.retryAt - Date.now(), backoff[attempts - 1]) : 0;
    if (delay > 0) {
      job.timer = setTimeout(() => { job.timer = undefined; wake(job); }, delay).unref();
      return;
    }
    // Count a lost response even if the process exits during the POST.
    const record = () => store.attempt(id, next.eventId, attempts + 1, Date.now() + (backoff[attempts] ?? 0));
    record();
    const controller = new AbortController();
    job.request = controller;
    const timeout = setTimeout(() => controller.abort(), 5000).unref();
    let accepted;
    try { accepted = await post(url, id, next.eventId, controller.signal); }
    finally { clearTimeout(timeout); job.request = undefined; }
    if (active.get(id) !== job) return;
    if (accepted) store.checkpoint(id, next.seq);
    else record();
    // A commit may have arrived while the POST was in flight, even on the last page.
    wake(job);
  }
  function invalidate(job) {
    stop(job.id);
    const row = store.get(job.id);
    if (row) watch(row);
  }
  function watch(row) {
    const { subscriptionId: id, principalId, botId } = row;
    const target = targets.get(principalId);
    if (target?.fingerprint !== row.target) return store.remove(id);
    if (active.has(id)) return;
    const job = { id, principalId, botId, url: target.url };
    active.set(id, job);
    wake(job);
  }
  return {
    targets,
    start(signal) {
      signal.addEventListener("abort", () => {
        for (const id of active.keys()) stop(id);
      }, { once: true });
      for (const row of store.all()) watch(row);
      if (!targets.size) return;
      const off = host.subscribe(event => {
        for (const job of [...active.values()]) {
          if (event.principalId !== job.principalId || event.botId !== job.botId) continue;
          if (event.cancelledRequestId && event.cancelledRequestId === job.pending?.requestId) invalidate(job);
          else wake(job);
        }
      });
      const changed = host.onAccessChange(removed => {
        for (const job of [...active.values()]) {
          if (!store.get(job.id)) stop(job.id);
          else if (removed && removed === job.pending?.conversationId) invalidate(job);
        }
      });
      signal.addEventListener("abort", () => {
        off();
        changed();
      }, { once: true });
    },
    subscribe(api, botId, options) {
      const id = api.subscribeWebhook(botId, options, targets.get(api.principalId).fingerprint);
      watch(store.get(id));
      return id;
    },
    unsubscribe(api, id) {
      api.unsubscribeWebhook(id);
      stop(id);
    },
  };
}
