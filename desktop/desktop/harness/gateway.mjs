// The gateway: where a harness (Botkins, the Copilot runtime, Pi) sends the model requests of a
// provider it doesn't own. It is a small server on this computer only (127.0.0.1, a port of its
// own) that answers only to the secret the harness was given for this run of the app, and turns
// away any request that names a browser origin.
//
//   POST /chatgpt/responses    OpenAI Responses format    → the person's ChatGPT plan (chatgpt.mjs)
//   POST /claude/v1/messages   Anthropic Messages format  → the person's Claude plan, through
//                                                           Claude Code (claude.mjs)
//   POST /copilot/v1/messages | /responses | /chat/completions
//                                                         → GitHub Copilot's models, signed with
//                                                           headers the Copilot runtime lends
//                                                           (copilot.mjs, providers/copilot/relay.mjs)
//   POST /opencode/chat/completions                       → a model the person connected in
//                                                           OpenCode, one step of an OpenCode
//                                                           session (opencode.mjs)
//   POST /key/<provider>/chat/completions | /responses     → OpenRouter, Azure Foundry or an
//                                                           OpenAI endpoint, with the key the
//                                                           person gave (providers/keyed)
//   POST /botkins/<any route above>                           → the same route, for the Botkins
//                                                           harness: its own
//                                                           prompt text and tools are taken out
//                                                           first (botkins-scrub.mjs), and its images
//                                                           and stale tool output fitted as the
//                                                           Botkins legacy harness's (botkins-context.mjs)
//
// No plan's sign-in, and no key, passes through a harness: it is added here (or stays in the
// program that holds it), for the one request that needs it.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { assemble, ClaudePool, claudeTurn, PlanError, sessionIdFor } from "./claude.mjs";
import { ClaudeDeferralRegistry } from "./claude-defer.mjs";
import { ClaudeRelay } from "./claude-relay.mjs";
import { chatgptTurn, completeOutput, openAIRequest } from "./chatgpt.mjs";
import { isAstra63 } from "../model-speed.mjs";
import { COPILOT_ENDPOINTS, copilotBody, copilotHeaders, copilotUrl } from "./copilot.mjs";
import { completion } from "./opencode.mjs";
import { KEYED, KEY_PATHS } from "../providers/keyed/config.mjs";
import { speedLedger } from "../pricing/index.mjs";
import { scrubBotkinsRequest, trustedPrompts as appTrustedPrompts, UntrustedPrompt } from "./botkins-scrub.mjs";
import { bridgeRoute, renameAnswer, toModelNames } from "./botkins-names.mjs";
import { connectionRoute, isWarmingRequest, botkinsSessions as appBotkinsSessions, SESSION_HEADER, trackGeneration } from "./botkins-sessions.mjs";
import { leadingSystemText } from "./request-prompt.mjs";
import { filterResults, resultFilters as appResultFilters, UncheckedResults } from "./botkins-results.mjs";
import { botkinsTimings as appBotkinsTimings } from "./botkins-timing.mjs";
import { tapCacheWrites, warmingUsage } from "./botkins-cache-writes.mjs";
import { fitBotkinsRequest, botkinsContexts as appBotkinsContexts } from "./botkins-context.mjs";
import { payloadTools, requestContextBreakdown, requestToolSchema } from "../tool-schema-size.mjs";

const MAX_BODY = 64 * 1024 * 1024;

function applyLongCacheTtl(body) {
  const upgrade = (block) => {
    if (block && typeof block === "object" && block.cache_control?.type === "ephemeral" && !block.cache_control.ttl) {
      block.cache_control = { ...block.cache_control, ttl: "1h" };
    }
  };
  if (Array.isArray(body.system)) for (const part of body.system) upgrade(part);
  if (Array.isArray(body.tools)) for (const tool of body.tools) upgrade(tool);
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (Array.isArray(message?.content)) for (const part of message.content) upgrade(part);
    }
  }
}

