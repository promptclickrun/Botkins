import { createServer } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import { INBOX_VERSION, InboxError, parse } from "../external-inbox/contract.mjs";
import { failure, registerInbox } from "./inbox-api.mjs";
import { mcp, parseError } from "./mcp.mjs";
import { registerNotifications } from "./notifications.mjs";
import { a2a, registerA2A } from "./a2a.mjs";
import { startPeers } from "./a2a-client.mjs";
import { configuredPeers } from "./a2a-peer.mjs";

const discovery = "/.well-known/botkins-external";
const endpoints = { version: INBOX_VERSION, enroll: "/v1/enroll", inbox: "/v1/inbox", mcp: "/mcp" };
const enrollment = z.strictObject({ code: z.string().min(1).max(256), profile: z.object({ name: z.string() }).loose() });
const status = { FORBIDDEN: 403, NOT_FOUND: 404, INVALID_INPUT: 400, UNSUPPORTED_VERSION: 400, UNAVAILABLE: 503, INTERNAL: 500 };

function send(res, code, value) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
function refuse(res, status, code) {
  send(res, status, { error: { code, retryable: false } });
}

// Bind a real caller, not a principal ID from the wire. Even long-lived adapters
// must go through the service again to read each event after a wake.
function scoped(caller, principals, { external, host }, bots, onAccessChange) {
  const api = {
    principalId: caller.principalId,
    onAccessChange,
    authorize: (action, context) => principals.authorize(caller, action, context),
    bots() {
      const list = bots();
      const visible = new Set(principals.botsFor(caller, "view", list.map(bot => bot.id)));
      return { bots: list.filter(bot => visible.has(bot.id)).map(({ id, name }) => ({ id, name })) };
    },
    subscribe(botId, wake) {
      api.read(botId, { limit: 1 });
      return host.subscribe(event => {
        if (event.principalId !== caller.principalId || event.botId !== botId) return;
        if (api.authorize("bot.view", { botId }).ok && api.authorize("bot.receive", { botId }).ok) wake();
      });
    },
  };
  for (const name of ["read", "get", "available", "mutate", "upload", "attachment", "rounds", "a2aRequest", "cancelInput", "endRemote",
    "subscribeWebhook", "unsubscribeWebhook"]) {
    api[name] = external[name].bind(null, caller);
  }
  return Object.freeze(api);
}

export async function listenExternal(workspace, port, install, peers) {
  const routes = new Map();
  const register = (method, path, handle) => {
    const key = `${method} ${path}`;
    if (routes.has(key) || [discovery, endpoints.enroll].includes(path)) throw new Error(`Duplicate external route: ${key}`);
    routes.set(key, handle);
  };
  registerInbox(register);
  if (workspace.agentPayments?.plans) {
    register("POST", "/v1/purchases/plans", ({ api, body }) => {
      parse(z.strictObject({}), body);
      return workspace.agentPayments.plans.list(api);
    });
    register("POST", "/v1/purchases/execute", async ({ api, body }) => {
      const { id } = parse(z.strictObject({ id: z.uuidv4() }), body);
      try { return await workspace.agentPayments.plans.run(id, api); }
      catch { throw new InboxError("FORBIDDEN", "This order plan is unavailable."); }
    });
  }
  register("POST", endpoints.mcp, mcp);
  registerA2A(register);
  const principals = workspace.inbox.principals.externalApi();
  const service = workspace.inbox.service;
  const stop = new AbortController();
  const notifications = registerNotifications(register, service.host, stop.signal);
  const extensions = { ...install?.(register), notifications: notifications.discovery };
  const forCaller = caller => scoped(caller, principals, service, () => workspace.state.bots, fn => workspace.inbox.principals.onChange(fn));

  async function handle(req, res) {
    res.setHeader("cache-control", "no-store");
    if (req.headers.origin !== undefined) return refuse(res, 403, "FORBIDDEN");
    if (req.method === "GET" && req.url === discovery) return send(res, 200, { ...endpoints, extensions });
    const enroll = req.method === "POST" && req.url === endpoints.enroll;
    const route = routes.get(`${req.method} ${req.url}`);
    if (!route && !enroll) {
      if (req.url === endpoints.mcp) {
        res.setHeader("allow", "POST");
        return refuse(res, 405, "METHOD_NOT_ALLOWED");
      }
      return refuse(res, 404, "NOT_FOUND");
    }
    const auth = enroll ? null : principals.authenticate(/^Bearer (\S+)$/i.exec(req.headers.authorization)?.[1]);
    if (auth && !auth.ok) {
      res.setHeader("www-authenticate", 'Bearer realm="Botkins Inbox"');
      return refuse(res, 401, "UNAUTHENTICATED");
    }
    let body;
    if (req.method === "POST") {
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"])) return refuse(res, 415, "INVALID_INPUT");
      const limit = enroll ? 16384 : 36 * 1024 * 1024;
      let size = 0;
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) {
          res.setHeader("connection", "close");
          return refuse(res, 413, "INVALID_INPUT");
        }
        chunks.push(chunk);
      }
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch {
        if (route === mcp || route === a2a) return send(res, 400, parseError());
        return refuse(res, 400, "INVALID_INPUT");
      }
    }
    if (stop.signal.aborted || res.destroyed) return;
    if (enroll) {
      const { code, profile } = parse(enrollment, body);
      const result = principals.enroll(code, profile);
      return result.ok ? send(res, 200, result) : refuse(res, 403, "INVITATION_CLOSED");
    }
    const api = forCaller(auth.caller);
    const value = await route({ api, body, request: req, response: res, signal: stop.signal });
    if (!res.headersSent && !res.destroyed) send(res, res.statusCode, value);
  }
  const server = createServer({ headersTimeout: 10000, requestTimeout: 120000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      const result = failure(error);
      send(res, status[result.error.code] ?? 409, result);
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  try { notifications.start(); }
  catch (error) {
    stop.abort();
    server.close();
    throw error;
  }
  try {
    startPeers(workspace.dir, peers ?? configuredPeers(), token => {
      const auth = principals.authenticate(token);
      if (!auth.ok) throw new Error("Unknown A2A principal.");
      return forCaller(auth.caller);
    }, stop.signal);
  } catch (error) { console.error("A2A peers unavailable:", error.code ?? "Check the private peer configuration."); }
  return { port: server.address().port, get active() { return server.listening && !stop.signal.aborted; },
    streamStatus: notifications.streamStatus, close() {
    stop.abort();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  } };
}
