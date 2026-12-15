import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Failure, ISSUER, readObject, SCOPE, shopOAuth } from "./shop.mts";

type Options = {
  clientId: string;
  clientSecret: string;
  exchangeUrl: string;
  database: string;
  key: string;
  capabilities?: string[];
  now?: () => number;
  fetch?: typeof fetch;
};

const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const nonce = (value: unknown): value is string => typeof value === "string" && /^[\w-]{43}$/.test(value);
const lifetime = 10 * 60_000;
const allowed = new Set(["complete_checkout", "create_spend_permission"]);

function registration({ clientId, exchangeUrl, clientSecret, key, database, capabilities = [] }: Options) {
  const url = URL.parse(exchangeUrl);
  if (typeof clientId !== "string" || !/^[\w.~-]{1,256}$/.test(clientId) ||
      clientId.toLowerCase() === "5c733ab2-1903-400a-891e-7ba20c09e2a3" || !clientSecret?.trim() ||
      !url || url.protocol !== "https:" || url.username || url.password || /[?#\\\s]/.test(exchangeUrl) ||
      ["accounts.shop.app", "mcp.shop.com"].includes(url.hostname) || !database ||
      !nonce(key) || Buffer.from(key, "base64url").toString("base64url") !== key ||
      !Array.isArray(capabilities) || capabilities.some(name => !allowed.has(name))) {
    throw new Error("Invalid Shop exchange configuration. Check the server settings in README.md.");
  }
  return { base: url.href.replace(/\/+$/, ""), capabilities: [...new Set(capabilities)] };
}

function rateLimits(now: () => number) {
  const counts = new Map<string, number>();
  let reset = now() + 60_000;
  return (key: string, maximum: number) => {
    if (now() >= reset) {
      counts.clear();
      reset = now() + 60_000;
    }
    const count = counts.get(key) ?? 0;
    if (count >= maximum) throw new Failure(429);
    counts.set(key, count + 1);
  };
}

function json(res: ServerResponse, status: number, data?: object) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(data && JSON.stringify(data));
}