/** Caps a request's reply length at a session's own limit (maxOutputTokens), in whichever field the format uses. */
function clampOutput(body, max) {
  if (!Number.isInteger(max) || max <= 0) return;
  for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (typeof body[field] === "number" && body[field] > max) body[field] = max;
  }
  // Anthropic refuses a thinking budget that isn't below max_tokens (Pi's rule: max - 1024 for the
  // reply) or is under its 1024 minimum: a reply cap too small for both goes without thinking.
  const thinking = body.thinking;
  const reply = body.max_tokens;
  if (!thinking || typeof thinking !== "object" || thinking.type !== "enabled" || typeof reply !== "number") return;
  if (reply - 1024 < 1024) delete body.thinking;
  else if (typeof thinking.budget_tokens === "number" && thinking.budget_tokens > reply - 1024) body.thinking = { ...thinking, budget_tokens: reply - 1024 };
}

/**
 * The longer prompt cache (Settings › Keep prompt cache longer) on a Botkins request, as Pi asks for it
 * on the Botkins legacy harness: cache_control ttl "1h" on Anthropic Messages (a Claude plan, Copilot's
 * Claude), prompt_cache_retention "24h" on Copilot's OpenAI APIs (copilot.mjs copilotBody takes it
 * out again where Copilot refuses it, for both engines). ChatGPT's plan and key providers keep the
 * default, as on Botkins legacy (harness/index.mjs GATEWAY_PLANS, keyCompat).
 */
function applyLongCache(body, api, path) {
  if (api === "messages" && (path.startsWith("/claude") || path === "/copilot/v1/messages")) applyLongCacheTtl(body);
  else if ((path === "/copilot/responses" || path === "/copilot/chat/completions") && body.prompt_cache_retention === undefined) body.prompt_cache_retention = "24h";
}

export class Gateway {
  /**
   * @param options.chatgpt  { signIn(), renew() } for the ChatGPT plan, or null when there is none.
   * @param options.claude   async () => ({ file, env, cwd, bridge, report? }) for the Claude plan, or null.
   * @param options.keyed    (providerId) => { baseUrl, query?, headers, secrets } | null: where a key provider's
   *                         requests go, with its key in the headers (providers/keyed). Null for none.
   * @param options.copilot  () => the Copilot relay (providers/copilot/relay.mjs) | null.
   * @param options.opencode () => the OpenCode relay (opencode.mjs) | null.
   * @param options.version  Botkins' version.
   * @param options.waiting  How many runs of Claude Code wait for a request (claude.mjs, ClaudePool). 0 for none.
   * @param options.settleMs How long such a run must have waited before it takes a request (tests pass 0).
   * @param options.fetch, options.launch  For tests.
   */
  constructor({ chatgpt = null, claude = null, keyed = () => null, copilot = () => null, opencode = () => null, speedTier = async () => undefined, version = "", fetch: fetcher = globalThis.fetch, launch, waiting = 2, settleMs, claudeDeferral = {}, log = () => {}, ledger = speedLedger, trustedPrompts = appTrustedPrompts, resultFilters = appResultFilters, botkinsTimings = appBotkinsTimings, botkinsContexts = appBotkinsContexts, botkinsSessions = appBotkinsSessions } = {}) {
    Object.assign(this, { chatgpt, claude, keyed, copilot, opencode, speedTier, version, fetch: fetcher, launch, log, ledger, trustedPrompts, resultFilters, botkinsTimings, botkinsContexts, botkinsSessions });
    // Loopback relay stabilizing Claude Code's outbound POST /v1/messages request bodies for prompt caching.
    this.relay = claude ? new ClaudeRelay({ log }) : null;
    // Per-session cache-safe tool deferral registry for the Claude gateway path.
    this.claudeDeferral = new ClaudeDeferralRegistry(claudeDeferral);
    // Runs of Claude Code that have finished starting, so a reply begins at once and doesn't stop in its middle.
    this.pool = claude && waiting > 0 ? new ClaudePool({ size: waiting, relay: this.relay, log, ...(settleMs !== undefined && { settleMs }), ...(launch && { launch }) }) : null;
    this.secret = randomBytes(24).toString("base64url");
    this.server = null;
    this.listening = null;
  }

