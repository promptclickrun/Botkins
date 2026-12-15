// Host only. The registered app's service owns the HTTPS callback, client secret and
// Shop refresh token. Only a service session goes into the Botkins credential vault.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pkg from "../package.json" with { type: "json" };

const RESOURCE = "https://mcp.shop.com";
const PROTOCOL = "2026-07-28";
const ENTRY = "shop-wallet-session";
const ENTRY_META = { owner: "shop-wallet", kind: "oauth", label: "Shop sign-in" };
const DISCONNECTED = { connected: false, canConnect: true, canPay: false, canGrant: false };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const failure = (code, message, status) => Object.assign(new Error(message), { code, status });
const invalid = () => failure("invalid_response", "Shop did not return a valid response.");
const reconnect = () => failure("not_connected", "Connect Shop in Wallet first.");
const validSession = value => typeof value === "string" && /^[a-zA-Z0-9_-]{32,512}$/.test(value);

function registration(options) {
  const host = { clientId: process.env.BOTKINS_SHOP_CLIENT_ID, exchangeUrl: process.env.BOTKINS_SHOP_EXCHANGE_URL };
  const { clientId, exchangeUrl } = "clientId" in options || "exchangeUrl" in options ? options
    : host.clientId !== undefined || host.exchangeUrl !== undefined ? host : pkg.botkinsShop ?? {};
  // Shop's prototype CLI registration is never a distributor registration.
  if (typeof clientId !== "string" || !/^[a-z0-9._~-]{1,256}$/i.test(clientId) ||
      clientId.toLowerCase() === "5c733ab2-1903-400a-891e-7ba20c09e2a3" || typeof exchangeUrl !== "string" ||
      !URL.canParse(exchangeUrl) || /[?#\\\s]/.test(exchangeUrl)) return null;
  const url = new URL(exchangeUrl);
  if (url.protocol !== "https:" || url.username || url.password || ["accounts.shop.app", "mcp.shop.com"].includes(url.hostname)) return null;
  return { clientId, base: url.href.replace(/\/+$/, "") };
}

// A caller can stop waiting without cancelling another caller's refresh.
async function waitForAccess(ready, signal) {
  if (!signal) return ready;
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([ready, stopped.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

export class ShopClient {
  #ws;
  #config;
  #fetch;
  #now;
  #pending;
  #access;
  #loading;
  #availability;
  #lifetime = new AbortController();

  constructor(ws, options = {}) {
    this.#ws = ws;
    this.#config = registration(options);
    this.#fetch = options.fetch ?? ws.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  #vault() {
    const vault = this.#ws.vault;
    if (!vault || vault.locked) throw failure("vault_locked", "Unlock the Botkins credential vault to use Shop.");
    return vault;
  }

  #session() {
    const vault = this.#vault();
    if (!vault.has(ENTRY)) return null;
    let saved;
    try { saved = JSON.parse(vault.get(ENTRY)); } catch { throw invalid(); }
    if (!validSession(saved?.session) || saved.base !== this.#config?.base || saved.clientId !== this.#config?.clientId)
      throw failure("registration_changed", "Remove the old Shop sign-in in Credentials before you connect again.");
    return saved.session;
  }

  async #post(url, body, token, headers, signal) {
    const stop = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    stop.throwIfAborted();
    let response;
    try {
      response = await this.#fetch(url, {
        method: "POST", redirect: "error", credentials: "omit", signal: stop, body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", Accept: "application/json",
          ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      });
    } catch {
      stop.throwIfAborted();
      throw failure("network_error", "Botkins could not confirm the response from Shop.");
    }
    stop.throwIfAborted();
    if (!response.ok || response.status === 202 || response.status === 204) {
      await response.body?.cancel();
      if (!response.ok) throw failure("shop_http_error", `Shop refused the request (HTTP ${response.status}).`, response.status);
      return { status: response.status };
    }
    try {
      const parts = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 4 * 1024 * 1024) throw invalid();
        parts.push(chunk);
      }
      stop.throwIfAborted();
      return { status: response.status, data: JSON.parse(Buffer.concat(parts).toString("utf8")) };
    } catch {
      stop.throwIfAborted();
      throw invalid();
    }
  }

  async #available() {
    if (!this.#config) return false;
    if (this.#config.base !== 'https://auth.botkins.app/shop/v1') return true;
    if (this.#availability?.until > this.#now()) return this.#availability.ready;
    const ready = (async () => {
      try {
        const r = await this.#fetch(this.#config.base + '/health', {
          method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(4500),
        });
        return r.status === 200 && (await r.text()).trim() === 'Botkins Shop exchange ready';
      } catch { return false; }
    })();
    this.#availability = { until: this.#now() + 30000, ready };
    return ready;
  }

  async connect() {
    if (!this.#config || (this.#config.base === 'https://auth.botkins.app/shop/v1' && !await this.#available())) throw failure("not_configured", "Shop sign-in is unavailable. Use the built-in browser.");
    if (this.#session()) throw failure("already_connected", "Disconnect Shop before connecting another account.");
    if (this.#pending && this.#pending.expires > this.#now()) return this.#pending.start;
    const { clientId, base } = this.#config;
    const verifier = randomBytes(48).toString("base64url");
    const state = randomBytes(32).toString("base64url");
    const params = {
      client_id: clientId, redirect_uri: base + "/callback", response_type: "code", resource: RESOURCE,
      scope: "openid personal_agent", state, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    };
    const flow = { verifier, state, expires: this.#now() + 600_000 };
    this.#pending = flow;
    flow.start = this.#post(base + "/start", params).then(({ data }) => {
      if (this.#pending !== flow) throw reconnect();
      if (!validSession(data?.session)) throw invalid();
      flow.session = data.session;
      return { approvalUrl: "https://accounts.shop.app/oauth/authorize?" + new URLSearchParams(params) };
    }).catch(error => {
      if (this.#pending === flow) this.#pending = null;
      throw error;
    });
    return flow.start;
  }

  close() {
    this.#lifetime.abort();
    this.#access = this.#loading = this.#pending = null;
  }

  async disconnect() {
    const session = this.#pending?.session ?? this.#session();
    this.close();
    this.#lifetime = new AbortController();
    this.#vault().remove(ENTRY);
    if (session) {
      try {
        const { status } = await this.#post(this.#config.base + "/revoke", {}, session);
        if (status !== 204) throw invalid();
      } catch {
        throw failure("revoke_failed", "Shop was removed from this computer. Check the connection in Shop because revocation was not confirmed.");
      }
    }
  }

  async #rpc(token, method, params, signal) {
    const id = randomUUID();
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": PROTOCOL,
      "io.modelcontextprotocol/clientInfo": { name: "Botkins", version: this.#ws.appVersion ?? pkg.version },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const { status, data } = await this.#post(RESOURCE + "/", {
      jsonrpc: "2.0", id, method, params: { ...params, _meta },
    }, token, {
      Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL, "Mcp-Method": method,
      ...(params.name && { "Mcp-Name": params.name }),
    }, signal);
    if (status !== 200 || data?.jsonrpc !== "2.0" || data.id !== id || "error" in data || !object(data.result)) throw invalid();
    const { result } = data;
    const doc = result.structuredContent;
    if (result.isError || doc?.ucp?.status === "error") {
      const code = result._meta?.["com.shopify/error"]?.code;
      if (code === "ambiguous_outcome") throw failure(code, "Shop could not confirm the outcome. Check the order before taking any further action.");
      throw failure("tool_error", "Shop could not complete that request.");
    }
    if (method === "tools/list") return result;
    if (!object(doc) || (result.resultType !== undefined && result.resultType !== "complete")) throw invalid();
    return doc;
  }

  async #discover(token) {
    const tools = new Set();
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await this.#rpc(token, "tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw invalid();
      for (const tool of result.tools) if (typeof tool?.name === "string") tools.add(tool.name);
      cursor = result.nextCursor;
      if (cursor == null) return tools;
      if (typeof cursor !== "string" || !cursor) throw invalid();
    }
    throw invalid();
  }

  async #issue(session) {
    const flow = this.#pending;
    const { base } = this.#config;
    const issued = this.#now();
    let reply;
    try {
      reply = flow
        ? await this.#post(base + "/exchange", { state: flow.state, code_verifier: flow.verifier }, session)
        : await this.#post(base + "/refresh", {}, session);
    } catch (error) {
      if (![401, 403, 410].includes(error.status)) throw error;
      if (flow && this.#pending === flow) {
        this.#pending = null;
        throw failure("access_denied", "Shop sign-in was declined or expired. Connect again to start over.");
      }
      if (!flow && this.#session() === session) this.#vault().remove(ENTRY);
      return null;
    }
    const { status, data } = reply;
    if (flow && status === 202) return null;
    if (status !== 200 || !object(data) || (flow && data.state !== flow.state) ||
        "refresh_token" in data || "client_secret" in data || "id_token" in data ||
        typeof data.access_token !== "string" || data.access_token.length > 8192 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(data.access_token) ||
        typeof data.token_type !== "string" || !/^bearer$/i.test(data.token_type) ||
        typeof data.scope !== "string" || !data.scope.split(" ").includes("personal_agent") ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) throw invalid();
    return { session, token: data.access_token, expires: issued + data.expires_in * 1000,
      capabilities: new Set(Array.isArray(data.capabilities) ? data.capabilities : []) };
  }

  async #authorize(session) {
    const flow = this.#pending;
    let access = this.#access;
    this.#access = null;
    try {
      if (access?.session !== session || access.expires <= this.#now() + 30_000) access = await this.#issue(session);
      if (!access) return null;
      if (flow ? this.#pending !== flow : this.#session() !== session) throw reconnect();
      await this.#rpc(access.token, "tools/call", { name: "get_account", arguments: {} });
      if (flow) {
        if (this.#pending !== flow || flow.expires <= this.#now() || this.#session()) throw reconnect();
        this.#vault().put(JSON.stringify({ ...this.#config, session }), ENTRY_META, ENTRY);
        this.#pending = null;
      }
    } catch (error) {
      if (flow && this.#pending === flow) await this.disconnect();
      else if (error.status === 401 && this.#session() === session) await this.disconnect();
      if (error.status === 401) return null;
      throw error;
    }
    const tools = await this.#discover(access.token);
    if (this.#session() !== session || access.expires <= this.#now()) throw reconnect();
    const checkout = ["create_checkout", "get_checkout", "complete_checkout"].every(name => tools.has(name));
    const canPay = checkout && access.capabilities.has("complete_checkout");
    const canGrant = checkout && tools.has("get_account") && tools.has("create_spend_permission") &&
      access.capabilities.has("create_spend_permission");
    this.#access = { ...access, tools, canPay, canGrant };
    return this.#access;
  }

  #ready(session, verify = false) {
    if (this.#loading?.session === session) return this.#loading.promise;
    if (!verify && this.#access?.session === session && this.#access.expires > this.#now() + 30_000) return this.#access;
    const loading = { session };
    this.#loading = loading;
    loading.promise = this.#authorize(session).finally(() => {
      if (this.#loading === loading) this.#loading = null;
    });
    return loading.promise;
  }

  async status() {
    if (!this.#config || !this.#ws.vault || this.#ws.vault.locked) return { ...DISCONNECTED, canConnect: false };
    if (this.#pending?.expires <= this.#now()) {
      await this.disconnect();
      throw failure("expired", "Shop sign-in expired. Connect again.");
    }
    const session = this.#pending?.session ?? this.#session();
    if (!session) return { ...DISCONNECTED, canConnect: await this.#available() };
    const access = await this.#ready(session, true);
    if (!access) return { ...DISCONNECTED };
    return { connected: true, canConnect: true, canPay: access.canPay, canGrant: access.canGrant };
  }

  async call(name, args = {}, { signal } = {}) {
    signal?.throwIfAborted();
    const session = this.#config && this.#session();
    if (!session) throw reconnect();
    const access = await waitForAccess(this.#ready(session), signal);
    signal?.throwIfAborted();
    if (!access || this.#session() !== session) throw reconnect();
    if (!access.tools.has(name) || (name === "complete_checkout" && !access.canPay) ||
        (name === "create_spend_permission" && !access.canGrant))
      throw failure("unavailable", "Shop has not enabled that tool for this connection.");
    try {
      return await this.#rpc(access.token, "tools/call", { name, arguments: args }, signal);
    } catch (error) {
      // Refresh for the next request only. Never repeat an attempted write, even on 401.
      if (error.status === 401 && this.#access?.token === access.token) this.#access = null;
      throw error;
    }
  }
}