export function createShopExchange(options: Options) {
  const { clientId, clientSecret, now = Date.now } = options;
  const { base, capabilities } = registration(options);
  const limit = rateLimits(now);
  const prefix = new URL(base).pathname.replace(/\/+$/, "");
  const redirect = base + "/callback";
  const shop = shopOAuth(clientId, clientSecret, options.fetch ?? fetch);
  const key = Buffer.from(options.key, "base64url");
  const idFor = (value: string) => digest(`${clientId}:${base}:${value}`);
  const db = new DatabaseSync(options.database);
  // The per-grant refresh queue belongs to this process. Do not share its database with a second worker.
  db.exec(`PRAGMA locking_mode=EXCLUSIVE;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, state TEXT UNIQUE NOT NULL, challenge TEXT NOT NULL, deadline INTEGER NOT NULL,
    phase TEXT NOT NULL, secret BLOB, scope TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS abandoned ON sessions(deadline) WHERE phase != 'active'`);
  const expire = db.prepare("DELETE FROM sessions WHERE phase != 'active' AND deadline<=?");
  expire.run(now());

  function seal(label: string, value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(label));
    return Buffer.concat([iv, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]);
  }

  function open(label: string, bytes: unknown) {
    if (!(bytes instanceof Uint8Array)) throw new Failure(500);
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(Buffer.from(label));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString("utf8");
  }

  function start(data: Record<string, unknown>, res: ServerResponse) {
    if (Object.keys(data).length !== 8 || data.client_id !== clientId || data.redirect_uri !== redirect ||
        data.response_type !== "code" || data.scope !== SCOPE || data.resource !== "https://mcp.shop.com" ||
        data.code_challenge_method !== "S256" || !nonce(data.state) || !nonce(data.code_challenge)) throw new Failure(400);
    const session = randomBytes(32).toString("base64url");
    const result = db.prepare(`INSERT INTO sessions(id,state,challenge,deadline,phase) VALUES (?,?,?,?,'waiting')
      ON CONFLICT(state) DO NOTHING`).run(idFor(session), idFor(data.state), data.code_challenge, now() + lifetime);
    if (!result.changes) throw new Failure(409);
    json(res, 200, { session });
  }

  function callback(query: URLSearchParams, res: ServerResponse) {
    const state = query.get("state"), code = query.get("code");
    if (!nonce(state) || query.get("iss") !== ISSUER || query.has("code") === query.has("error") ||
        ["iss", "state", "code", "error"].some(name => query.getAll(name).length > 1) ||
        (code !== null ? !/^[\x21-\x7e]{1,8192}$/.test(code) : !query.get("error"))) throw new Failure(400);
    const hash = idFor(state);
    const answer = db.prepare(`UPDATE sessions SET phase=?, secret=?
      WHERE state=? AND phase='waiting' AND deadline>?`).run(code ? "approved" : "denied",
      code ? seal("code:" + hash, code) : null, hash, now());
    if (!answer.changes) throw new Failure(410);
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(code ? "Return to Botkins Wallet to finish connecting Shop." : "Shop sign-in was cancelled. Return to Botkins Wallet.");
  }

  const invalidate = db.prepare("UPDATE sessions SET phase='revoked',secret=NULL,scope=NULL WHERE id=?");
  const activate = db.prepare(`UPDATE sessions SET phase='active',secret=?,scope=?
    WHERE id=? AND (phase='active' OR (phase='spent' AND deadline>?))`);
  const pending = new Map<string, ReturnType<typeof issue>>();

  async function issue(id: string, fields: Record<string, string>, priorScope?: string) {
    const started = now();
    let grant;
    try { grant = await shop.issue(fields, priorScope); }
    catch (error) {
      if (error instanceof Failure && error.status === 401) invalidate.run(id);
      throw error;
    }
    const finished = now();
    const expires_in = grant.expires_in - Math.ceil(Math.max(0, finished - started) / 1000);
    // Disconnect or expiry during the request wins, including when Shop rotated the token.
    if (!activate.run(seal("refresh:" + id, grant.refresh_token), grant.scope, id, finished).changes) {
      await shop.revoke(grant.refresh_token);
      return null;
    }
    if (expires_in <= 0) {
      if (!priorScope) {
        invalidate.run(id);
        await shop.revoke(grant.refresh_token);
      }
      throw new Failure(502);
    }
    return { access_token: grant.access_token, token_type: "Bearer", expires_in, scope: grant.scope, capabilities };
  }

  async function access(id: string, fields: Record<string, string>, priorScope?: string) {
    let job = pending.get(id);
    if (!job) {
      job = issue(id, fields, priorScope).finally(() => pending.delete(id));
      pending.set(id, job);
    }
    const result = await job;
    if (!result) throw new Failure(410);
    return result;
  }

  async function revoke(id: string, previous: string | undefined) {
    invalidate.run(id);
    const job = pending.get(id);
    if (job) {
      try {
        await job; // The in-flight request revokes its replacement before resolving.
        return;
      } catch (error) {
        if (previous) await shop.revoke(previous);
        if (error instanceof Failure && error.status === 401) return;
        throw error;
      }
    }
    if (previous) await shop.revoke(previous);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const [path, query] = (req.url ?? "").split(/\?(.*)/s);
    if (path === prefix + "/callback" && req.method === "GET") {
      limit("callback", 600);
      return callback(new URLSearchParams(query), res);
    }
    if (req.method !== "POST" || query !== undefined || !path.startsWith(prefix + "/")) throw new Failure(404);
    const route = path.slice(prefix.length);
    if (!["/start", "/exchange", "/refresh", "/revoke"].includes(route)) throw new Failure(404);
    if (route !== "/revoke") limit(route, route === "/start" ? 60 : 600);
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw new Failure(415);
    const data = await readObject(req, 4096);
    if (route === "/start") return start(data, res);
    const session = /^Bearer ([\w-]{43})$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!session || req.headersDistinct.authorization?.length !== 1) throw new Failure(401);
    const id = idFor(session);
    const row = db.prepare("SELECT * FROM sessions WHERE id=?").get(id);
    if (!row || row.phase === "revoked") throw new Failure(410);
    if (route !== "/revoke") limit(id, 30);
    if (route !== "/exchange" && Object.keys(data).length) throw new Failure(400);
    if (route === "/revoke") {
      await revoke(id, row.phase === "active" ? open("refresh:" + id, row.secret) : undefined);
      return json(res, 204);
    }
    if (route === "/refresh") {
      if (row.phase !== "active" || typeof row.scope !== "string") throw new Failure(410);
      const refresh_token = open("refresh:" + id, row.secret);
      return json(res, 200, await access(id, { grant_type: "refresh_token", refresh_token }, row.scope));
    }
    const { state, code_verifier } = data;
    if (Object.keys(data).length !== 2 || !nonce(state) || idFor(state) !== row.state ||
        typeof code_verifier !== "string" || !/^[\w.~-]{43,128}$/.test(code_verifier) ||
        digest(code_verifier) !== row.challenge) throw new Failure(403);
    if (Number(row.deadline) <= now()) throw new Failure(410);
    if (row.phase === "waiting") return json(res, 202);
    if (row.phase === "denied") throw new Failure(403);
    if (row.phase !== "approved") throw new Failure(410);
    const code = open("code:" + row.state, row.secret);
    // Consume before the network call. A timeout cannot tell us whether Shop used the code.
    const claim = db.prepare("UPDATE sessions SET phase='spent',secret=NULL WHERE id=? AND phase='approved'").run(id);
    if (!claim.changes) throw new Failure(410);
    const result = await access(id, { grant_type: "authorization_code", code, code_verifier, redirect_uri: redirect });
    json(res, 200, { state, ...result });
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    handle(req, res).catch(error => {
      const status = error instanceof Failure ? error.status : 500;
      if (status === 429) res.setHeader("Retry-After", "60");
      if (req.method === "GET") {
        res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("This sign-in link is not available. Return to Botkins Wallet to check your connection.");
      } else json(res, status, { error: "exchange_failed" });
    });
  });
  const cleanup = setInterval(() => expire.run(now()), 60_000).unref();
  server.once("close", () => {
    clearInterval(cleanup);
    void Promise.allSettled(pending.values()).then(() => db.close());
  });
  return server;
}