  /** Updates per-session Claude tool deferral policy (always/deferred/disabled tools, enabled flag, usage). */
  setClaudeSessionPolicy(sessionKey, policy) {
    this.claudeDeferral.setPolicy(sessionKey, policy);
  }

  /** Clears per-session Claude tool deferral state when a chat restarts or is deleted. */
  clearClaudeSession(sessionKey) {
    this.claudeDeferral.clearSession(sessionKey);
  }

  /** Searches currently live deferred tools for a Claude gateway session (for client-side `tool_search`). */
  searchClaudeTools(sessionKey, options = {}) {
    return this.claudeDeferral.search(sessionKey, options);
  }

  /** Returns the latest sent-tool metrics for a Claude gateway session, if deferral is active. */
  getClaudeToolUsage(sessionKey) {
    return this.claudeDeferral.getToolUsage(sessionKey);
  }

  /** Subscribes to the tool-schema size of each Claude request as it goes out: listener(sessionKey, { tools, chars, tokens } | null). */
  onClaudeRequest(listener) {
    return this.claudeDeferral.onRequest(listener);
  }
  /** Subscribes to per-session sent-tool metric updates when Claude gateway requests are prepared. */
  onClaudeToolUsage(listener) {
    return this.claudeDeferral.onToolUsage(listener);
  }
  /** Starts listening on first use. Resolves with the address ("http://127.0.0.1:<port>"). */
  start() {
    this.listening ??= new Promise((resolve, reject) => {
      const server = createServer((request, response) => void this.handle(request, response));
      server.on("error", reject);
      server.on("close", () => {
        if (this.server !== server) return;
        this.server = null;
        this.listening = null;
      });
      // A model can think for minutes before its first word.
      server.requestTimeout = 0;
      server.headersTimeout = 0;
      server.keepAliveTimeout = 0;
      server.listen(0, "127.0.0.1", () => {
        this.server = server;
        server.unref();
        resolve("http://127.0.0.1:" + server.address().port);
      });
    }).catch((error) => {
      this.listening = null;
      throw error;
    });
    return this.listening;
  }
  /**
   * Starts the waiting runs of Claude Code for a model, so the first request for it is answered by
   * one that has finished starting. Called when a chat on a Claude plan's model is opened.
   */
  async warm(model) {
    if (!this.pool || !this.claude) return;
    try {
      const run = await this.claude();
      await this.relay?.start();
      this.pool.ensure({ file: run.file, env: run.env, cwd: run.cwd, tmp: run.tmp, model });
    } catch (error) {
      this.log("gateway: " + (error?.message ?? error));
    }
  }
  async stop() {
    this.pool?.stop();
    await this.relay?.stop();
    const server = this.server;
    this.server = null;
    this.listening = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  allowed(request) {
    // The OpenAI client sends "Authorization: Bearer"; the Anthropic one may send "x-api-key".
    const given = Buffer.from(/^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? String(request.headers["x-api-key"] ?? ""));
    const wanted = Buffer.from(this.secret);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }
  async handle(request, response) {
    let failed = false;
    const fail = (error, anthropic) => {
      failed = true;
      const status = error instanceof PlanError ? error.status : 500;
      const message = error instanceof PlanError ? error.message : "The request couldn't be sent: " + (error?.message ?? error);
      const type = error instanceof PlanError ? error.type : "api_error";
      if (!(error instanceof PlanError)) this.log("gateway: " + (error?.message ?? error));
      if (response.headersSent) return response.destroy();
      const body = JSON.stringify(anthropic ? { type: "error", error: { type, message } } : { error: { message, type, code: type } });
      response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
    };
    let path = new URL(request.url, "http://127.0.0.1").pathname.replace(/\/+$/, "");
    // The Botkins harness's requests: the same routes, cleaned of the engine's own text first. Its
    // config names a connection (/botkins/c/<name>/...); the session comes in the engine's session
    // header, and the request goes on to that session's own address for the connection
    // (harness/botkins-sessions.mjs). The older /botkins/b/<bridge>/... route still names the session itself.
    // Existing engine configs may still carry the old prefix. Apply the same checks to both.
    const botkins = path.startsWith("/botkins/") || path.startsWith("/next/");
    let bridge = null;
    let botkinsSession = null;
    let connection = null;
    if (botkins) {
      const route = path.slice(path.indexOf("/", 1));
      connection = connectionRoute(route);
      if (connection) {
        botkinsSession = this.botkinsSessions?.get(request.headers[SESSION_HEADER]) ?? null;
        const own = botkinsSession?.routes?.get(connection.connection);
        bridge = botkinsSession?.bridge ?? null;
        path = own ? own + connection.rest : "/not-found";
      } else {
        ({ bridge, path } = bridgeRoute(route));
        path ??= "/not-found";
      }
    }
    const anthropic = path.startsWith("/claude") || path === "/copilot/v1/messages";
    let longCache = false;
    try {
      // A page in a browser must never reach a plan: one that names an origin is turned away unread.
      if (request.headers.origin) throw new PlanError(403, "permission_error", "Forbidden");
      if (!this.allowed(request)) throw new PlanError(401, "authentication_error", "Unauthorized");
      if (request.method !== "POST") throw new PlanError(405, "invalid_request_error", "Method not allowed");
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY) throw new PlanError(413, "request_too_large", "The request is too large.");
        chunks.push(chunk);
      }
      let raw = Buffer.concat(chunks).toString("utf8");
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new PlanError(400, "invalid_request_error", "The request isn't JSON.");
      }
      let botkinsTiming = null;
      if (botkins) {
        const api = path.endsWith("/messages") ? "messages" : path.endsWith("/responses") ? "responses" : "chat";
        const warming = connection && isWarmingRequest(body, api);
        // The native scheduler is server-wide. A loop can outlive a disabled
        // setting or a released chat. Never send these requests to the plan.
        if (warming && !botkinsSession?.canWarm?.()) throw new PlanError(403, "permission_error", "Cache warming is off for this session.");
        try {
          // A request on a connection route belongs to a session Botkins started, or to none.
          if (connection && !botkinsSession) throw new UntrustedPrompt("a request from no Botkins session");
          // A known session asking on a connection it wasn't given: there's nowhere to send it.
          if (connection && !botkinsSession.routes?.has(connection.connection)) throw new PlanError(404, "not_found_error", "Not found");
          scrubBotkinsRequest(body, api, this.trustedPrompts, botkinsSession);
          // The compatible Chat adapter omits the key, so the OpenCode relay would create
          // a fresh upstream session on every tool step. Use the verified engine id (also
          // Botkins' normal Responses key) only on routes that support conversation affinity.
          if (botkinsSession && (path === "/opencode/chat/completions" || path === "/copilot/responses" || path.startsWith("/chatgpt/"))) {
            body.prompt_cache_key = request.headers[SESSION_HEADER];
          }
          clampOutput(body, botkinsSession?.maxOutputTokens);
        } catch (error) {
          if (!(error instanceof UntrustedPrompt)) throw error;
          // Refused, never forwarded: the log names the reason only, never the text.
          this.log("gateway: refused a Botkins harness request: " + error.reason + ".");
          throw new PlanError(400, "invalid_request_error", error.message);
        }
        // The engine's own tool results and MCP results get the session's secret scrubbing and
        // post-tool hooks before the model sees them (botkins-results.mjs), as the legacy Gate gives them.
        try {
          await filterResults(body, api, bridge && this.resultFilters.get(bridge));
        } catch (error) {
          if (!(error instanceof UncheckedResults)) throw error;
          this.log("gateway: refused a Botkins harness request: tool results with no session to check them.");
          throw new PlanError(400, "invalid_request_error", error.message);
        }
        // Stale tool output cleared and only the newest images sent, per session and in batches so
        // the cached prefix holds, as the Botkins legacy harness does (botkins-context.mjs).
        const retention = bridge ? this.botkinsTimings?.getRetention?.(bridge) : undefined;
        const fitted = fitBotkinsRequest(body, api, bridge ? this.botkinsContexts?.state(bridge) ?? null : null, { cacheRetention: retention ?? "short", warming });
        // Kept with the chat, so a restart of Botkins sends the same again (botkins-context.mjs).
        if (bridge && !warming) this.botkinsContexts?.keep?.(bridge, fitted.changed);
        // The model sees one stable name for Botkins' tools, so its prompt cache holds across chats;
        // the engine gets its own names back in the answer.
        if (bridge) {
          body = toModelNames(body, bridge, botkinsSession?.codeMode);
          const warm = warming && botkinsSession.onWarm ? warmingUsage(api) : null;
          if (warm) {
            const at = Date.now();
            const engineId = request.headers[SESSION_HEADER];
            const model = body.model;
            response.once("finish", () => {
              if (failed || response.statusCode !== 200 || this.botkinsSessions.get(engineId) !== botkinsSession || !botkinsSession.canWarm()) return;
              const usage = warm.result();
              if (!usage) return;
              try {
                botkinsSession.onWarm({ ...usage, at, model });
              } catch (error) {
                this.log("gateway: could not record cache warming: " + error.message);
              }
            });
          }
          const primary = botkinsSession && !warming && body.stream === true && leadingSystemText(body, api) === botkinsSession.prompt;
          renameAnswer(response, bridge, botkinsSession?.codeMode, primary ? trackGeneration(botkinsSession, response) : warm?.observe);
          if (retention === "long") {
            applyLongCache(body, api, path);
            longCache = true;
          }
          const onTiming = !warming && this.botkinsTimings?.get(bridge);
          if (onTiming) {
            botkinsTiming = onTiming;
            try { onTiming("request", Date.now()); } catch {}
            const toolSchema = requestToolSchema(payloadTools(body));
            if (toolSchema) try { onTiming("toolSchema", toolSchema); } catch {}
            const breakdown = requestContextBreakdown(body);
            if (breakdown) try { onTiming("contextBreakdown", breakdown); } catch {}
            let responded = false;
            const prevWriteHead = response.writeHead;
            response.writeHead = function (...args) {
              if (!failed && !responded) {
                responded = true;
                try { onTiming("response", Date.now()); } catch {}
              }
              return prevWriteHead.apply(this, args);
            };
            // The engine keeps only the total of an answer's cache writes; Anthropic's own 1h/5m
            // split is read here, as the answer passes (before the renaming), for the session's pricing.
            if (anthropic) tapCacheWrites(response, (split) => onTiming("cacheWrites", split));
          }
        }
        // The original bytes are stale. Plan routes use the object directly,
        // so only serialize when a route actually forwards JSON text.
        raw = null;
      }
      // The runtime hanging up ends the work behind the request.
      const gone = new AbortController();
      response.on("close", () => !response.writableFinished && gone.abort());
      // A key provider gets the person's key in place of this run's secret.
      const keyRoute = path.match(/^\/key\/([^/]+)\/(.+)$/);
      if (keyRoute) {
        const [, id, endpoint] = keyRoute;
        if (!Object.hasOwn(KEYED, id) || !KEY_PATHS.includes(endpoint)) throw new PlanError(404, "not_found_error", "Not found");
        return await this.keyedRequest(id, endpoint, body, raw, request, response, gone.signal);
      }
      const copilotRoute = path.match(/^\/copilot\/(.+)$/);
      if (copilotRoute) {
        if (!Object.hasOwn(COPILOT_ENDPOINTS, copilotRoute[1])) throw new PlanError(404, "not_found_error", "Not found");
        return await this.copilotRequest(copilotRoute[1], body, raw, request, response, gone.signal);
      }
      if (path === "/opencode/chat/completions") return await this.opencodeRequest(body, response, gone.signal);
      const route = path.match(/^\/(chatgpt|claude)(?:\/s\/([^/]+))?(?:\/(fast|ultrafast))?(\/.*)$/);
      if (route) {
        const [, plan, rawSession, requestedSpeed, endpoint] = route;
        const speed = plan === "chatgpt" && requestedSpeed === "ultrafast" && isAstra63(body?.model) ? undefined : requestedSpeed;
        let sessionKey = null;
        if (rawSession) {
          try {
            sessionKey = decodeURIComponent(rawSession);
          } catch {
            throw new PlanError(400, "invalid_request_error", "Invalid session identifier.");
          }
        }
        const tier = speed ? await this.speedTier(plan === "chatgpt" ? "codex" : "claude", body.model, speed).catch(() => undefined) : undefined;
        if (plan === "chatgpt" && !sessionKey && endpoint === "/responses") return await this.chatgptRequest(body, response, gone.signal, tier, speed);
        // A Botkins session's longer cache reaches the request Claude Code sends (its own marks), through the relay.
        const onBreakdown = botkinsTiming ? (breakdown) => { if (breakdown) try { botkinsTiming("contextBreakdown", breakdown); } catch {} } : null;
        if (plan === "claude" && endpoint === "/v1/messages") return await this.claudeRequest(body, response, gone.signal, tier === "fast", sessionKey, { cacheTtl: longCache ? "1h" : null, onBreakdown });
      }
      throw new PlanError(404, "not_found_error", "Not found");
    } catch (error) {
      fail(error, anthropic);
    }
  }

  /**
   * Sends one request to a key provider and streams the answer back as it comes: the status, the
   * content type and the body (an event stream is not touched). The key is in the headers only;
   * where it appears in an error from upstream it is hidden.
   */
  async keyedRequest(id, endpoint, body, raw, request, response, signal) {
    const name = KEYED[id].name;
    const connection = this.keyed(id);
    if (!connection) throw new PlanError(503, "api_error", name + " isn't set up on this computer. Add its key and settings in Settings › Model providers.");
    const url = new URL(connection.baseUrl + "/" + endpoint);
    for (const [key, value] of Object.entries(connection.query ?? {})) url.searchParams.set(key, value);
    const payload = id === "openai-api" && url.origin === "https://api.openai.com" ? openAIRequest(body) : body;
    let answer;
    try {
      answer = await this.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: String(request.headers.accept ?? "application/json"), ...connection.headers },
        body: raw && payload === body ? raw : JSON.stringify(payload),
        signal,
        redirect: "error",
      });
    } catch (error) {
      if (signal.aborted) return response.destroy();
      throw new PlanError(502, "api_error", "Couldn't reach " + name + " (" + (error?.cause?.code ?? "no answer") + ").");
    }
    await this.passOn(answer, response, signal, name, connection.secrets);
  }

  /**
   * Streams an upstream answer back as it comes: the status, the content type and the body (an
   * event stream is not touched). An error's body is read whole, with each of `secrets` hidden.
   */
  async passOn(answer, response, signal, name, secrets = []) {
    const type = answer.headers.get("content-type") ?? "application/json";
    const retry = answer.headers.get("retry-after");
    const head = { "content-type": type, ...(retry && { "retry-after": retry }) };
    if (!answer.ok || !answer.body) {
      let reply = answer.body ? await answer.text() : "";
      for (const secret of secrets ?? []) if (secret) reply = reply.split(secret).join("[key]");
      response.writeHead(answer.status, { ...head, "content-length": Buffer.byteLength(reply) }).end(reply);
      return;
    }
    response.writeHead(answer.status, { ...head, ...(/event-stream/i.test(type) && { "cache-control": "no-cache" }) });
    await pipeline(Readable.fromWeb(answer.body), response).catch((error) => {
      if (!signal.aborted) this.log("gateway: " + name + "'s stream ended early: " + (error?.cause?.code ?? error?.code ?? "no reason given"));
      response.destroy();
    });
  }

  /**
   * Sends one request to GitHub Copilot's model API, signed with headers the Copilot runtime lent
   * (providers/copilot/relay.mjs), and streams the answer back as it comes. Headers GitHub
   * refuses are borrowed again once. The sign-in is in the headers only, and hidden in an error.
   */
  async copilotRequest(endpoint, body, text, request, response, signal) {
    const relay = this.copilot();
    if (!relay) throw new PlanError(503, "api_error", "GitHub Copilot isn't set up on this computer. Sign in to it in Settings › Model providers.");
    const api = COPILOT_ENDPOINTS[endpoint];
    text = copilotBody(api, body, text);
    const borrow = async (fresh) => {
      try {
        return await relay.credentials(body?.model, { fresh });
      } catch (error) {
        const status = error?.status === 401 || error?.status === 403 ? error.status : 503;
        throw new PlanError(status, status === 503 ? "api_error" : "authentication_error", "GitHub Copilot couldn't sign the request: " + (error?.message ?? error));
      }
    };
    const send = async (lent) => {
      try {
        return await this.fetch(copilotUrl(lent, endpoint), { method: "POST", headers: copilotHeaders(lent, api, body, request.headers), body: text, signal, redirect: "error" });
      } catch (error) {
        if (signal.aborted) return null;
        throw new PlanError(502, "api_error", "Couldn't reach GitHub Copilot (" + (error?.cause?.code ?? "no answer") + ").");
      }
    };
    let lent = await borrow(false);
    let answer = await send(lent);
    if (answer && (answer.status === 401 || answer.status === 403) && Date.now() - lent.at > 1000) {
      await answer.body?.cancel().catch(() => {});
      relay.forget();
      lent = await borrow(true);
      answer = await send(lent);
    }
    if (!answer) return response.destroy();
    const token = /^Bearer (.+)$/i.exec(lent.headers.authorization ?? "")?.[1];
    await this.passOn(answer, response, signal, "GitHub Copilot", [token]);
  }

  /**
   * Answers a Chat Completions request with one step of an OpenCode model (opencode.mjs): as an
   * event stream of chunks, or with stream: false as one completion.
   */
  async opencodeRequest(body, response, signal) {
    const relay = this.opencode();
    if (!relay) throw new PlanError(503, "api_error", "OpenCode isn't set up on this computer. Install it and connect a model service in Settings › Model providers.");
    const streaming = body?.stream !== false;
    const whole = completion();
    let began = false;
    const emit = (chunk) => {
      if (!streaming) return whole.take(chunk);
      if (!began) {
        began = true;
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      }
      response.write("data: " + JSON.stringify(chunk) + "\n\n");
    };
    try {
      await relay.turn(body, { emit, signal });
    } catch (error) {
      // Before the reply began the failure is the answer; after, it ends the stream as OpenAI's own would.
      if (!began) throw error;
      if (!signal.aborted) response.write("data: " + JSON.stringify({ error: { message: error?.message ?? "OpenCode stopped.", type: error instanceof PlanError ? error.type : "api_error", code: error?.status ?? null } }) + "\n\n");
      return void response.end();
    }
    if (!streaming) {
      const reply = JSON.stringify(whole.message());
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(reply) }).end(reply);
      return;
    }
    response.end("data: [DONE]\n\n");
  }

  async chatgptRequest(body, response, signal, serviceTier, speed) {
    if (!this.chatgpt) throw new PlanError(503, "api_error", "ChatGPT isn't set up on this computer.");
    // The speed this request is billed at: the one asked for, unless the plan refused its tier (usage, pricing/index.mjs).
    const used = (tier) => this.ledger?.record({ provider: "codex", model: body?.model, speed: tier ? speed : undefined });
    const answer = await chatgptTurn(body, { ...this.chatgpt, serviceTier, used, fetch: this.fetch, version: this.version, signal });
    if (!answer.ok) {
      // The endpoint's own words go back as they are: the runtime shows them.
      const text = await answer.text();
      response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" }).end(text);
      return;
    }
    if (body.stream === false) {
      // Asked for one answer, not a stream: the stream is read to its end and the finished response returned.
      let finished = null;
      const fixed = Readable.fromWeb(answer.body).pipe(completeOutput((whole) => (finished = whole)));
      for await (const _chunk of fixed);
      if (!finished) throw new PlanError(502, "api_error", "ChatGPT's answer ended early.");
      const text = JSON.stringify(finished);
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    await pipeline(Readable.fromWeb(answer.body), completeOutput(), response).catch((error) => {
      if (!signal.aborted) this.log("gateway: ChatGPT's stream ended early: " + (error?.message ?? error));
      response.destroy();
    });
  }

  /** `cacheTtl` ("1h"): a Botkins session's longer cache, given to the cache marks of the request Claude Code sends. */
  async claudeRequest(body, response, signal, fastMode, sessionKey = null, { cacheTtl = null, onBreakdown = null } = {}) {
    if (!this.claude) throw new PlanError(503, "api_error", "Claude isn't set up on this computer.");
    const run = await this.claude();
    const systemText = (Array.isArray(body?.system) ? body.system.map((block) => block?.text ?? "") : [typeof body?.system === "string" ? body.system : ""]).filter(Boolean).join("\n\n");
    const firstMsg = Array.isArray(body?.messages) ? body.messages[0] ?? null : null;
    const effectiveSession = sessionKey || sessionIdFor(systemText, firstMsg);
    const prepared = this.claudeDeferral.prepareRequest(effectiveSession, body);
    const { thinkingModels } = this.claudeDeferral.ensureSession(effectiveSession);
    if (prepared.contextBreakdown && onBreakdown) onBreakdown(prepared.contextBreakdown);
    const outgoing = prepared.body;
    const onDispatch = (schema) => this.claudeDeferral.notifyRequest(effectiveSession, schema);
    const streaming = outgoing.stream !== false;
    const whole = assemble();
    let began = false;
    // The model and speed Claude Code really used for this request (Anthropic names both on each
    // message): the harness only knows the alias it sent, such as `opus` (usage, pricing/index.mjs).
    let served = null;
    const note = (event) => {
      if (event?.type === "message_start" && event.message) served = { model: event.message.model, speed: event.message.usage?.speed };
      else if (event?.type === "message_delta" && served && event.usage?.speed) served.speed = event.usage.speed;
      else if (event?.type === "message_stop" && served) {
        this.ledger?.record({ provider: "claude", model: body?.model, session: sessionKey, speed: served.speed ?? (fastMode ? "fast" : undefined), resolved: served.model });
        served = null;
      }
    };
    const emit = (event) => {
      note(event);
      if (!streaming) return whole.take(event);
      if (!began) {
        began = true;
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      }
      response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    };
    // The answer is finished as soon as the reply is whole, not when Claude Code's run has ended.
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (streaming) return void response.end();
      const text = JSON.stringify(whole.message());
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
    };
    try {
      await this.relay?.start();
      await claudeTurn(outgoing, { ...run, thinkingModels, fastMode, emit, signal, ended: finish, onDispatch, ...(cacheTtl && { cacheTtl }), ...(this.relay && { relay: this.relay }), ...(this.pool && { pool: this.pool }), ...(this.launch && { launch: this.launch }) });
    } catch (error) {
      if (finished) return;
      // Before the reply began the failure is the answer; after, it ends the stream as Anthropic's own would.
      if (!began) throw error;
      if (!signal.aborted)
        response.write("event: error\ndata: " + JSON.stringify({ type: "error", error: { type: error instanceof PlanError ? error.type : "api_error", message: error?.message ?? "Claude Code stopped." } }) + "\n\n");
      return void response.end();
    }
    finish();
  }
}
